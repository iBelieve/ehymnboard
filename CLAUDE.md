# eHymnBoard

E-ink hymn board: `device/` is Raspberry Pi Pico W firmware (C++, pico-sdk,
CMake), `web/` is the server: a Hono Worker + Durable Object + D1 + React admin,
in production on Cloudflare Workers (`hymnboard.sonrise.io`, deployed from
master by Workers Builds). It replaced a Flask app
(`server/`, last at commit 02ece7f) and its device endpoints
answer byte-for-byte as they did. `hardware/` is the KiCad design
(no CI). `web/`, `e2e/` and `device/emulator/` are one pnpm workspace,
rooted at the repository root (see "pnpm workspace" below).

## The panels change only when the lines do

This is the hard requirement: a panel never updates (not even a flashless
partial refresh, and not for a new feature, a reconnect, an OTA update or a
flag change) except when someone changes the lines in the admin. During a
service the boards must sit still. The two exceptions are the nightly full
redraw, between 3 and 5 AM board time (Waveshare's once-a-day refresh), and
the first boot on fresh flash, which has nothing on the panels yet. Any change
that could make a board draw something else needs Michael's say-so first. The
e2e tests' `expectSettled`, and the emulator tests that run the board for a
while and count `emu.displays`, check this; keep them doing so.

## CI

One GitHub Actions workflow, `.github/workflows/ci.yml`, runs every check on
every push to master and every pull request, with no path filters, as
parallel jobs. The test firmware is built once (the `firmware` job); the
emulator (four shards), Autobahn and e2e jobs download it as an artifact
(the `clang-tidy` job makes its own build, so as not to hold them up). The `All green` job passes
only if every other job did and is the one required status check, so a new job needs no
branch protection change, only a line in its `needs` (a step there fails if a
job is missing). `check-pico-sdk.yml` is a separate weekly job, and
`check-tls-roots.yml` a daily one (the live server's certificate chain
against the roots the boards trust; it also runs when they change).
`release.yml` builds, signs and attaches the firmware when a GitHub release
is published (`device/README.md`, "Releases"); CI's `release-build` job
builds a release on every change, with a key made for the run.
Firmware builds in CI go through `.github/actions/build-firmware`, which pins
the Pico SDK and Arm toolchain. **The device build treats all compiler
warnings as errors in CI** (`-Wall -Wextra` plus `-DWERROR=ON`), so fix
warnings before pushing even if a local build only prints them.

All checks below must pass; run them locally before committing.

### pnpm workspace

- One `pnpm install` at the root installs every package; there's one
  lockfile, `pnpm-lock.yaml`, at the root (CI uses `--frozen-lockfile`).
  pnpm is pinned by `packageManager` in the root `package.json`, Node by
  `.node-version`
- `pnpm-workspace.yaml` lists the packages and holds the catalog: tools every
  package uses (TypeScript, oxlint, tsrs, `@types/node`) are
  versioned there once and depended on as `"catalog:"`. New dependency build
  scripts must be allowed or denied under `allowBuilds` there, or install
  fails. `minimumReleaseAge` there rejects releases under a day old, so don't
  pin a version published today
- Shared configs: each package's `.oxlintrc.json` extends
  `.oxlintrc.base.json` and adds its own plugins, `env` (not inherited) and
  ignores; tsconfigs extend `tsconfig.base.json`
- From the root, `pnpm run typecheck` and `pnpm run lint` run every
  package's checks (each package lints with its own tsconfig)

### Repository-wide: formatting, duplicate code and new dependencies

- Prettier runs once, from the root, over the whole repository:
  `pnpm run format` (or `format:check`, as CI's `repo` job runs). That covers Markdown, YAML (workflows, `.clang-tidy`) and JSON as
  well as the TypeScript. `.prettierignore` lists what's left out: generated
  files, the submodule, vendored code and `device/.vscode/` (the Pico
  extension writes it). C++ is clang-format's and Python ruff's (`device/`)
- Duplicate code: `pnpm run dupes` (jscpd over `device/`, `tools/`, `web/`
  and `e2e/`, config in `.jscpd.json`, zero tolerance)
- New dependencies: `pnpm run check-new-deps` runs
  [latest-or-bust](https://github.com/iBelieve/latest-or-bust), which fails
  if a dependency the branch adds, or whose version it changes (in any
  `package.json` or the catalog), isn't the newest release that
  `minimumReleaseAge` allows, including an upgrade that stops short of it. It
  compares with where the branch left `origin/master` (CI runs it on pull
  requests, against their base) and asks npm-check-updates about only those
  dependencies, so add a dependency at its latest version. To hold one back
  on purpose, exempt it in `latest-or-bust.json` at the root with the reason
  why (see latest-or-bust's README; there's no file while nothing is
  exempt). On GitHub Actions it passes runs that aren't pull requests, and
  Dependabot's and Renovate's PRs

### device/

- Format: `git ls-files 'src/*.cpp' 'src/*.h' 'test/*.cpp' 'test/*.h' | xargs uv run clang-format -i`
  (CI checks with `--dry-run --Werror`; clang-format is a uv dev dependency)
- Build: configure with `-DWERROR=ON` and build; needs pico-sdk 2.3.1 and
  arm-none-eabi-gcc 15.2.Rel1 (the VS Code Pico extension installs both under
  `~/.pico-sdk`), the `lib/pico_fota_bootloader` submodule (built only for
  the emulator's test of moving boards off it), `uv sync` (the OTA image
  signing uses pycryptodome from the uv env) and
  `secrets.cmake` (copy `secrets.example.cmake`, as CI does)
- clang-tidy: `uv run clang-tidy` (a uv dev dependency), config in
  `device/.clang-tidy`, all findings are errors; runs against the build's
  `compile_commands.json` (see the workflow for the cross-compile include
  flags). `misc-use-internal-linkage` is on, so file-local functions and
  variables must be `static`; that's what lets `-Wunused-*` catch dead code.
- Host tests: hardware-independent code lives in its own files (no pico-sdk
  includes beyond `test/stubs/`) and is unit and property tested on the host
  with GoogleTest + RapidCheck under ASan/UBSan:
  `cmake -S test -B build-test -G Ninja -DCOVERAGE=ON && ninja -C build-test && ctest --test-dir build-test`.
  New pure source files go in both `CMakeLists.txt` and `test/CMakeLists.txt`.
- OTA: an A/B bootloader of this project's own (`src/bootloader_main.cpp`;
  the boot record logic, `src/boot_control.*`, is host tested with simulated
  power cuts) runs the firmware in place from slot A or B, so the firmware is
  linked twice (`ehymnboard` for A, `ehymnboard_b`) and a release is the
  bundle `ehymnboard_ota_bundle.bin`, its images signed with the release
  key (`certs/ota-signing.pub.pem`; test builds use `certs/test/`'s), or
  `ehymnboard_ota_bridge_bundle.bin`, sealed with the old AES key for
  boards from before signing. The firmware also carries the
  bootloader, to replace pico_fota_bootloader on boards still on it
  (`src/bootloader_install.h`). See `device/README.md`
- Coverage and CRAP: `uv run gcovr --root . --filter 'src/' --object-directory build-test --exclude-throw-branches --cobertura build-test/coverage.xml --fail-under-line 90`
  then `uv run python ../tools/crap.py --coverage build-test/coverage.xml <host-tested src files>`
- Complexity: `uv run lizard --CCN 15 --length 150 --arguments 7 --warnings_only src test`
  and `uv run lizard --CCN 10 --length 80 --arguments 7 --warnings_only ../tools`
- Python: deps managed by uv (`uv add --dev`, never hand-edit pins; CI runs
  `uv lock --check`); `uv run ruff check . ../tools`,
  `uv run ruff format --check . ../tools`, `uv run vulture` and
  `uv run pytest ../tools` (`tools/` is the CRAP checker and the release
  check, linted and tested from here)
- Emulator (`device/emulator/`, TypeScript run directly by Node, no build
  step): `pnpm install` (installs the workspace), then `pnpm run typecheck`
  (tsc 7), `pnpm run lint` (oxlint with type-aware rules via tsrs, all
  errors) and `pnpm test`, which boots
  `../build/ehymnboard.uf2` (or `$FIRMWARE_UF2`) in rp2040js and runs the
  scenario tests (CI splits them across jobs with `EMULATOR_SHARD=k/n`, so
  test files import `test` from `test/helpers.ts`, not `node:test`; see
  `device/emulator/README.md`). The board talks TLS to the emulator's router, so build it
  with `-DEHYMNBOARD_TEST_ROOT_CA=ON` (as CI does; it needs the example OTA
  key) to trust the test CA in `certs/test/`. `certs/roots.pem` is what real
  boards trust: `check-tls-roots.yml` checks the live server against it
  daily. Only erasable TypeScript syntax (no enums or parameter
  properties); import with `.ts` extensions
- Autobahn: the `ehymnboard_autobahn` build (an echo client on the same
  WebSocket code) runs the Autobahn fuzzingserver's sections 1-7 in the
  emulator: start the container as CI's `autobahn` job does, then
  `node autobahn/run.ts` in `device/emulator` (see `autobahn/README.md`).
  Every case must come back OK, NON-STRICT or INFORMATIONAL

### web/

- Checks: `pnpm run typecheck` (TypeScript 7), `pnpm run lint` (oxlint with
  type-aware rules via tsrs, config in `.oxlintrc.json`), `pnpm run test`,
  `pnpm run build`; formatting is checked once for the whole repository
- After changing `wrangler.jsonc`, regenerate `worker-configuration.d.ts`
  with `pnpm exec wrangler types`
- Accounts are Better Auth's, in the D1 database bound as `DB` (see
  `web/README.md`, "Accounts"): its tables are `ACCOUNT_MIGRATIONS` in
  `src/worker/account-migrations.ts`, which the Worker applies itself, so a
  Better Auth upgrade or plugin that adds fields needs a migration step there
  (`test/account-migrations.test.ts` fails until it has one). Don't keep a
  Better Auth instance or promise across requests: a Worker can't await one
  another request made. Every deploy needs `BETTER_AUTH_SECRET` and
  `SETUP_PASSWORD`
- Feature flags are Cloudflare Flagship's (the `FLAGS` binding, app
  `hymnboard`; see `web/README.md`, "Feature flags"), evaluated per board in
  `src/worker/flags.ts`. Locally the store starts empty, so every flag is off
  until made in it: the Worker tests make flags through its admin API
  (`test/flagship.ts`), and the e2e tests' server makes `partial-refresh`
  on for every board
- Don't change the device endpoints' paths, query parameters or response
  bytes, or the `/ws` messages (`state` and its `partial` option, `ping`/`pong`,
  `shown`, `redraw`, close codes): the firmware hard-codes them. `/firmware/image`
  without `slot` must keep serving slot A's image (a single upload's whole
  image): boards still on pico_fota_bootloader send no `slot`. The rasterizer
  is checked bit for bit against reference screens in `test/fixtures/render/`
  (`test/render.test.ts`); regenerate them only after a deliberate rendering
  change, with
  `UPDATE_RENDER_FIXTURES=1 pnpm vitest run --silent=false test/render.test.ts`
  in `web/`, and look at the screens it wrote before committing them

### e2e/

Full-stack tests: the firmware in the emulator talks to a running server's
real HTTP while Playwright drives its admin page (only through the page; no
server internals). Unless `E2E_BASE_URL` names a server, they build `web/`
and run it themselves under `wrangler dev` (Playwright's `webServer` in
`playwright.config.ts`), locally and in CI alike, with Flagship's
`partial-refresh` flag on in `wrangler dev`'s local flag store, so the panels
update partially as in production. Same TypeScript conventions as the emulator.

- Needs the firmware build. The tests import the emulator's source by
  relative path and run `web/`'s scripts; `ehymnboard-emulator` and
  `ehymnboard-web` are `workspace:*` dependencies so a filtered install
  (`pnpm install --filter ehymnboard-e2e...`) brings their packages too
- `pnpm install`, `pnpm exec playwright install chromium`, then `pnpm test`.
  `signIn.setup.ts` signs in through the page first, creating the first
  account with the server's setup password if there's none (`e2e-setup` on
  the tests' own server). Against another server:
  `E2E_BASE_URL=… E2E_SETUP_PASSWORD=… pnpm test` (`E2E_EMAIL` and
  `E2E_PASSWORD` default to e2e@example.com and e2e-password); it must run with `EXTRA_DEVICE_IDS=0000000000000000` (the emulated board's
  ID), or `/ws` refuses the board
- `pnpm run typecheck`, `pnpm run lint`
- The selectors are what a person sees, so a rewritten admin page passes
  unchanged if it keeps the six text boxes, Apply/Clear buttons, the SVG
  board picture with one `<image>` per screen, and the "Hymn Boards" link to
  a table with a row per board under the headings Status, Last seen, Booted
  and Firmware, above a "Latest firmware …" line. A test that must change
  for a rewrite flags a behaviour change

### .github/workflows/

- actionlint (CI's `actionlint` job) lints every workflow
