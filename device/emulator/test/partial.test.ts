/*
 * eHymnBoard device emulator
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

// Partial refresh: with the state's "partial" option, the board updates a
// panel with display mode 2 from the image it keeps of what the panel shows.
// The panel model changes only the pixels where the new image differs from
// the old one given, so a wrong old image shows up as a wrong frame.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PARTIAL_REFRESH_MS, RAM_BYTES, ROW_BYTES } from "../src/epaper.ts";
import type { Emulator } from "../src/emulator.ts";
import { assertHeapHeadroom, assertNoPanelFaults, boot, waitForFirstImages } from "./helpers.ts";

const FULL = 0xf7;
const PARTIAL = 0xcf;

/** A white screen with black blocks, like large digits, placed by `n`. */
function hymn(n: number) {
  const image = new Uint8Array(RAM_BYTES).fill(0xff);
  for (let row = 200 + n * 3; row < 400; row++) {
    for (let col = 10 + n * 4; col < 50 + n * 4; col++) {
      // A gap down the middle of every other block, mid-byte
      image[row * ROW_BYTES + col] = n % 2 && col === 30 + n * 4 ? 0xf0 : 0x00;
    }
  }
  return image;
}

/**
 * A busy screen: 80 rows of 38 short black strokes, about 6 KB packed, so
 * three of them nearly fill the board's budget.
 */
function busy(n: number) {
  const image = new Uint8Array(RAM_BYTES).fill(0xff);
  for (let line = 0; line < 80; line++) {
    const row = 100 + line * 6;
    for (let stroke = 0; stroke < 38; stroke++) {
      image[row * ROW_BYTES + 2 + stroke * 2 + ((n + line) % 2)] = 0x00;
    }
  }
  return image;
}

let version = 0;

/** Waits for the board to tell the server it shows `etag`, after a round of updates. */
function waitForShown(emu: Emulator, etag: string) {
  emu.waitFor(
    `shown ${etag}`,
    () =>
      emu.server.sockets
        .at(-1)
        ?.received.some((m) => m.startsWith("shown ") && m.split(" ").includes(etag)) ?? false,
    60_000,
  );
}

/**
 * Gives `screen` a new image and returns how the board drew it, once that
 * round of updates is over (so the next change is a round of its own).
 */
function change(emu: Emulator, screen: number, draw = hymn) {
  const image = draw(++version);
  const before = emu.displays.length;
  const etag = `h${version}-${screen}`;
  emu.server.setImageBody(screen, etag, image);
  emu.waitFor(`screen ${screen} drawn`, () => emu.displays.length > before, 60_000);
  waitForShown(emu, etag);
  const display = emu.displays.at(-1);
  assert.ok(display);
  assert.equal(display.screen, screen);
  assert.deepEqual(display.frame, image, `screen ${screen} shows the new image`);
  return display.updateControl;
}

/**
 * Gives every screen a new image at once and returns how the board drew
 * them, once that round of updates is over.
 */
function changeAll(emu: Emulator) {
  const before = emu.displays.length;
  const images = [1, 2, 3].map((screen) => {
    const image = hymn(++version);
    emu.server.setImageBody(screen, `h${version}-${screen}`, image);
    return image;
  });
  emu.waitFor("all three drawn", () => emu.displays.length === before + 3, 60_000);
  waitForShown(emu, `h${version}-3`);
  return { round: emu.displays.slice(before), images };
}

/** Boots with partial refresh on, and waits until the first images are on. */
function bootPartial() {
  const emu = boot();
  emu.server.partialRefresh = true;
  // Images like the server's, which pack small (the emulator's own test
  // images are patterns that don't fit the budget)
  for (const screen of [1, 2, 3]) {
    emu.server.images.set(screen, { etag: `h0-${screen}`, body: hymn(0) });
  }
  const at = waitForFirstImages(emu);
  emu.waitFor(
    "the shown message",
    () => emu.server.sockets[0]?.received.some((m) => m.startsWith("shown h0-1")) ?? false,
    60_000,
  );
  return { emu, at };
}

test("updates partially once it knows what a panel shows, fully every 5th round and on a redraw, which starts the count again", () => {
  const { emu } = bootPartial();
  // Nothing is known about the panels after a boot
  assert.deepEqual(
    emu.displays.map((d) => d.updateControl),
    [FULL, FULL, FULL],
  );
  assert.match(
    emu.serial,
    /Screen 3's image kept for partial refresh \(\d+ bytes packed, \d+ in all\)/,
  );

  // Four partial updates, then a full one, then partial again
  const updates = Array.from({ length: 6 }, () => change(emu, 2));
  assert.deepEqual(updates, [PARTIAL, PARTIAL, PARTIAL, PARTIAL, FULL, PARTIAL]);
  // The other screens weren't touched, and the old image went to the RED RAM
  const panel = emu.board.panels[1];
  assert.ok(panel.transcript.includes("0x26 <81600 bytes>"));
  assert.ok(panel.transcript.includes("0x22 cf"));
  assertNoPanelFaults(emu);

  // A redraw is a full update of each screen, after which partial works again
  const before = emu.displays.length;
  emu.server.sockets.at(-1)?.sendText("redraw");
  emu.waitFor("the redraw", () => emu.displays.length === before + 3, 60_000);
  assert.deepEqual(
    emu.displays.slice(before).map((d) => d.updateControl),
    [FULL, FULL, FULL],
  );
  // It starts the count again: there was one round with a partial update
  // before it, and now there are four more before the next full one
  assert.deepEqual(
    Array.from({ length: 5 }, () => change(emu, 2)),
    [PARTIAL, PARTIAL, PARTIAL, PARTIAL, FULL],
  );
  assertNoPanelFaults(emu);
});

test("counts rounds for all three panels at once, so a full round updates every panel it changes fully", () => {
  const { emu } = bootPartial();
  // Four rounds with partial updates, each of one screen
  assert.deepEqual(
    [1, 2, 3, 1].map((screen) => change(emu, screen)),
    [PARTIAL, PARTIAL, PARTIAL, PARTIAL],
  );
  // The fifth round changes all three, and all three are full
  const { round, images } = changeAll(emu);
  assert.deepEqual(
    round.map((d) => [d.screen, d.updateControl]),
    [
      [1, FULL],
      [2, FULL],
      [3, FULL],
    ],
  );
  round.forEach((d, i) => assert.deepEqual(d.frame, images[i], `screen ${d.screen}`));
  // Then the count starts again for every panel
  assert.deepEqual(
    [2, 3, 1].map((screen) => change(emu, screen)),
    [PARTIAL, PARTIAL, PARTIAL],
  );
  assertNoPanelFaults(emu);
});

test("updates every screen the lines change together, partially, once all three are downloaded", () => {
  const { emu } = bootPartial();
  const serialBefore = emu.serial.length;
  const { round, images } = changeAll(emu);
  assert.deepEqual(
    round.map((d) => [d.screen, d.updateControl]),
    [
      [1, PARTIAL],
      [2, PARTIAL],
      [3, PARTIAL],
    ],
  );
  round.forEach((d, i) => assert.deepEqual(d.frame, images[i], `screen ${d.screen}`));
  // Every panel's waveform is loaded before any update starts, so they start
  // a moment apart at most: each was still running when the last finished
  const serial = emu.serial.slice(serialBefore);
  assert.ok(
    serial.lastIndexOf("New image for screen") < serial.indexOf("Turning on display"),
    "all three downloaded before any update starts",
  );
  const finished = round.map((d) => d.atMs);
  const spread = Math.max(...finished) - Math.min(...finished);
  assert.ok(spread < PARTIAL_REFRESH_MS, `screens refresh together, finishing ${spread} ms apart`);
  assertNoPanelFaults(emu);
});

test("a partial update the panel missed is drawn again with a full one, and the next starts from the right image", () => {
  const { emu, at } = bootPartial();
  assert.equal(change(emu, 2), PARTIAL);
  emu.board.panels[1].missUpdates = 1;
  // change() checks the panel shows the new image
  assert.equal(change(emu, 2), FULL);
  emu.waitForSerial("Screen 2 didn't draw its image, trying again with a full update", 1_000, at);
  // A wrong old image would leave the wrong pixels on the panel
  assert.equal(change(emu, 2), PARTIAL);
  assertNoPanelFaults(emu);
});

test("is off unless the server turns it on, and a reboot starts with full updates", () => {
  const { emu, at } = bootPartial();
  assert.equal(change(emu, 1), PARTIAL);

  // Turned off: every update is full, and the images are let go. Turning it
  // off or on redraws nothing: the panels only change when the lines do
  let drawn = emu.displays.length;
  emu.server.setPartialRefresh(false);
  emu.waitForSerial("Partial refresh turned off", 5_000, at);
  emu.run(60_000);
  assert.equal(emu.displays.length, drawn, "nothing redrawn when it turns off");
  assert.equal(change(emu, 1), FULL);
  assert.equal(change(emu, 1), FULL);

  // Turned back on: the first update is full, as the panel's image wasn't kept
  drawn = emu.displays.length;
  const off = emu.serial.length;
  emu.server.setPartialRefresh(true);
  emu.waitForSerial("Partial refresh turned on", 5_000, off);
  emu.run(60_000);
  assert.equal(emu.displays.length, drawn, "nothing redrawn when it turns on");
  assert.equal(change(emu, 1), FULL);
  assert.equal(change(emu, 1), PARTIAL);

  // After a reboot nothing is known about the panels
  const cycled = emu.serial.length;
  emu.powerCycle();
  emu.waitForSerial("Partial refresh turned on", 60_000, cycled);
  assert.equal(change(emu, 1), FULL);
  assert.equal(change(emu, 1), PARTIAL);
  assertNoPanelFaults(emu);
});

test("keeps enough heap for TLS with busy screens near the budget", () => {
  const { emu } = bootPartial();
  // Each panel's image is kept in turn, so all three are held by the end.
  // Six changes: four partial, the fifth round full, then partial again
  for (let round = 0; round < 2; round++) {
    for (const screen of [1, 2, 3]) change(emu, screen, busy);
  }
  const kept = [
    ...emu.serial.matchAll(/kept for partial refresh \(\d+ bytes packed, (\d+) in all\)/g),
  ];
  const most = Math.max(...kept.map(([, all]) => Number(all)));
  assert.ok(most > 17 * 1024, `the images came near the budget (${most} bytes)`);
  // A busy update after all three are kept is still partial
  assert.equal(change(emu, 2, busy), PARTIAL);
  assertHeapHeadroom(emu);
  assertNoPanelFaults(emu);
});
