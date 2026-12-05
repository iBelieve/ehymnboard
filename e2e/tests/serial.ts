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

// The admin's computer's end of a board's USB serial port, for the "Set up
// a board" page: a stand-in for the browser's Web Serial, wired to the
// emulated board's console.
import type { Page } from "@playwright/test";
import { type Board, expect } from "./fixtures.ts";

/**
 * A navigator.serial whose one port is the board's USB serial port: what
 * the page writes goes to `fakeSerialWrite`, and a `fake-serial` event's
 * text is what the board printed. Plain JavaScript, run in the page.
 */
export const FAKE_SERIAL = `(() => {
  let feed;
  const port = {
    readable: null,
    writable: null,
    getInfo: () => ({ usbVendorId: 0x2e8a, usbProductId: 0x000a }),
    async open() {
      port.readable = new ReadableStream({ start: (c) => { feed = c; } });
      port.writable = new WritableStream({
        write: (chunk) => window.fakeSerialWrite(new TextDecoder().decode(chunk)),
      });
    },
    async close() { feed = undefined; },
  };
  window.addEventListener("fake-serial", (e) => {
    try { feed?.enqueue(new TextEncoder().encode(e.detail)); } catch {}
  });
  Object.defineProperty(navigator, "serial", {
    value: { requestPort: async () => port, getPorts: async () => [port] },
  });
})();`;

/**
 * Wires the page's navigator.serial to the board, and runs the board while
 * `act` does, as a board plugged into the admin's computer runs. Its USB
 * FIFO is small, so what the page writes goes in as it has room. What the
 * page writes that `lost` picks never reaches the board.
 */
export async function plugIn(
  page: Page,
  board: Board,
  act: () => Promise<void>,
  lost: (written: string) => boolean = () => false,
) {
  let typing = "";
  const type = () => {
    if (typing === "") {
      return;
    }
    try {
      board.emu.typeSerial(typing);
      typing = "";
    } catch {
      // No room yet (or no USB port yet, while it restarts): next time
    }
  };
  // Once `act` is done, the board is unplugged: what either side sends after
  // goes nowhere (the board's events have no off())
  let plugged = true;
  await page.exposeFunction("fakeSerialWrite", (text: string) => {
    if (!plugged || lost(text)) {
      return;
    }
    typing += text;
    type();
  });
  board.emu.board.on("serial", (text) => {
    if (!plugged) {
      return;
    }
    void page
      .evaluate((t) => window.dispatchEvent(new CustomEvent("fake-serial", { detail: t })), text)
      .catch(() => undefined);
  });
  const run = { finished: false };
  // In short slices, letting the page's calls in between: while the board
  // has no connection open, one long run would take the event loop
  const running = (async () => {
    const end = board.emu.simMs + 60 * 60_000;
    while (!run.finished) {
      if (board.emu.simMs > end) {
        throw new Error("the page took an hour of the board's time");
      }
      type();
      await board.emu.runFor(200);
      await new Promise((resolve) => setImmediate(resolve));
    }
  })();
  try {
    await act();
  } finally {
    run.finished = true;
    await running;
    plugged = false;
  }
}

/** Connects the "Set up a board" page to the board, and waits for it to read it. */
export async function connectBoard(page: Page, board: Board) {
  await page.getByRole("button", { name: "Connect a board" }).click();
  await expect(page.getByText(board.id)).toBeVisible({ timeout: 30_000 });
}
