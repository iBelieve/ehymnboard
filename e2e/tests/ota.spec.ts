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

// A release goes out over the air: it's uploaded to the server the way a
// release is published (POST /firmware, as in device/README.md), a board
// running the previous release is told about it over its WebSocket, downloads
// the image for the A/B bootloader's other slot, reboots into it and commits
// it, and the admin page shows the board on the new version.
import { OtaBuild } from "../../device/emulator/src/ota-image.ts";
import { expect, FIRMWARE, onVersion, publishRelease, test } from "./fixtures.ts";

test("a published release is installed over the air and reported", async ({
  admin,
  board,
  request,
}) => {
  // The same build relabelled as a new release: an image the bootloader
  // accepts (same key) that reports another version. (The board fixture has
  // the server offering the build's own version.)
  const build = new OtaBuild(FIRMWARE);
  const NEXT = build.nextVersion("ota2");
  await admin.apply(["Hymn", "1", "", "", "", "2"]);

  // On the current release, the board stays put and shows the hymns.
  await board.untilSerial(`OTA: firmware is up to date (${build.version})`);
  await board.nextUpdate();
  await expect(await admin.boardField(board.id, "Firmware")).toHaveText(onVersion(build.version), {
    useInnerText: true,
  });
  const shown = board.emu.displays.length;
  expect(shown).toBe(3);

  // A new release is published.
  await publishRelease(request, NEXT, build.bundleFor(NEXT));
  await admin.openBoards();
  await expect(admin.page.getByText(`Latest firmware ${NEXT}`)).toBeVisible();

  await board.installs(build.version, NEXT);

  // The admin shows the board on the new release...
  await expect(await admin.boardField(board.id, "Firmware")).toHaveText(onVersion(NEXT), {
    useInnerText: true,
  });
  // ...and the update kept its saved screens: nothing downloaded or redrawn.
  const after = await board.quiet(60_000);
  expect(after.images).toEqual([]);
  expect(board.emu.displays.length).toBe(shown);
});
