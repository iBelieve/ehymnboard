# eHymnBoard web app and backend (Workers)

The hymn board server: a Cloudflare Worker written in TypeScript with
[Hono](https://hono.dev), a React admin built with Vite, and a single
`HymnBoard` Durable Object (SQLite-backed) that holds the lines, the rendered
screens, device status and the OTA firmware image. Production runs on
Cloudflare as the Worker `hymnboard`, at `hymnboard.sonrise.io` (see
"Cloudflare (production)").

## Layout

| Path          | What it is                                                                                                   |
| ------------- | ------------------------------------------------------------------------------------------------------------ |
| `src/worker/` | Hono routes (`index.ts`), the `HymnBoard` Durable Object, board records and healthchecks.io pings            |
| `src/client/` | The React admin: line editor, live board preview, the Hymn Boards status page                                |
| `src/shared/` | Code both sides run: screen geometry, API types, and the 1-bit text rasterizer (opentype.js + scanline fill) |
| `test/`       | Rasterizer tests against reference screens (`fixtures/render/`) and endpoint tests in the Workers runtime    |

The device endpoints answer byte for byte as the old Flask server's did
(`server/` at commit 02ece7f): `GET /images/{1,2,3}` returns the raw
81,600-byte buffer with a bare SHA-1 `ETag` (or 304 for a matching `?etag=`,
unless `&redraw=1`, which newer boards add when redrawing; see below). Newer
boards also add `&packed=1`, and get the same image packed as runs of pixels
(`src/shared/pixel-runs.ts`; the format is in `device/src/shown_images.h`),
a few KB instead of 81,600 bytes, with the same `ETag`. A board takes at
most 32 KB packed, so `PUT /api/lines` refuses lines whose screen would pack
to more (only contrived text does, like stacks of accents). Those boards can't
read raw images, so once they run that firmware the server must keep
answering `packed=1`. The other device endpoints are `/device_booted`, `/ok`
and the OTA endpoints `/firmware/latest` and `/firmware/image`. A release is
uploaded as a bundle of two images, one for each slot of the boards' A/B
bootloader, and `/firmware/image?slot=b` (or `a`) serves one of them; without
`slot` it serves slot A's, as boards on pico_fota_bootloader expect (see
`src/worker/firmware.ts`).

Boards also keep a WebSocket open at `GET /ws` (the messages are in
[device/README.md](../device/README.md#talking-to-the-server)), so the
server pushes each change instead of the boards polling. The `HymnBoard`
Durable Object accepts the sockets with the Hibernation API, tagged by board,
so it can be evicted between changes while the sockets stay
open: the runtime answers the boards' `ping` with `pong` itself
(`setWebSocketAutoResponse`), and each socket's board ID is in its
attachment. Applying lines or uploading firmware sends every board the new
`state`. Only boards with a record may connect (403 otherwise), plus any in
`EXTRA_DEVICE_IDS` (comma separated, for the e2e tests' emulated board;
leave it unset in production); see "Boards and their secrets" below. While any board is
connected, an alarm every 10 minutes pings each live board's
healthchecks.io check and closes sockets that stopped pinging. The first
alarm between 3 AM and 5 AM in a board's time zone (the one Cloudflare places
its IP address in, `request.cf.timezone` on its upgrade request, or
America/Chicago if it isn't known, as 3 AM UTC is an American evening)
sends the board `redraw`, once a night, and the board downloads and
redraws every screen with a full refresh (see `src/worker/redraw.ts`). It
asks for each image with its ETag and `redraw=1`, and gets it even though it's
current. That download isn't an update: it doesn't change the board's "last
updated" time or count towards flagging it for not keeping its ETag. Sockets stay
open across a deploy, but their ping times stop updating, so after a deploy
the boards' sockets from before it are closed (code 4002) by whichever comes
first: the admin's next look at the boards, a board connecting or sending
`shown` (its pings don't wake the Durable Object), or the alarm, and the
boards reconnect. A socket opening and closing is logged to the board's check
too (pings need `HEALTHCHECKS=on`, which the production
Worker and the Worker tests (with `fetch` mocked) set, and previews,
`pnpm dev` and the e2e tests' server don't), and the admin's Hymn Boards page
(`#boards`) shows each board as Live or Offline.

## Boards and their secrets

Each board the server knows has a record in the `HymnBoard` Durable Object
(the `boards` table, `src/worker/boards.ts`): its name, its place on the Hymn
Boards page, its healthchecks.io check, and the SHA-256 of its secret. The
first two boards' records came from the old `devices.ts`.

A board's secret is 32 random bytes in its flash (see
[device/README.md](../device/README.md#board-config)), sent on its socket's
upgrade as `Authorization: Bearer <64 hex digits>`, over TLS. A board gets a
secret in one of two ways:

- Set up over USB, on the admin's "Set up a board" page (`#setup`, admins
  only, linked from the Hymn Boards page). It talks to a board plugged into
  the admin's computer over Web Serial (Chrome or Edge on a computer, Chrome
  on Android), through the board's USB console
  ([device/README.md](../device/README.md#board-config)): it reads the
  board's id and config with `show`, makes or renames its record with
  `POST /api/boards` (`{ "id", "name" }`, which answers a new secret),
  writes the secret, adds and removes WiFi networks, changes its server if
  asked, checks with `show` that the board saved it all, and restarts the
  board. The board's old secret stops working at once, and its socket is
  closed. The panels don't change (a restart redraws nothing), unless the
  server changes: then the board shows the new server's lines, which the
  page warns of. The page checks everything the board would refuse before
  it changes anything, and works out the changes from what the board has
  when it starts, so if a step fails, set the board up again.
  `src/client/boardConsole.ts` is the page's side of the console;
  `e2e/tests/setup.spec.ts` runs the page against the real firmware.
- Enrolling, for a board that made its own secret (firmware that seeds its
  config makes one at its first boot; see
  [device/README.md](../device/README.md#board-config)): an admin's "Let it
  enroll" on the Hymn Boards page (or "Reset secret" for a board that has one; both are
  `POST /api/boards/<id>/reset-secret`) forgets the board's secret and closes
  its socket, and for the next hour the first secret the board sends becomes
  its own. The page shows until when, and then when it enrolled. Only then:
  the board ids are in this repository, so anyone could claim a board's
  secret before it did. Outside that hour a board without a secret that sends
  one is treated as sending none. A board from `EXTRA_DEVICE_IDS` has no
  record, so it never enrolls.

From then on a socket with another secret is refused. One with none
(firmware from before secrets) is refused while the board's socket with its
secret is open (so it can't knock the board off), and once Flagship's
`require-board-secret` flag is on for that board, whose rules match only
`deviceId`. If Flagship can't answer, the board may connect. An admin can rename a board or change its
healthchecks.io check, or remove it with `null`, with
`PATCH /api/boards/<id>` (`{ "name", "healthcheck_url" }`), for example with
`curl` and an API key, and remove a board (a mistyped one, say) with
`DELETE /api/boards/<id>`: it's refused from then on and leaves the page. Flagship rules can match a board's name, so key them
on `deviceId` instead, or a rename takes the board out of them.

## Development

```sh
pnpm install
pnpm dev          # Vite + the Worker in the Workers runtime, with hot reload, on :8000
pnpm test         # rasterizer + Worker tests
pnpm typecheck && pnpm lint   # tsc 7, oxlint (type-aware via tsrs); Prettier runs from the root
pnpm build        # dist/client (admin) and dist/hymnboard (Worker)
```

`pnpm dev` turns `wrangler.jsonc`'s `HEALTHCHECKS=on` off (in
`vite.config.ts`), so local requests never ping the boards' real checks, and
gives itself the secrets below, with `dev` as the setup password: open the
admin and create the first account. After changing `wrangler.jsonc`, run
`pnpm exec wrangler types` to regenerate `worker-configuration.d.ts` (with any
`.dev.vars` moved aside: the command reads it too, and would declare its
secrets as always set).

## Accounts

The admin is for signed-in accounts only, each with an email and password,
through [Better Auth](https://better-auth.com). Its tables live in a D1
database (the `DB` binding: `hymnboard` for production, `hymnboard-previews`
for every preview), apart from the boards' `HymnBoard` object: someone signs
in before we know which boards they look after, and accounts, like the
churches and memberships to come, are rows to look up across everything
rather than one object's state. The Worker brings the tables up to date
itself, the first time an isolate needs them, from hand-written versioned
steps (`ACCOUNT_MIGRATIONS` in `src/worker/account-migrations.ts`), so a
deploy needs no `wrangler d1 migrations apply`; a test checks they hold
everything Better Auth wants. Better Auth is loaded only by the admin's
requests, so the boards' never load it.

- An account is an **admin**, who also manages accounts (on the admin's
  Accounts page: add, remove, set a password) and uploads firmware, or a
  **user**, who changes the lines. Nobody signs themselves up. Everyone
  changes their own name and password on their Profile page (`#profile`,
  their name in the menu); only admins get the Accounts page (`#accounts`).
- Until the first account exists, the admin page offers to create it, an
  admin, to whoever knows the deploy's `SETUP_PASSWORD`.
- Everyone can make API keys on their Profile page, for scripts and
  workflows. A key acts as its account, with its role, on `/api/state`,
  `/api/lines`, `/api/screens/N` and (an admin's) `/firmware` (see
  `device/README.md`), sent as `Authorization: Bearer <key>` or
  `X-Api-Key: <key>`. It can't manage accounts or keys. An admin setting an
  account's password, or removing it, deletes its keys. Setting the lines:

  ```sh
  curl -X PUT https://hymnboard.sonrise.io/api/lines \
    -H "Authorization: Bearer $HYMNBOARD_API_KEY" \
    -H "Content-Type: application/json" \
    -d '{"lines": ["Hymn 334", "Psalm 23", "Hymn 685", "", "", ""]}'
  ```

  It answers with the board's state, as `GET /api/state` does.

- Sign-ins are limited per address (Better Auth's rate limit, by
  `CF-Connecting-IP`, counted in the database), and so are tries at the
  setup password, three in 10 seconds. Sessions last 30 days from the last visit.
- No email is sent yet: an admin sets a forgotten password. Emailed codes,
  passkeys and password-reset emails are Better Auth plugins away, since
  every account already has its email.

Two secrets, on every deploy (the Worker's secrets, and the previews' base
config):

| Secret               | What it's for                                                                                                    |
| -------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `BETTER_AUTH_SECRET` | Signs the session cookies; at least 32 random characters (`openssl rand -base64 32`). Without it nobody signs in |
| `SETUP_PASSWORD`     | Creates the first account, while there's none; without it, nobody can                                            |

The e2e tests (`e2e/`) run this package's build themselves, under
`wrangler dev`, so they need no server started first (see
[e2e/README.md](../e2e/README.md)).

## Cloudflare (production)

Production is the Worker `hymnboard` in the Sonrise Software account, at
`https://hymnboard.sonrise.io` (the boards' address),
`https://hymnboard.mluther.org` (the church's address for the admin), both
Workers custom domains, and <https://hymnboard.sonrise.workers.dev>. Its Durable Object holds the lines,
device status and firmware the boards use.
`wrangler.jsonc` sets `HEALTHCHECKS=on`, so it pings the boards'
healthchecks.io checks (previews don't inherit it).

[Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/)
deploys every push to `master` that changes the web app. Its settings (Worker
**hymnboard** > Settings > Build):

| Setting           | Value                                                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------------------- |
| Branch            | `master`                                                                                                |
| Root directory    | `web`                                                                                                   |
| Build command     | `pnpm install --frozen-lockfile --filter ehymnboard-web && pnpm run build`                              |
| Deploy command    | `pnpm exec wrangler deploy`                                                                             |
| Build watch paths | `web/*`, `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `.node-version`, `tsconfig.base.json` |

The build variable `SKIP_DEPENDENCY_INSTALL=1` turns off Workers Builds' own
install, which would install the whole workspace; the build command installs
only `web/`'s dependencies instead. Workers Builds takes
pnpm from the root `package.json`'s `packageManager` and Node from
`.node-version`. `wrangler deploy` reads the config the Vite build wrote
(`.wrangler/deploy/config.json` points it at `dist/hymnboard/wrangler.json`),
so it deploys exactly what was built.

The Worker's secrets, `BETTER_AUTH_SECRET` and `SETUP_PASSWORD` (see
"Accounts"), are set in Settings > Variables and Secrets, or with
`pnpm exec wrangler secret put BETTER_AUTH_SECRET`. Set them before the first
deploy of any new Worker. Once the first account exists, `SETUP_PASSWORD`
does nothing, so it can be deleted.

### Firmware releases

The Hymn Boards page lists the newest firmware releases on GitHub and installs
one on the boards (see device/README.md, "Releases"). The Worker downloads the
release's OTA bundle and checks its signatures before it offers it
(`src/worker/releases.ts`), with these vars:

| Var              | What it's for                                                                                                                                                                                      |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OTA_PUBLIC_KEY` | The release key's public half: `device/certs/ota-signing.pub.pem`'s text. Without it, nothing installs from GitHub (uploads still work)                                                            |
| `GITHUB_TOKEN`   | A secret, for production: a fine-grained token with read-only access to public repositories. Without it, GitHub allows 60 requests an hour per address, which the Worker shares with other Workers |
| `GITHUB_API`     | GitHub's API, `https://api.github.com` unless set (the e2e tests point it at a stand-in)                                                                                                           |
| `RELEASES_REPO`  | The repository whose releases are listed, `iBelieve/ehymnboard` unless set                                                                                                                         |

Set `OTA_PUBLIC_KEY` with `pnpm exec wrangler secret put OTA_PUBLIC_KEY < ../device/certs/ota-signing.pub.pem`
(it isn't secret, but a secret keeps its line breaks and outlives deploys),
and the same with `wrangler preview base-config secret put` for previews.

### Previews

Every push to another branch that changes the web app gets its own
[Worker Preview](https://developers.cloudflare.com/workers/previews/): a URL
of its own, shown in a comment on the pull request, with its own empty Durable
Object, so a branch never touches the main deploy's data or another branch's.
Previews don't inherit bindings or vars, so `wrangler.jsonc`'s `previews`
block repeats the Durable Object binding and binds the previews' own D1
database; it has no `HEALTHCHECKS`,
so previews never ping healthchecks.io. It sets `EXTRA_DEVICE_IDS` to the
emulated board's ID, so the e2e tests can run against a preview. Workers Builds runs the same build
command and variable for previews, with `pnpm exec wrangler preview` as the
preview command.

Every preview shares one accounts database, `hymnboard-previews`, never
production's, so an account made on one preview signs in on all of them. They
need both secrets, set once in the Previews base config
(`pnpm exec wrangler preview base-config secret put BETTER_AUTH_SECRET`, and
the same for `SETUP_PASSWORD`); new previews start with them. Create the
previews' first account on any preview with the setup password.

### Feature flags (Flagship)

Feature flags come from [Cloudflare Flagship](https://developers.cloudflare.com/flagship/),
the binding `FLAGS` in `wrangler.jsonc` (production and previews share the app
**hymnboard**, in Compute > Flagship), read in `src/worker/flags.ts`. A flag is
evaluated with the board's `deviceId` (also the `targetingKey`, for
percentage rollouts) and its name as `board`, so a rule can turn it on for one
board, a few, or a share of them. A flag that isn't in the app is off; while
Flagship can't evaluate one, a connected board keeps what it was last told, and
a board connecting gets it off. Locally
(`pnpm dev`, the tests and the e2e tests' server) the binding is Wrangler's
own store, which starts empty, so every flag is off until one is made there:
the Worker tests put flags in it through its admin API, and the e2e tests'
server makes `partial-refresh` on for every board (see `e2e/README.md`).

| Flag                   | What it does                                                                                                                                                                                                                                                                 |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `require-board-secret` | Refuses the board's socket unless it sends a secret (see "Boards and their secrets"). Turn it on for a board only once the server has its secret (the Hymn Boards page says "Secret set up" or "Enrolled its secret"): one the board made and hasn't enrolled counts as none |
| `partial-refresh`      | Sends the board's `state` with `partial`, so it updates its panels with a partial refresh (see `device/README.md`). The admin shows a "Partial refresh" badge                                                                                                                |

`require-board-secret` is evaluated when a board connects without its
secret, so turning it on leaves sockets already open until the board next
reconnects.

The Durable Object evaluates `partial-refresh` whenever it sends a board `state`
(when lines or firmware change, or the board connects), and only then: a
board's panels only change after a `state`, so turning the flag on or off (or
editing a rule) in the dashboard reaches a board before its next update, with
no deploy. A change takes about a minute to reach Flagship's edge. To roll
back, turn the flag off (or take the board out of the rule); the board's next
update is a full refresh. The admin's badge shows what the board was last
told, so it changes with the next `state` too.

### Boards on TLS

The boards talk only to `https://hymnboard.sonrise.io` and
`wss://hymnboard.sonrise.io/ws` on port 443, and check the server's
certificate (see `device/README.md`).

`.github/workflows/check-tls-roots.yml` checks daily that Cloudflare's
certificate for `hymnboard.sonrise.io` (and the Worker's `workers.dev` name)
still chains to a root the boards trust.

### Production setup

- `hymnboard.sonrise.io` is a custom domain of the Worker (Worker
  **hymnboard** > Settings > Domains & Routes). It has no DNS record of its
  own besides the one the custom domain makes, and its certificate is
  Cloudflare's for custom domains; `check-tls-roots.yml` checks daily that the
  boards trust it.
- `hymnboard.mluther.org`, the address the church uses for the admin, is a
  custom domain of the Worker too.
- The zone's **WebSockets** setting must stay on for the boards' sockets.
- The boards' sockets hibernate, so they only wake the Durable
  Object for a `shown` message or a socket opening or closing. Otherwise it
  runs for HTTP requests (the admin's, and the boards' at boot, after a
  change and for the hourly firmware check) and the 10 minute alarm.
- Keep the ETag unquoted: the firmware stores the header value as is.
