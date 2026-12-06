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

// Firmware updates the board refuses or gives up on: it stays on the firmware
// it runs and keeps working. (Apart from ota.test.ts so the test runner can
// run the two files side by side.)
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import type { Emulator } from "../src/emulator.ts";
import { OtaBuild, signImage } from "../src/ota-image.ts";
import type { HttpResponse } from "../src/virtual-net.ts";
import { boot, count, FIRMWARE, waitForFirstImages } from "./helpers.ts";

const build = new OtaBuild(FIRMWARE);
const NEXT = build.nextVersion("ota2");
/** Where slot B starts in flash (boot::SLOT_OFFSETS), and a flash sector's size */
const SLOT_B = 0x104000;
const SECTOR_BYTES = 4096;

/**
 * Boots with the server offering NEXT, answering the download with `image`;
 * returns once the firmware has given up on it with `failure`.
 */
function offer(image: Uint8Array | HttpResponse, failure: string) {
  const emu = boot();
  if (image instanceof Uint8Array) {
    emu.server.firmware = { version: NEXT, images: [image, image] };
  } else {
    emu.server.firmware = { version: NEXT, images: [new Uint8Array(), new Uint8Array()] };
    emu.server.override = (req) => (req.path === "/firmware/image" ? image : undefined);
  }
  const at = emu.waitForSerial(`OTA: updating from ${build.version} to ${NEXT}`, 60_000);
  emu.waitForSerial(failure, 120_000, at);
  return emu;
}

/** Checks the board stayed on its firmware and kept working. */
function assertStillRunning(emu: Emulator) {
  waitForFirstImages(emu, 120_000);
  emu.run(60_000);
  assert.equal(emu.server.openSockets.length, 1, "live on its socket");
  assert.equal(emu.reboots, 0);
  assert.equal(count(emu, "OTA: running from slot A"), 1, "only the first boot");
  assert.equal(count(emu, "Firmware version:"), 1);
}

const refusing = (why: string) => `OTA: refusing the image: ${why}`;

const downloads = (emu: Emulator) =>
  emu.net.requests.filter((r) => r.path === "/firmware/image").length;

test("rejects an image changed after it was signed", () => {
  for (const at of [0x100, 0x40000]) {
    const image = build.imageFor(NEXT, 1);
    image[at] ^= 0x01;
    assertStillRunning(offer(image, refusing("its signature isn't the release key's")));
  }
});

test("rejects an image signed with another key, and erases the start of its slot", () => {
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const image = signImage(
    build.binaryFor(NEXT, 1),
    { slot: 1, release: build.release, version: NEXT },
    privateKey,
  );
  const emu = offer(image, refusing("its signature isn't the release key's"));
  assertStillRunning(emu);
  // Its vector table, so the bootloader, which checks only a CRC, can never
  // start it
  const start = emu.board.flash.subarray(SLOT_B, SLOT_B + SECTOR_BYTES);
  assert.ok(
    start.every((byte) => byte === 0xff),
    "slot B's first sector erased",
  );
});

test("rejects an image with no signature trailer", () => {
  // Whole pages, then 256 bytes that aren't a signed image's trailer (as
  // the AES-encrypted images of boards from before signing ended)
  const binary = build.binaryFor(NEXT, 1);
  const padded = new Uint8Array(Math.ceil(binary.length / 256) * 256).fill(0xff);
  padded.set(binary);
  const image = new Uint8Array(Buffer.concat([padded, crypto.randomBytes(256)]));
  assertStillRunning(offer(image, refusing("it isn't signed")));
});

test("doesn't download a refused image again for six hours, unless another version is offered", () => {
  const emu = offer(build.imageFor(NEXT, 0), refusing("it's for the other slot"));
  waitForFirstImages(emu, 120_000);
  // Past the next hourly check, and with the version pushed on the socket
  emu.server.setFirmware({
    version: NEXT,
    images: [build.imageFor(NEXT, 0), build.imageFor(NEXT, 0)],
  });
  emu.run(61 * 60_000);
  assert.equal(downloads(emu), 1, "the refused image only once");
  assert.ok(count(emu, `OTA: server offers ${NEXT}, whose image was refused, skipping`) >= 1);
  // Six hours on, in case an admin uploaded a fixed image under that version
  emu.run(6 * 60 * 60_000);
  assert.equal(downloads(emu), 2, "the refused image again after six hours");

  const later = build.nextVersion("ota3");
  emu.server.setFirmware({ version: later, images: build.imagesFor(later) });
  emu.waitForSerial(`OTA: updating from ${build.version} to ${later}`, 60_000);
});

test("rejects an image signed for the other slot", () => {
  assertStillRunning(offer(build.imageFor(NEXT, 0), refusing("it's for the other slot")));
});

test("rejects an image signed for its slot but built for the other", () => {
  // Slot A's code, which the board in slot A can't run from slot B
  const image = build.imageFor(NEXT, 0, { slot: 1 });
  assertStillRunning(offer(image, refusing("it isn't built for slot B")));
});

test("rejects an image of another version than the server offered", () => {
  const other = build.nextVersion("ota3");
  const image = build.imageFor(NEXT, 1, { version: other });
  assertStillRunning(offer(image, refusing(`it's version ${other}, not ${NEXT}`)));
});

test("rejects an older release than its own", () => {
  const image = build.imageFor(NEXT, 1, { release: build.release - 1 });
  assertStillRunning(offer(image, refusing("it's an older release than this firmware")));
});

test("rejects an image that isn't whole flash pages", () => {
  const image = build.imageFor(NEXT).subarray(0, 1000);

  assertStillRunning(offer(image, "OTA: invalid firmware image size 1000"));
});

test("rejects an image too big for a slot", () => {
  const image = new Uint8Array(1001 * 1024);

  assertStillRunning(offer(image, `OTA: invalid firmware image size ${image.length}`));
});

test("gives up on a download cut off part way", () => {
  const image = build.imageFor(NEXT, 1);
  const cut: HttpResponse = { status: 200, body: image, truncateAt: 100_000 };

  assertStillRunning(offer(cut, "OTA: download failed"));
});

test("gives up on a download that stalls", () => {
  // lwIP's HTTP client times out first (HTTPC_RESULT_ERR_TIMEOUT)
  assertStillRunning(offer({ stall: true }, "OTA: download failed (result=5, status=0)"));
});

test("leaves a version replaced between the check and the download", () => {
  assertStillRunning(offer({ status: 409 }, "OTA: download failed (result=0, status=409)"));
});
