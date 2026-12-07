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
import path from "node:path";
import { test as nodeTest } from "node:test";
import { Emulator, type EmulatorOptions, testImage } from "../src/emulator.ts";

/**
 * The share of the tests this run takes, from $EMULATOR_SHARD ("2/4": the
 * second of four), as CI splits them across jobs; all of them without it.
 */
function shardFrom(spec: string | undefined) {
  if (!spec) {
    return { index: 0, count: 1 };
  }
  const match = /^(\d+)\/(\d+)$/.exec(spec);
  const [index, shards] = match ? [Number(match[1]), Number(match[2])] : [0, 0];
  if (index < 1 || index > shards) {
    throw new Error(`EMULATOR_SHARD must be like 2/4, not ${spec}`);
  }
  return { index: index - 1, count: shards };
}

const SHARD = shardFrom(process.env.EMULATOR_SHARD);
/**
 * Where this file's tests start in the round: each file's go round the
 * shards in turn, from a place of its own, so each shard gets about as
 * much of every file (and the slow ones) as the others.
 */
let next = 0;
for (const c of Buffer.from(path.basename(process.argv[1] ?? ""))) {
  next = (next * 31 + c) % 65521;
}

/**
 * node:test's test(), for this run's shard of the tests (see SHARD): tests
 * of other shards aren't registered at all.
 */
export function test(name: string, fn: () => void | Promise<void>) {
  if (next++ % SHARD.count === SHARD.index) {
    void nodeTest(name, fn);
  }
}

/** The firmware under test: $FIRMWARE_UF2, or device/build/ehymnboard.uf2. */
export const FIRMWARE =
  process.env.FIRMWARE_UF2 ?? path.join(import.meta.dirname, "..", "..", "build", "ehymnboard.uf2");

/** Boots a fresh emulator. Set EMULATOR_VERBOSE=1 to see serial output and events. */
export function boot(opts: Partial<EmulatorOptions> = {}) {
  const verbose = !!process.env.EMULATOR_VERBOSE;
  return new Emulator({ firmware: FIRMWARE, quiet: !verbose, echo: verbose, ...opts });
}

/**
 * Boots far enough that the socket is live and the first images are on the
 * panels; returns the serial index after that.
 */
export function waitForFirstImages(emu: Emulator, ms = 40_000) {
  return emu.waitForSerial("State saved to flash", ms, emu.waitForSerial("WS: live", ms));
}

/** Counts how many times text occurs in the serial output. */
export function count(emu: Emulator, text: string) {
  return emu.serial.split(text).length - 1;
}

/** Checks that screens 1-3 each showed, in order, the first image the server has for it. */
export function assertFirstImagesShown(emu: Emulator) {
  assert.deepEqual(
    emu.displays.map((d) => d.screen),
    [1, 2, 3],
  );
  for (const d of emu.displays) {
    assert.deepEqual(
      d.frame,
      testImage(d.screen, 1),
      `screen ${d.screen} shows the image the server sent`,
    );
  }
  assertNoPanelFaults(emu);
}

/** Checks that the firmware broke none of the panel controller's rules. */
export function assertNoPanelFaults(emu: Emulator) {
  for (const panel of emu.board.panels) {
    assert.deepEqual(panel.faults, [], `screen ${panel.id} faults`);
  }
}

/** Free heap the board must keep at its busiest, for what TLS hasn't needed yet. */
const HEAP_HEADROOM = 24 * 1024;

/** Checks the heap never came within HEAP_HEADROOM of running out. */
export function assertHeapHeadroom(emu: Emulator) {
  const reports = [...emu.serial.matchAll(/TLS: heap \d+ in use, peak (\d+) of (\d+)/g)];
  assert.ok(reports.length > 0, "the board reported its heap");
  for (const [, peak, size] of reports) {
    const free = Number(size) - Number(peak);
    assert.ok(free >= HEAP_HEADROOM, `only ${free} bytes free at the peak`);
  }
  assert.equal(count(emu, "TLS: out of memory"), 0);
  // pico_malloc panics when the heap runs out, before mbedTLS hears of it
  assert.equal(count(emu, "*** PANIC ***"), 0);
}
