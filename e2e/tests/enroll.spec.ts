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

// A board enrolls the secret it made itself, as the boards in the church
// will once they run firmware that sends one: the server takes it only once
// an admin lets the board enroll, from the Hymn Boards page, and refuses any
// other from then on. Its panels don't change.
import { expect, test } from "./fixtures.ts";
import { FAKE_SERIAL, connectBoard, plugIn } from "./serial.ts";

test("a board enrolls its own secret once an admin lets it, and its panels don't change", async ({
  admin,
  board,
}) => {
  const page = admin.page;
  await page.addInitScript(FAKE_SERIAL);
  await admin.apply(["Hymn", "7", "", "", "", "8"]);
  await board.nextUpdate();
  const drawn = board.emu.displays.length;

  try {
    // An admin sets the board up, but the secret the server made for it
    // never reaches it: the server knows it, with another secret, and
    // refuses it
    await admin.openBoards();
    await page.getByRole("link", { name: "Set up a board" }).click();
    const refused = board.emu.net.requests.length;
    await plugIn(
      page,
      board,
      async () => {
        await connectBoard(page, board);
        await page.getByLabel("Name", { exact: true }).fill("Enrolling Board");
        await page.getByRole("button", { name: "Set it up", exact: true }).click();
        await expect(page.getByText("The board didn't answer `secret`")).toBeVisible({
          timeout: 60_000,
        });
      },
      (written) => written.startsWith("secret "),
    );
    await board.emu.until(
      "the server to refuse its socket",
      () => board.emu.net.requests.slice(refused).some((r) => r.path === "/ws" && r.status === 403),
      120_000,
    );
    await admin.openBoards();
    let row = page.getByRole("row").filter({ hasText: board.id });
    await expect(row).toContainText("Enrolling Board");
    await expect(row).toContainText("Offline");

    // An admin lets it enroll: the next secret it sends is its own
    await row.getByRole("button", { name: "Reset…" }).click();
    await row.getByRole("button", { name: "Reset secret" }).click();
    await expect(row).toContainText("may enroll until");
    const from = board.emu.serial.length;
    await board.emu.untilSerial("WS: live", 300_000, from);

    await admin.openBoards();
    row = page.getByRole("row").filter({ hasText: board.id });
    await expect(row).toContainText("Enrolled its secret");
    await expect(row).toContainText("Live");

    // From then on, it stays on with that secret
    await board.quiet(60_000);
    await admin.openBoards();
    await expect(page.getByRole("row").filter({ hasText: board.id })).toContainText("Live");
    expect(board.emu.displays.length, "no redraw").toBe(drawn);
  } finally {
    await admin.forgetBoard(board.id);
  }
});
