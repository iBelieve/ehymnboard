/*
 * eHymnBoard full-stack end-to-end tests
 * Copyright (C) 2026  Michael Spencer <sonrisesoftware@gmail.com>

 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.

 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.

 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

// A release is installed from GitHub: the admin lists the releases that
// release.yml attached firmware to, an admin picks one, the server downloads
// it and checks its signatures, and the boards install it over the air,
// keeping their panels. A release whose signature doesn't hold is refused
// and never offered.
import { OtaBuild } from "../../device/emulator/src/ota-image.ts";
import { expect, FIRMWARE, onVersion, publishRelease, screenshot, test } from "./fixtures.ts";

const BUNDLE = "ehymnboard_ota_bundle.bin";
const VERSION = "firmware_version.txt";

test.skip(
  process.env.E2E_BASE_URL !== undefined,
  "another server asks the real GitHub, not the tests' stand-in",
);

test("a release on GitHub is installed on the boards from the admin page", async ({
  admin,
  board,
  github,
  request,
}, testInfo) => {
  const page = admin.page;
  const build = new OtaBuild(FIRMWARE);
  const NEXT = build.nextVersion("rel2");
  const TAMPERED = build.nextVersion("rel3");
  // Slot B's image changed after it was signed: its signature no longer holds
  const tampered = build.bundleFor(TAMPERED);
  tampered[tampered.length - 1024] ^= 1;
  github.releases = [
    {
      tag: "releases/2026-12-13",
      name: "Advent 3 A+D 2026",
      publishedAt: "2026-12-13T12:00:00Z",
      assets: { [BUNDLE]: tampered, [VERSION]: `${TAMPERED}\n` },
    },
    {
      tag: "releases/2026-12-06",
      name: "Advent 2 A+D 2026",
      publishedAt: "2026-12-06T12:00:00Z",
      assets: { [BUNDLE]: build.bundleFor(NEXT), [VERSION]: `${NEXT}\n` },
    },
    {
      tag: "releases/2026-11-29",
      name: "Advent 1 A+D 2026",
      publishedAt: "2026-11-29T12:00:00Z",
      assets: { "notes.txt": "no firmware" },
    },
  ];
  const shot = (name: string) => screenshot(page, testInfo, name);
  // A release's row, and the warning or error under it
  const release = (name: string) =>
    page.getByRole("table", { name: "Releases" }).getByRole("rowgroup").filter({ hasText: name });

  await admin.apply(["Hymn", "1", "", "", "", "2"]);
  await board.untilSerial(`OTA: firmware is up to date (${build.version})`);
  await board.nextUpdate();
  expect(board.emu.displays.length).toBe(3);

  // The admin lists the releases, and which have firmware to install.
  await admin.openBoards();
  await expect(release("Advent 1 A+D 2026")).toContainText("No firmware attached");
  await expect(
    release("Advent 2 A+D 2026").getByRole("button", { name: "Install…" }),
  ).toBeVisible();
  await shot("1-releases.png");

  // The tampered release is refused, and the boards aren't offered it.
  await release("Advent 3 A+D 2026").getByRole("button", { name: "Install…" }).click();
  await release("Advent 3 A+D 2026")
    .getByRole("button", { name: "Install on every board" })
    .click();
  await expect(release("Advent 3 A+D 2026")).toContainText(
    "Slot B's image isn't signed with the release key",
  );
  await expect(page.getByText(`Latest firmware ${build.version}`)).toBeVisible();
  await shot("2-tampered-refused.png");

  // The good one is offered to the boards.
  await release("Advent 2 A+D 2026").getByRole("button", { name: "Install…" }).click();
  await shot("3-confirm.png");
  await release("Advent 2 A+D 2026")
    .getByRole("button", { name: "Install on every board" })
    .click();
  await expect(release("Advent 2 A+D 2026").getByText("Offered to the boards")).toBeVisible();
  await expect(
    page.getByText(`Latest firmware ${NEXT} (uploaded just now, release releases/2026-12-06)`),
  ).toBeVisible();

  // Only the good release reaches the board, which installs it, keeping its
  // panels, and the admin shows it on it.
  await board.installs(build.version, NEXT);
  await expect(await admin.boardField(board.id, "Firmware")).toHaveText(onVersion(NEXT), {
    useInnerText: true,
  });
  await shot("4-installed.png");

  // While the boards are offered firmware from before signing (the bridge,
  // say: a board on the A/B bootloader isn't offered a single image), the
  // confirmation warns that a board still on such firmware can't install a
  // release.
  await publishRelease(request, "bridge-e2e", new Uint8Array(4096).fill(7));
  await admin.openBoards();
  await release("Advent 2 A+D 2026").getByRole("button", { name: "Install…" }).click();
  await expect(release("Advent 2 A+D 2026")).toContainText(
    "install one only once every board runs the bridge",
  );
  await shot("5-unsigned-warning.png");
  // The server downloaded each release it was asked to install, once.
  expect(github.requests.filter((p) => p.startsWith("/download/")).toSorted()).toEqual([
    `/download/releases/2026-12-06/${BUNDLE}`,
    `/download/releases/2026-12-06/${VERSION}`,
    `/download/releases/2026-12-13/${BUNDLE}`,
    `/download/releases/2026-12-13/${VERSION}`,
  ]);
});
