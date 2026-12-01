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

// Power cuts during an update, at each write that matters to the bootloader:
// the board always comes back on working firmware, and ends up on the update.
// Each test cuts the power part way through one flash operation (see
// Board.cutPowerDuring()). The download into the other slot is cut in
// ota.test.ts; the move from pico_fota_bootloader in migration.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FlashOp } from "../src/board.ts";
import { OtaBuild } from "../src/ota-image.ts";
import { boot, count, FIRMWARE } from "./helpers.ts";

const build = new OtaBuild(FIRMWARE);
const NEXT = build.nextVersion("ota2");
const THIRD = build.nextVersion("ota3");
/** SavedState's sector, the last of flash (the panels' ETags) */
const SAVED_STATE = 0x1ff000;
const SECTOR_SIZE = 0x1000;

/** The boot record's two sectors (boot::RECORD_OFFSETS) */
const RECORD_SECTORS = [0x8000, 0x9000];
const isRecordWrite = (op: FlashOp) => RECORD_SECTORS.includes(op.offset);

// From the download being verified to the update committing, the boot record
// is written four times, an erase and a program each: by the old firmware
// installing the update, by the bootloader starting its first trial boot,
// and by the new firmware noting its socket went live, then committing
const WRITES = [
  "the installer's erase",
  "the installer's program",
  "the first trial boot's erase",
  "the first trial boot's program",
  "the live socket's erase",
  "the live socket's program",
  "the commit's erase",
  "the commit's program",
];

for (const [i, write] of WRITES.entries()) {
  test(`a power cut during ${write} leaves the board working, and on the update`, () => {
    const emu = boot();
    emu.server.firmware = { version: NEXT, images: build.imagesFor(NEXT) };
    emu.waitForSerial("OTA: downloaded and verified", 180_000);
    const cut = emu.board.cutPowerDuring(i + 1, isRecordWrite);
    emu.waitFor(`the cut during ${write}`, cut, 120_000);
    const after = emu.serial.length;

    // Back on working firmware, old or new, which then gets to the update
    // and commits it
    emu.waitForSerial("OTA: firmware is healthy, committing", 300_000, after);
    const versions = [...emu.serial.slice(after).matchAll(/Firmware version: (\S+)/g)];
    assert.equal(versions.at(-1)?.[1], NEXT);
    assert.equal(count(emu, "rolled back"), 0);

    // Committed: it stays
    emu.powerCycle();
    const cycled = emu.serial.length;
    emu.waitForSerial(`Firmware version: ${NEXT}`, 10_000, cycled);
    emu.waitForSerial("OTA: running from slot B, A/B bootloader", 1_000, cycled);
    emu.waitForSerial("WS: live", 60_000, cycled);
    assert.ok(!emu.serial.slice(cycled).includes("running newly installed firmware"));
  });
}

/**
 * Boots, then installs NEXT as a broken build: its socket goes live but its
 * version checks are cut off, so it gives up its trial. Returns once NEXT has
 * started on trial (`at`), before it draws the panels or gives up.
 */
function installBrokenNext() {
  const emu = boot();
  emu.server.firmware = { version: NEXT, images: build.imagesFor(NEXT) };
  const at = emu.waitForSerial("OTA: running newly installed firmware", 240_000);
  emu.server.override = (req) =>
    req.path === "/firmware/latest" && req.query.version === NEXT ? { reset: true } : undefined;
  return { emu, at };
}

/** Whether the old firmware is running again, after NEXT gave up its trial. */
function oldFirmwareBack(emu: ReturnType<typeof boot>, at: number) {
  const gaveUp = emu.serial.indexOf("OTA: new firmware can't make requests", at);
  return gaveUp >= 0 && emu.serial.indexOf(`Firmware version: ${build.version}`, gaveUp) >= 0;
}

/** A flash operation on the boot record by the old firmware, after the rollback. */
function oldFirmwaresRecordWrite(emu: ReturnType<typeof boot>, at: number) {
  return (op: FlashOp) => isRecordWrite(op) && oldFirmwareBack(emu, at);
}

// The update's notes used to be kept in SavedState, written apart from the
// boot record, so a power cut between the two writes left them disagreeing

test("a power cut while a rollback is noted neither redraws the panels nor installs the build again", () => {
  const { emu, at } = installBrokenNext();
  // NEXT draws the panels on its trial, saving their ETags; from the
  // rollback on, nothing may write SavedState
  const savedStateWrites: FlashOp[] = [];
  const cut = emu.board.cutPowerDuring(1, (op) => {
    if (op.offset === SAVED_STATE && oldFirmwareBack(emu, at)) {
      savedStateWrites.push(op);
    }
    return oldFirmwaresRecordWrite(emu, at)(op);
  });
  emu.waitFor("the cut while the rollback is noted", cut, 20 * 60_000);
  const after = emu.serial.length;
  const displays = emu.displays.length;
  // The cut ends the watch on flash above: SavedState must also stay as it is
  // once the power's back
  const savedState = () =>
    Buffer.from(emu.board.flash.subarray(SAVED_STATE, SAVED_STATE + SECTOR_SIZE));
  const savedAtCut = savedState();

  emu.waitForSerial(
    `OTA: update to ${NEXT} failed and was rolled back, won't retry it`,
    60_000,
    after,
  );
  emu.waitForSerial(
    `OTA: server offers ${NEXT}, which was rolled back before, skipping`,
    120_000,
    after,
  );
  emu.run(30_000);
  assert.ok(!emu.serial.slice(after).includes("Flash saved state is invalid"));
  assert.equal(emu.displays.length, displays, "no panel is drawn again");
  assert.deepEqual(savedStateWrites, [], "no OTA step writes SavedState");
  assert.ok(savedState().equals(savedAtCut), "nor does anything once the power's back");
  assert.equal(emu.net.requests.filter((r) => r.path === "/firmware/image").length, 1);
});

test("power cuts while a rollback is noted and the next update installed don't reject that update", () => {
  const { emu, at } = installBrokenNext();
  const cut1 = emu.board.cutPowerDuring(1, oldFirmwaresRecordWrite(emu, at));
  emu.waitFor("the cut while the rollback is noted", cut1, 20 * 60_000);
  const after1 = emu.serial.length;
  emu.waitForSerial(`OTA: server offers ${NEXT}, which was rolled back before`, 120_000, after1);

  // A good build is uploaded; the power goes while its install is recorded
  emu.server.override = null;
  emu.server.setFirmware({ version: THIRD, images: build.imagesFor(THIRD) });
  emu.waitForSerial(`OTA: downloaded and verified`, 240_000, after1);
  const cut2 = emu.board.cutPowerDuring(1, isRecordWrite);
  emu.waitFor("the cut while the install is recorded", cut2, 60_000);
  const after2 = emu.serial.length;

  // It downloads THIRD again and installs it, rather than rejecting it
  emu.waitForSerial(`Firmware version: ${THIRD}`, 300_000, after2);
  emu.waitForSerial("OTA: firmware is healthy, committing", 120_000, after2);
  assert.ok(!emu.serial.slice(after2).includes(`update to ${THIRD} failed`));
});
