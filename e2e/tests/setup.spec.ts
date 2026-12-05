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

// An admin sets a board up on the admin's "Set up a board" page, over USB:
// the page talks Web Serial to the real firmware's console in the emulator
// (the browser's navigator.serial is a stand-in wired to the board's USB
// serial port), makes the board's record on the server, writes the secret
// the server made, gives it its WiFi networks and restarts it. Its panels
// don't change.
import { type Board, expect, test } from "./fixtures.ts";
import { FAKE_SERIAL, connectBoard, plugIn } from "./serial.ts";

test.use({ viewport: { width: 900, height: 1000 }, deviceScaleFactor: 2 });

/** The board's `show`, typed at its console as a person at a terminal would. */
async function show(board: Board): Promise<unknown> {
  const from = board.emu.serial.length;
  board.emu.typeSerial("show\n");
  await board.emu.untilSerial(/#ok \{.*\}\r?\n/, 10_000, from);
  const json = /#ok (\{.*\})/.exec(board.emu.serial.slice(from))?.[1] ?? "";
  const parsed: unknown = JSON.parse(json);
  return parsed;
}

test("a board is set up over USB from the admin page, and its panels don't change", async ({
  admin,
  board,
}, testInfo) => {
  const page = admin.page;
  await page.addInitScript(FAKE_SERIAL);
  await admin.apply(["Hymn", "1", "", "", "", "2"]);
  // Its first boot draws the screens; from then on they must stay
  await board.nextUpdate();
  const drawn = board.emu.displays.length;
  const requested = board.emu.net.requests.length;
  // Where its output stood when it last restarted
  let restartedAt = -1;
  board.emu.board.on("reboot", () => {
    restartedAt = board.emu.serial.length;
  });
  const before = await show(board);
  // A board fresh from a build with networks took them into its config at
  // its first boot, and made a secret of its own
  expect(before).toMatchObject({ secret: true, networks: ["SSID_1", "SSID_2"] });

  const shot = async (name: string) => {
    const file = testInfo.outputPath(name);
    await page.screenshot({ path: file, fullPage: true });
    await testInfo.attach(name, { path: file, contentType: "image/png" });
  };

  try {
    await admin.openBoards();
    await page.getByRole("link", { name: "Set up a board" }).click();
    await expect(page.getByRole("heading", { name: "Set up a board" })).toBeVisible();

    await plugIn(page, board, async () => {
      await connectBoard(page, board);
      await expect(page.getByText("A new board")).toBeVisible();
      await shot("1-connected.png");

      // It made a secret, but the server has no record of it: a new board
      await expect(page.getByText("This board is set up already")).toHaveCount(0);
      await page.getByLabel("Name", { exact: true }).fill("Chapel Board");
      await page
        .getByRole("group", { name: "WiFi networks" })
        .locator("div")
        .filter({ hasText: "SSID_2" })
        .getByRole("button", { name: "Remove" })
        .click();
      // The network the emulator's access point is, with its password again:
      // the board's reconnecting after shows the page wrote it right. And one
      // that needs escaping
      await page.getByRole("button", { name: "Add a network" }).click();
      await page.getByLabel("Network name").fill("SSID_1");
      await page.getByLabel("Password").fill("PASSPHRASE_1");
      await page.getByRole("button", { name: "Add a network" }).click();
      await page.getByLabel("Network name").nth(1).fill('Church "Guest"');
      await page.getByLabel("Password").nth(1).fill("pass phrase \\ 1");
      await shot("2-filled-in.png");
      await page.getByRole("button", { name: "Set it up", exact: true }).click();
      await expect(page.getByText("Chapel Board is set up")).toBeVisible({ timeout: 60_000 });
      for (const step of [
        "Reading the board",
        "Saving the board on the server",
        "Writing its secret",
        "Removing the network SSID_2",
        "Adding the network SSID_1",
        'Adding the network Church "Guest"',
        "Checking what it saved",
        "Restarting it",
      ]) {
        await expect(page.getByText(`✓ ${step}`, { exact: true })).toBeVisible();
      }
      await shot("3-done.png");
    });

    // It restarted with what the page wrote
    await board.emu.until("the board to restart", () => restartedAt >= 0, 30_000);
    // Back online after the restart (not the reconnect before it, when the
    // server closed its socket): it joined WiFi with what the page wrote
    const restarted = await board.emu.untilSerial("eHymnboard starting", 30_000, restartedAt);
    await board.emu.untilSerial("WS: connected", 120_000, restarted);
    expect(board.emu.serial.slice(restarted)).toContain("- Connected to SSID_1");
    expect(await show(board)).toMatchObject({
      id: board.id,
      networks: ["SSID_1", 'Church "Guest"'],
      secret: true,
    });
    // And nothing on its panels changed: not for the setup, the server
    // closing its socket, or the restart, nor in the minute after
    await board.quiet(60_000);
    expect(board.emu.displays.length, "no redraw").toBe(drawn);
    // Nor did it download a screen again: what it saved survived the restart
    const downloads = board.emu.net.requests
      .slice(requested)
      .filter((r) => r.path.startsWith("/images/"));
    expect(
      downloads.map((r) => r.path),
      "no screen downloaded again",
    ).toEqual([]);

    // The server knows it by its new name, with the secret it made
    await admin.openBoards();
    const row = page.getByRole("row").filter({ hasText: board.id });
    await expect(row).toContainText("Chapel Board");
    await expect(row).toContainText("Secret set up");
    // Connected with the secret the server made and the page wrote: with any
    // other, the server would refuse it
    await expect(row).toContainText("Live");
    // A board that kept what it drew through the restart isn't flagged as
    // downloading the same screens again and again
    await expect(row).not.toContainText("Re-downloading");
    await shot("4-hymn-boards.png");
  } finally {
    await admin.forgetBoard(board.id);
  }
});
