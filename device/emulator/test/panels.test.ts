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
import { testImage } from "../src/emulator.ts";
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

/** The last `shown` message the board sent. */
function lastShown(emu: ReturnType<typeof boot>) {
  return emu.server.sockets
    .at(-1)
    ?.received.filter((m) => m.startsWith("shown "))
    .at(-1);
}

test("a panel stuck busy counts as one that didn't draw, without a reboot, and the other screens still update", () => {
  const emu = boot();
  const at = waitForFirstImages(emu);
  const before = emu.displays.length;
  emu.board.panels[1].stuckBusy = true;
  // All three change: the board used to reboot on screen 2 every round,
  // redrawing screen 1 each time and never reaching screen 3
  for (const screen of [1, 2, 3]) {
    emu.server.images.set(screen, { etag: `stuck-${screen}`, body: testImage(screen, 2) });
  }
  emu.server.pushState();
  emu.waitForSerial("Screen 2 didn't draw its image again", 60_000, at);
  emu.waitFor("the shown message", () => lastShown(emu) === "shown stuck-1 - stuck-3", 30_000);
  emu.run(120_000);
  assert.deepEqual(
    emu.displays.slice(before).map((d) => d.screen),
    [1, 3],
  );
  assert.equal(count(emu, "BUSY stayed high for 1000 ms: the panel is stuck"), 2);
  assert.equal(emu.reboots, 0);

  // The same state again (a firmware upload broadcasts it) doesn't try it
  // again, and has nothing to save
  const again = emu.serial.length;
  emu.server.pushState();
  emu.run(30_000);
  assert.equal(count(emu, "BUSY stayed high for 1000 ms: the panel is stuck"), 2);
  assert.ok(!emu.serial.slice(again).includes("State saved to flash"), "no flash write");
  assert.equal(emu.displays.length, before + 2);
  assertNoPanelFaults(emu);
});

test("a panel whose BUSY sticks high during an update is given up on after 30 s and drawn again", () => {
  const emu = boot();
  const at = waitForFirstImages(emu);
  const before = emu.displays.length;
  // BUSY sticks high once the next full update starts, until the power goes
  const panel = emu.board.panels[1];
  const activate = panel.activate.bind(panel);
  const setPower = panel.setPower.bind(panel);
  let stick = true;
  panel.activate = () => {
    if (stick && panel.regs.updateControl === 0xf7) {
      stick = false;
      panel.stuckBusy = true;
    }
    activate();
  };
  panel.setPower = (on) => {
    setPower(on);
    if (!on) {
      panel.stuckBusy = false;
    }
  };
  const image = new Uint8Array(RAM_BYTES).fill(0x3c);
  emu.server.setImageBody(2, "stuck-mid-update", image);
  emu.waitFor("screen 2 drawn", () => emu.displays.length > before, 90_000);
  const display = emu.displays.at(-1);
  assert.equal(display?.screen, 2);
  assert.deepEqual(display.frame, image);
  emu.waitForSerial("BUSY stayed high for 30000 ms: the panel is stuck", 1_000, at);
  emu.waitForSerial("Screen 2 didn't draw its image, trying again with a full update", 1_000, at);
  emu.waitFor(
    "the shown message",
    () => lastShown(emu)?.includes("stuck-mid-update") ?? false,
    10_000,
  );
  assert.equal(emu.reboots, 0);
  assertNoPanelFaults(emu);
});

test("a panel stuck busy in its update counts as one that didn't draw, beside the others drawing", () => {
  const emu = boot();
  const at = waitForFirstImages(emu);
  const before = emu.displays.length;
  emu.board.panels[1].stuckInUpdate = true;
  const images = [1, 2, 3].map((screen) => {
    const image = new Uint8Array(RAM_BYTES).fill(0x10 * screen);
    emu.server.setImageBody(screen, `stuck-${screen}`, image);
    return image;
  });
  // Tried twice (the second time in a round of its own), 30 s each
  emu.waitForSerial("Screen 2 didn't draw its image again", 150_000, at);
  emu.waitFor("the shown message", () => lastShown(emu) === "shown stuck-1 - stuck-3", 30_000);
  const drawn = emu.displays.slice(before);
  assert.deepEqual(
    drawn.map((d) => d.screen),
    [1, 3],
    "screens 1 and 3 drew beside screen 2",
  );
  assert.deepEqual(drawn[0]?.frame, images[0]);
  assert.deepEqual(drawn[1]?.frame, images[2]);
  assert.equal(count(emu, "BUSY stayed high for 30000 ms: the panel is stuck"), 2);
  assert.ok(
    emu.board.panels.every((p) => !p.powered),
    "every panel switched off",
  );
  emu.run(60_000);
  assert.equal(emu.displays.length, before + 2, "nothing else drawn");
  assert.equal(emu.reboots, 0);
  assertNoPanelFaults(emu);
});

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

test("a panel that doesn't respond is reported as never drawn, and tried again only when its own lines change", () => {
  const emu = boot();
  waitForFirstImages(emu);
  const panel = emu.board.panels[1];
  panel.unresponsive = true;
  const before = emu.displays.length;
  const changed = emu.serial.length;
  emu.server.setImageBody(2, "unplugged", new Uint8Array(RAM_BYTES).fill(0x33));
  emu.waitForSerial("Screen 2 didn't draw its image again", 60_000, changed);
  emu.waitFor("the shown message", () => lastShown(emu)?.split(" ")[2] === "-", 10_000);
  // Not tried again on a timer (a panel whose BUSY can't be read would flash
  // each time), nor a reason to reboot
  panel.unresponsive = false;
  emu.run(60_000);
  assert.equal(count(emu, "Screen 2 didn't draw its image again"), 1);
  assert.equal(emu.displays.length, before);
  assert.equal(emu.reboots, 0);

  // Nor when another screen's lines change, the socket reconnects, or the
  // board reboots: the panels sit still (CLAUDE.md)
  const screen1 = new Uint8Array(RAM_BYTES).fill(0x55);
  emu.server.setImageBody(1, "next-change", screen1);
  emu.waitFor("screen 1 drawn", () => emu.displays.length === before + 1, 60_000);
  emu.waitFor(
    "the shown message",
    () => lastShown(emu)?.startsWith("shown next-change - ") ?? false,
    10_000,
  );
  const [socket] = emu.server.openSockets;
  socket?.close(1012, "restarting");
  emu.waitFor(
    "a new socket",
    () => emu.server.openSockets.length === 1 && emu.server.openSockets[0] !== socket,
    60_000,
  );
  emu.run(30_000);
  const booted = emu.serial.length;
  emu.powerCycle();
  emu.waitForSerial("WS: live", 60_000, booted);
  emu.run(30_000);
  assert.deepEqual(
    emu.displays.slice(before).map((d) => d.screen),
    [1],
  );
  assert.equal(lastShown(emu)?.split(" ")[2], "-");

  // Its own lines changing tries it again, fully
  const image = new Uint8Array(RAM_BYTES).fill(0x66);
  emu.server.setImageBody(2, "replugged", image);
  emu.waitFor("screen 2 drawn", () => emu.displays.length === before + 2, 60_000);
  const last = emu.displays.at(-1);
  assert.equal(last?.screen, 2);
  assert.deepEqual(last.frame, image);
  assert.equal(last.updateControl, 0xf7);
  emu.waitFor(
    "the shown message",
    () => lastShown(emu)?.startsWith("shown next-change replugged ") ?? false,
    10_000,
  );
  assertNoPanelFaults(emu);
});

test("a panel given up on isn't tried again when the image it got was newer than the state message", () => {
  const emu = boot();
  waitForFirstImages(emu);
  emu.board.panels[1].unresponsive = true;
  const before = emu.displays.length;
  // The lines change again while the board downloads screen 2: it gets the
  // newer image, and the state message that names it comes later
  emu.server.override = (req) => {
    if (req.path === "/images/2") {
      emu.server.override = null;
      emu.server.images.set(2, { etag: "newer", body: new Uint8Array(RAM_BYTES).fill(0x44) });
    }
    return undefined;
  };
  const changed = emu.serial.length;
  emu.server.setImageBody(2, "older", new Uint8Array(RAM_BYTES).fill(0x33));
  emu.waitForSerial("Screen 2 didn't draw its image again", 60_000, changed);
  emu.run(30_000);
  emu.server.pushState();
  emu.run(30_000);
  assert.equal(count(emu, "Screen 2 didn't draw its image again"), 1);
  assert.equal(emu.displays.length, before);
  assert.equal(lastShown(emu)?.split(" ")[2], "-");
  assertNoPanelFaults(emu);
});

test("a panel given up on whose redraw keeps failing to download is given up on, without a reboot", () => {
  const emu = boot();
  waitForFirstImages(emu);
  emu.board.panels[1].unresponsive = true;
  const changed = emu.serial.length;
  emu.server.setImageBody(2, "unplugged", new Uint8Array(RAM_BYTES).fill(0x33));
  emu.waitForSerial("Screen 2 didn't draw its image again", 60_000, changed);
  // It wants no new image, so its redraw failing is no reason to reboot
  emu.server.override = (req) => (req.path === "/images/2" ? { status: 500 } : undefined);
  const [socket] = emu.server.openSockets;
  assert.ok(socket);
  const asked = emu.serial.length;
  socket.sendText("redraw");
  emu.waitForSerial(
    "Redraw kept failing for >3 minutes, giving up until the server asks again",
    240_000,
    asked,
  );
  emu.run(120_000);
  assert.equal(emu.reboots, 0);
  assert.ok(!emu.serial.includes("Image downloads failing", asked));
  assertNoPanelFaults(emu);
});

test("a panel that fails to draw an image without a usable ETag hasn't given up on the one it showed", () => {
  const emu = boot();
  waitForFirstImages(emu);
  const panel = emu.board.panels[1];
  panel.unresponsive = true;
  const before = emu.displays.length;
  const shown = emu.server.images.get(2);
  assert.ok(shown);
  emu.server.override = (req) =>
    req.path === "/images/2"
      ? { status: 200, body: new Uint8Array(RAM_BYTES).fill(0x33) }
      : undefined;
  const changed = emu.serial.length;
  emu.server.setImageBody(2, "no-etag", new Uint8Array(RAM_BYTES).fill(0x33));
  emu.waitForSerial("Screen 2 didn't draw its image again", 60_000, changed);
  emu.server.override = null;
  panel.unresponsive = false;

  // The lines go back to what it showed: it's drawn
  emu.server.images.set(2, shown);
  emu.server.pushState();
  emu.waitFor("screen 2 drawn", () => emu.displays.length === before + 1, 60_000);
  const last = emu.displays.at(-1);
  assert.equal(last?.screen, 2);
  assert.deepEqual(last.frame, shown.body);
  assertNoPanelFaults(emu);
});
