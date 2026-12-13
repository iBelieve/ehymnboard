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
import { PARTIAL_REFRESH_MS, RAM_BYTES, ROW_BYTES } from "../src/epaper.ts";
import { packPixelRuns } from "../../../web/src/shared/pixel-runs.ts";
import type { Emulator } from "../src/emulator.ts";
import { OtaBuild } from "../src/ota-image.ts";
import {
  assertHeapHeadroom,
  assertNoPanelFaults,
  boot,
  FIRMWARE,
  test,
  waitForFirstImages,
} from "./helpers.ts";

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
 * A busy screen: `lines` rows, `step` apart, of 38 short black strokes. 135
 * rows (the default) take about 10 KB packed, so three of them nearly fill
 * the board's budget; 410 rows a row apart take nearly the most an image may
 * take packed.
 */
function busy(n: number, lines = 135, step = 3) {
  const image = new Uint8Array(RAM_BYTES).fill(0xff);
  for (let line = 0; line < lines; line++) {
    const row = 20 + line * step;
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
 * Gives `screens` new images at once, in one state message (so no round can
 * start from a state that changes only some of them), and returns how the
 * board drew them, once that round of updates is over.
 */
function changeTogether(emu: Emulator, screens = [1, 2, 3]) {
  const before = emu.displays.length;
  const images = screens.map((screen) => {
    const image = hymn(++version);
    emu.server.images.set(screen, { etag: `h${version}-${screen}`, body: image });
    return image;
  });
  emu.server.pushState();
  emu.waitFor("all drawn", () => emu.displays.length === before + screens.length, 60_000);
  waitForShown(emu, `h${version}-${screens.at(-1)}`);
  return { round: emu.displays.slice(before), images };
}

/** Boots with partial refresh on, and waits until the first images are on. */
function bootPartial() {
  const emu = boot();
  emu.server.partialRefresh = true;
  // Images like the server's: large digits on white (see hymn)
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

test("updates partially once it knows what a panel shows, fully every 5th time and on a redraw, which starts the count again", () => {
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
  // It starts the count again: screen 2 had one partial update before it,
  // and now has four more before its next full one
  assert.deepEqual(
    Array.from({ length: 5 }, () => change(emu, 2)),
    [PARTIAL, PARTIAL, PARTIAL, PARTIAL, FULL],
  );
  assertNoPanelFaults(emu);
});

test("updates every screen the lines change together, partially, once all three are downloaded", () => {
  const { emu } = bootPartial();
  const serialBefore = emu.serial.length;
  const { round, images } = changeTogether(emu);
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

test("a partial update that ends far too soon is caught though a panel started after it never gets busy", () => {
  const { emu } = bootPartial();
  // Screen 2's panel isn't connected any more, so starting its update takes
  // the 100 ms the board waits for BUSY, and screen 1's next partial update
  // ends after 30 ms without drawing
  emu.board.panels[1].unresponsive = true;
  const panel = emu.board.panels[0];
  const activate = panel.activate.bind(panel);
  let cutShort = true;
  panel.activate = () => {
    if (cutShort && panel.regs.updateControl === PARTIAL) {
      cutShort = false;
      panel.busyFor(30);
      return;
    }
    activate();
  };
  const before = emu.displays.length;
  const changed = emu.serial.length;
  const image = hymn(++version);
  emu.server.images.set(1, { etag: `h${version}-1`, body: image });
  emu.server.images.set(2, { etag: `h${version}-2`, body: hymn(version) });
  emu.server.pushState();
  emu.waitForSerial(
    "Screen 1 didn't draw its image, trying again with a full update",
    60_000,
    changed,
  );
  emu.waitFor("screen 1 drawn", () => emu.displays.length === before + 1, 60_000);
  const display = emu.displays.at(-1);
  assert.equal(display?.screen, 1);
  assert.equal(display.updateControl, FULL);
  assert.deepEqual(display.frame, image);
  assertNoPanelFaults(emu);
});

test("doesn't mix full and partial updates in a round, though each panel has its own count", () => {
  const { emu } = bootPartial();
  // Screen 1's next update is its fifth, and screen 2 has its own count
  assert.deepEqual(
    [1, 1, 1, 1, 2].map((screen) => change(emu, screen)),
    [PARTIAL, PARTIAL, PARTIAL, PARTIAL, PARTIAL],
  );
  // A change to screens 1 and 2, in one state message: screen 1 needs a full
  // update, so screen 2 gets one too, and screen 3, which the change doesn't
  // touch, isn't drawn
  const before = emu.displays.length;
  const { round, images } = changeTogether(emu, [1, 2]);
  assert.deepEqual(
    round.map((d) => [d.screen, d.updateControl]),
    [
      [1, FULL],
      [2, FULL],
    ],
  );
  round.forEach((d, i) => assert.deepEqual(d.frame, images[i], `screen ${d.screen}`));
  // Both counts start again, and screen 3's was never touched
  assert.deepEqual(
    [3, 2, 1].map((screen) => change(emu, screen)),
    [PARTIAL, PARTIAL, PARTIAL],
  );
  assert.equal(emu.displays.length, before + 5);
  assertNoPanelFaults(emu);
});

test("a panel that failed to draw doesn't make the other panels' updates full", () => {
  const { emu } = bootPartial();
  emu.board.panels[1].unresponsive = true;
  const failed = emu.serial.length;
  emu.server.setImageBody(2, `h${++version}-2`, hymn(version));
  emu.waitForSerial("Screen 2 didn't draw its image again", 60_000, failed);
  // Screen 2 is left alone until its own lines change, so screen 1 still
  // updates partially, on its own
  const before = emu.displays.length;
  assert.equal(change(emu, 1), PARTIAL);
  assert.equal(emu.displays.length, before + 1);
  emu.board.panels[1].unresponsive = false;
  assert.equal(change(emu, 2), FULL);
  assert.equal(change(emu, 2), PARTIAL);
  assertNoPanelFaults(emu);
});

/**
 * Boots, gives screen 2 four partial updates, so its next is its fifth, then
 * changes screen 1 and waits until the board is downloading it, mid-round.
 */
function onScreen1() {
  const { emu } = bootPartial();
  assert.deepEqual(
    Array.from({ length: 4 }, () => change(emu, 2)),
    [PARTIAL, PARTIAL, PARTIAL, PARTIAL],
  );
  const before = emu.displays.length;
  const requests = emu.net.requests.length;
  const first = `h${++version}-1`;
  emu.server.setImageBody(1, first, hymn(version));
  emu.waitFor(
    "screen 1's download",
    () => emu.net.requests.slice(requests).some((r) => r.path.startsWith("/images/1")),
    60_000,
  );
  return { emu, before, first };
}

test("leaves a full update asked for mid-round to the next round, rather than mix it with partial ones", () => {
  // Screen 1 changes, and while the board is on it, so does screen 2, whose
  // next update is its fifth
  const { emu, before, first } = onScreen1();
  const second = `h${++version}-2`;
  emu.server.setImageBody(2, second, hymn(version));
  emu.waitFor("both drawn", () => emu.displays.length === before + 2, 60_000);
  waitForShown(emu, second);
  assert.deepEqual(
    emu.displays.slice(before).map((d) => [d.screen, d.updateControl]),
    [
      [1, PARTIAL],
      [2, FULL],
    ],
  );
  // In two rounds: the board said screen 1 was shown before it drew screen 2
  const shown = emu.server.sockets.at(-1)?.received.filter((m) => m.startsWith("shown ")) ?? [];
  assert.ok(shown.some((m) => m.split(" ").includes(first) && !m.split(" ").includes(second)));
  assertNoPanelFaults(emu);
});

test("updates a change that arrives mid-round in a round of its own, all fully if one panel needs it", () => {
  // Screen 1 changes, and while the board is on it, one change of screens 2
  // and 3: screen 2's next update is its fifth, so screen 3 flashes with it
  const { emu, before } = onScreen1();
  for (const screen of [2, 3]) {
    emu.server.images.set(screen, { etag: `h${++version}-${screen}`, body: hymn(version) });
  }
  emu.server.pushState();
  emu.waitFor("all three drawn", () => emu.displays.length === before + 3, 60_000);
  waitForShown(emu, `h${version}-3`);
  assert.deepEqual(
    emu.displays.slice(before).map((d) => [d.screen, d.updateControl]),
    [
      [1, PARTIAL],
      [2, FULL],
      [3, FULL],
    ],
  );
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

/** Boots with partial refresh on, and busy images held for all three panels. */
function bootHoldingBusyImages() {
  const { emu } = bootPartial();
  // Each panel's image is kept in turn, so all three are held by the end
  for (let round = 0; round < 3; round++) {
    for (const screen of [1, 2, 3]) change(emu, screen, busy);
  }
  return emu;
}

test("keeps enough heap for TLS with busy screens near the budget", () => {
  const emu = bootHoldingBusyImages();
  const kept = [
    ...emu.serial.matchAll(/kept for partial refresh \(\d+ bytes packed, (\d+) in all\)/g),
  ];
  const most = Math.max(...kept.map(([, all]) => Number(all)));
  assert.ok(most > 30 * 1024, `the images came near the budget (${most} bytes)`);
  // A busy update after all three are kept is still partial
  assert.equal(change(emu, 2, busy), PARTIAL);
  // And so is one nearly as big as an image may be, downloaded beside them
  // (it then doesn't fit the budget, which the host tests check)
  const huge = (n: number) => busy(n, 410, 1);
  assert.ok(packPixelRuns(huge(0)).length > 30 * 1024);
  assert.equal(change(emu, 3, huge), PARTIAL);
  assertHeapHeadroom(emu);
  assertNoPanelFaults(emu);
});

test("keeps enough heap for an OTA update with busy screens near the budget", () => {
  const emu = bootHoldingBusyImages();
  // The update's check and download run over TLS with all three images held
  const build = new OtaBuild(FIRMWARE);
  const next = build.nextVersion("ota2");
  const at = emu.serial.length;
  emu.server.setFirmware({ version: next, images: build.imagesFor(next) });
  emu.waitForSerial("OTA: downloaded and verified", 600_000, at);
  emu.waitForSerial("TLS: heap", 1_000, at);
  assertHeapHeadroom(emu);
  emu.waitForSerial(`Firmware version: ${next}`, 120_000, at);
});
