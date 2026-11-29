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

import assert from "node:assert/strict";
import { test } from "node:test";
import { RAM_BYTES, REFRESH_MS } from "../src/epaper.ts";
import { assertNoPanelFaults, boot, count, waitForFirstImages } from "./helpers.ts";

// What Waveshare's own driver sends for one full update: init() then
// display() in RaspberryPi_JetsonNano/python/lib/waveshare_epd/epd13in3k.py
// (github.com/waveshareteam/e-Paper). The manual's reference program
// (section 10.2) is the same apart from its own LUT load and update mode.
const WAVESHARE_FULL_UPDATE = [
  "hardware reset",
  "0x12", // software reset
  "0x0c ae c7 c3 c0 80", // booster soft start
  "0x01 a7 02 00", // driver output control: 680 gate lines
  "0x11 03", // data entry mode: X then Y, both increasing
  "0x44 00 00 bf 03", // RAM X window 0-959 (pixels)
  "0x45 00 00 a7 02", // RAM Y window 0-679
  "0x3c 05", // border waveform
  "0x18 80", // internal temperature sensor
  "0x4e 00 00", // RAM X counter
  "0x4f 00 00", // RAM Y counter
  "0x24 <81600 bytes>", // the image, 960 / 8 * 680
  "0x22 f7", // display update control 2: full update
  "0x20", // master activation
];

test("each screen gets exactly the full update sequence Waveshare documents", () => {
  const emu = boot();
  emu.waitForSerial("State saved to flash", 60_000);
  assertNoPanelFaults(emu);
  for (const panel of emu.board.panels) {
    // Powered only for its own update, then switched off again.
    assert.deepEqual(
      panel.transcript,
      ["power on", ...WAVESHARE_FULL_UPDATE, "power off"],
      `screen ${panel.id}`,
    );
    assert.equal(panel.powered, false);
  }
  // Every image is downloaded and loaded before any panel starts updating,
  // and then the three update together: each was still refreshing when the
  // last one finished.
  const lastDownload = emu.serial.lastIndexOf("New image for screen");
  const firstUpdate = emu.serial.indexOf("Turning on display");
  assert.ok(lastDownload < firstUpdate, "all three downloaded before any update starts");
  const finished = emu.displays.map((d) => d.atMs);
  const spread = Math.max(...finished) - Math.min(...finished);
  assert.ok(spread < REFRESH_MS / 10, `screens refresh together, finishing ${spread} ms apart`);
  assert.deepEqual(
    emu.displays.map((d) => d.updateControl),
    [0xf7, 0xf7, 0xf7],
  );
});

test("a panel stuck busy makes the firmware give up after 30 s and reboot", () => {
  const emu = boot();
  emu.board.panels[1].stuckBusy = true;
  const at = emu.waitForSerial("Timeout waiting for busy pin to go low", 90_000);
  // Screen 2 hangs as it's reset to load its image, and the panels update
  // only once all three are loaded, so none has drawn: screen 1 is loaded
  // but waits for the others
  assert.deepEqual(emu.displays, [], "nothing drawn before screen 2 hung");
  // The serial output can arrive before the firmware gets to the power pin.
  // Screen 1, loaded, is switched off too, not left on through the reboot
  emu.waitFor(
    "every panel to be switched off",
    () => emu.board.panels.every((p) => !p.powered),
    1_000,
  );
  emu.waitFor("a watchdog reset", () => emu.reboots >= 1, 60_000);
  emu.waitForSerial("Rebooted due to watchdog timeout!", 15_000, at);
});

test("a panel stuck busy in an update makes the firmware give up after 30 s, the others drawn", () => {
  const emu = boot();
  const at = waitForFirstImages(emu);
  const before = emu.displays.length;
  emu.board.panels[1].stuckInUpdate = true;
  const images = [1, 2, 3].map((screen) => {
    const image = new Uint8Array(RAM_BYTES).fill(0x10 * screen);
    emu.server.setImageBody(screen, `stuck-${screen}`, image);
    return image;
  });
  emu.waitForSerial("Timeout waiting for busy pin to go low", 90_000, at);
  const drawn = emu.displays.slice(before);
  assert.deepEqual(
    drawn.map((d) => d.screen),
    [1, 3],
    "screens 1 and 3 drew beside screen 2",
  );
  assert.deepEqual(drawn[0]?.frame, images[0]);
  assert.deepEqual(drawn[1]?.frame, images[2]);
  emu.waitFor(
    "every panel to be switched off",
    () => emu.board.panels.every((p) => !p.powered),
    1_000,
  );
  emu.board.panels[1].stuckInUpdate = false;
  emu.waitFor("a watchdog reset", () => emu.reboots >= 1, 60_000);
  // What screens 1 and 3 drew was saved before the reboot, so only screen 2
  // is drawn again after it
  emu.waitFor("screen 2 drawn", () => emu.displays.length === before + 3, 120_000);
  assert.deepEqual(
    emu.displays.slice(before).map((d) => d.screen),
    [1, 3, 2],
  );
  assert.deepEqual(emu.displays.at(-1)?.frame, images[1]);
  emu.run(60_000);
  assert.equal(emu.displays.length, before + 3, "nothing else drawn");
  assertNoPanelFaults(emu);
});

/** The last `shown` message the board sent. */
function lastShown(emu: ReturnType<typeof boot>) {
  return emu.server.sockets
    .at(-1)
    ?.received.filter((m) => m.startsWith("shown "))
    .at(-1);
}

test("BUSY rising a moment after an update starts isn't taken for the end of it", () => {
  // Ten times the usual: later than the 1 ms GxEPD2 allows, and BUSY read
  // straight after a command is low for a good while
  const emu = boot();
  for (const panel of emu.board.panels) {
    panel.busyRiseMs = 5;
  }
  waitForFirstImages(emu);
  assert.deepEqual(
    emu.displays.map((d) => d.screen),
    [1, 2, 3],
  );
  assert.equal(count(emu, "didn't draw its image"), 0);
  assertNoPanelFaults(emu);
});

test("a panel that misses an update is drawn again at once, with a full update", () => {
  const emu = boot();
  const at = waitForFirstImages(emu);
  const before = emu.displays.length;
  emu.board.panels[1].missUpdates = 1;
  const image = new Uint8Array(RAM_BYTES).fill(0x0f);
  emu.server.setImageBody(2, "missed-once", image);
  emu.waitFor("screen 2 drawn", () => emu.displays.length > before, 60_000);
  const display = emu.displays.at(-1);
  assert.equal(display?.screen, 2);
  assert.deepEqual(display.frame, image);
  assert.equal(display.updateControl, 0xf7);
  emu.waitForSerial("BUSY never went high: the panel didn't start the update", 1_000, at);
  emu.waitFor("the shown message", () => lastShown(emu)?.includes("missed-once") ?? false, 10_000);
  assertNoPanelFaults(emu);
});

test("a panel that doesn't respond is reported as never drawn, and tried again only with the next state", () => {
  const emu = boot();
  waitForFirstImages(emu);
  const panel = emu.board.panels[1];
  panel.unresponsive = true;
  const before = emu.displays.length;
  const image = new Uint8Array(RAM_BYTES).fill(0x33);
  const changed = emu.serial.length;
  emu.server.setImageBody(2, "unplugged", image);
  emu.waitForSerial("Screen 2 didn't draw its image again", 60_000, changed);
  emu.waitFor("the shown message", () => lastShown(emu)?.split(" ")[2] === "-", 10_000);
  // Not tried again on a timer (a panel whose BUSY can't be read would flash
  // each time), nor a reason to reboot
  panel.unresponsive = false;
  emu.run(60_000);
  assert.equal(count(emu, "Screen 2 didn't draw its image again"), 1);
  assert.equal(emu.displays.length, before);
  assert.equal(emu.reboots, 0);

  // The next state message (here, screen 1 changing) tries it again, fully
  const screen1 = new Uint8Array(RAM_BYTES).fill(0x55);
  emu.server.setImageBody(1, "next-change", screen1);
  emu.waitFor("both screens drawn", () => emu.displays.length === before + 2, 60_000);
  const [first, second] = emu.displays.slice(before);
  assert.deepEqual([first?.screen, second?.screen], [1, 2]);
  assert.deepEqual(second?.frame, image);
  assert.equal(second?.updateControl, 0xf7);
  emu.waitFor(
    "the shown message",
    () => lastShown(emu)?.startsWith("shown next-change unplugged ") ?? false,
    10_000,
  );
  assertNoPanelFaults(emu);
});
