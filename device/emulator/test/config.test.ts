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

// The board's own settings (device/src/device_config.h), set over USB serial
// as the admin's "Set up a board" page does: its WiFi networks and its server
// live in flash, not the build, survive reboots, and setting them never
// touches the panels.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FlashOp } from "../src/board.ts";
import type { Emulator } from "../src/emulator.ts";
import { boot, count, waitForFirstImages } from "./helpers.ts";

/** The config's sector (config_store.cpp) and SavedState's, after it */
const CONFIG = 0x1fe000;
const SAVED_STATE = 0x1ff000;
const SECTOR_SIZE = 0x1000;
const isConfigWrite = (op: FlashOp) => op.offset === CONFIG;

/** A network the build doesn't know (secrets.example.h has SSID_1 and SSID_2) */
const CHURCH = { ssid: "St. Paul's WiFi", password: 'a "quoted" passphrase' };

/** Types a command; returns the board's #ok/#err reply to it. */
function command(emu: Emulator, line: string, ms = 5_000) {
  const from = emu.serial.length;
  emu.typeSerial(`${line}\n`);
  const end = emu.waitForSerial(/#(ok|err)[^\n]*\n/, ms, from);
  return emu.serial.slice(from, end).match(/#(?:ok|err)[^\r\n]*/)?.[0];
}

interface Shown {
  id: string;
  firmware: string;
  server: string;
  networks: string[];
  secret: boolean;
}

function show(emu: Emulator): Shown {
  const reply = command(emu, "show") ?? "";
  assert.match(reply, /^#ok \{/);
  const shown: unknown = JSON.parse(reply.slice("#ok ".length));
  assert.ok(shown && typeof shown === "object");
  assert.deepEqual(Object.keys(shown), ["id", "firmware", "server", "networks", "secret"]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- its keys are checked
  return shown as Shown;
}

/** Every flash erase and program from now on (with no power cut armed). */
function flashOps(emu: Emulator) {
  const ops: FlashOp[] = [];
  emu.board.cutPowerDuring(Infinity, (op) => {
    ops.push(op);
    return false;
  });
  return ops;
}

function savedState(emu: Emulator) {
  return emu.board.flash.slice(SAVED_STATE, SAVED_STATE + SECTOR_SIZE);
}

/** Reboots with the console's command; returns the serial index from the new boot. */
function reboot(emu: Emulator) {
  assert.equal(command(emu, "reboot"), "#ok");
  return emu.waitForSerial("eHymnboard starting", 10_000, emu.serial.length);
}

test("joins a network set over USB, with no reboot, and keeps it across reboots", () => {
  const emu = boot({ aps: [{ ...CHURCH, rssi: -50 }] });
  emu.waitForSerial("Config: none in flash", 10_000);
  emu.waitForSerial("No known SSIDs found", 15_000);
  assert.deepEqual(show(emu), {
    id: "0000000000000000",
    firmware: show(emu).firmware,
    server: "hymnboard.sonrise.io",
    networks: [],
    secret: false,
  });

  // Typed while the board waits to rescan, it's joined on the rescan
  const at = emu.serial.length;
  assert.equal(
    command(emu, String.raw`wifi add "St. Paul's WiFi" "a \"quoted\" passphrase"`),
    "#ok",
  );
  emu.waitForSerial(`Connected to ${CHURCH.ssid}`, 60_000, at);
  waitForFirstImages(emu);
  assert.equal(emu.displays.length, 3);
  assert.deepEqual(show(emu).networks, [CHURCH.ssid]);

  // A reboot keeps the network, and the panels keep what they show
  const before = savedState(emu);
  const rebooted = reboot(emu);
  emu.waitForSerial("Config: 1 network(s), server default, no secret", 10_000, rebooted);
  emu.waitForSerial(`Connected to ${CHURCH.ssid}`, 30_000, rebooted);
  emu.waitForSerial("WS: live", 60_000, rebooted);
  emu.run(30_000);
  assert.equal(emu.displays.length, 3, "no panel redrew");
  assert.deepEqual(savedState(emu), before);

  // The passphrase never comes back out: not in the log, not from show
  assert.ok(!emu.serial.includes("quoted"), "the passphrase isn't logged");
});

test("prefers the config's networks to the build's, and adds, changes and removes them", () => {
  const emu = boot({
    aps: [
      { ssid: "SSID_1", password: "PASSPHRASE_1", rssi: -30 },
      { ...CHURCH, rssi: -70 },
    ],
  });
  waitForFirstImages(emu);
  assert.equal(count(emu, "Connected to SSID_1"), 1, "with no config, the build's networks");

  // A wrong passphrase first, then `wifi add` again changes it
  assert.equal(command(emu, `wifi add "${CHURCH.ssid}" wrong-passphrase`), "#ok");
  let at = reboot(emu);
  emu.waitForSerial(`Bad auth for ${CHURCH.ssid}`, 60_000, at);
  assert.ok(
    !emu.serial.slice(at).includes("Trying to connect to SSID SSID_1"),
    "only the config's networks",
  );
  assert.equal(
    command(emu, String.raw`wifi add "St. Paul's WiFi" "a \"quoted\" passphrase"`, 60_000),
    "#ok",
  );
  at = emu.serial.length;
  emu.waitForSerial(`Connected to ${CHURCH.ssid}`, 120_000, at);
  emu.waitForSerial("WS: live", 60_000, at);

  // Up to four networks, and never none
  assert.equal(command(emu, "wifi add Hall password2"), "#ok");
  assert.equal(command(emu, "wifi add Office password3"), "#ok");
  assert.equal(command(emu, "wifi add Annex password4"), "#ok");
  assert.equal(
    command(emu, "wifi add Garage password5"),
    "#err already 4 networks: remove one first",
  );
  assert.deepEqual(show(emu).networks, [CHURCH.ssid, "Hall", "Office", "Annex"]);
  for (const ssid of ["Hall", "Office", "Annex"]) {
    assert.equal(command(emu, `wifi remove ${ssid}`), "#ok");
  }
  assert.equal(
    command(emu, `wifi remove "${CHURCH.ssid}"`),
    "#err it's the only network: add another first",
  );
  assert.deepEqual(show(emu).networks, [CHURCH.ssid]);
  assert.equal(emu.displays.length, 3, "no panel redrew");
});

test("talks to the server set over USB after a reboot, and back to the build's", () => {
  const emu = boot();
  waitForFirstImages(emu);
  const before = savedState(emu);

  assert.equal(command(emu, "server preview.example.test"), "#ok");
  assert.equal(show(emu).server, "preview.example.test");
  let at = reboot(emu);
  emu.waitForSerial("Config: 0 network(s), server preview.example.test", 10_000, at);
  emu.waitForSerial("WS: DNS lookup of preview.example.test failed", 60_000, at);
  assert.equal(count(emu, "DNS lookup of hymnboard.sonrise.io"), 0);

  assert.equal(command(emu, "server"), "#ok");
  at = reboot(emu);
  emu.waitForSerial("WS: live", 60_000, at);
  emu.run(30_000);
  assert.equal(emu.displays.length, 3, "no panel redrew");
  assert.deepEqual(savedState(emu), before);
});

test("takes a secret, refuses bad commands, and writes flash only for changes", () => {
  const emu = boot();
  waitForFirstImages(emu);
  const ops = flashOps(emu);

  for (const [line, reply] of [
    ["wifi add Church short", "#err a passphrase is 8 to 63 characters"],
    ["wifi remove Nowhere", "#err no such network"],
    ["server bad/host", "#err a host name is letters, digits, dots and hyphens"],
    ["secret 1234", "#err a secret is 64 hex digits"],
    ['wifi add "Church password1', "#err unbalanced quote or bad escape"],
    ["format", "#err unknown command: try wifi, server, secret, show or reboot"],
    ["x".repeat(300), "#err line too long"],
  ]) {
    assert.equal(command(emu, line), reply, line);
  }
  show(emu);
  assert.deepEqual(ops.filter(isConfigWrite), [], "refusals and show write nothing");

  const secret = "0123456789abcdef".repeat(4);
  assert.equal(command(emu, `secret ${secret}`), "#ok");
  assert.equal(show(emu).secret, true);
  assert.ok(!emu.serial.includes(secret.slice(2)), "the secret never comes back out");
  assert.deepEqual(
    ops.filter((op) => op.offset >= CONFIG && op.offset < CONFIG + 2 * SECTOR_SIZE),
    [
      { kind: "erase", offset: CONFIG, length: SECTOR_SIZE },
      { kind: "program", offset: CONFIG, length: 512 },
    ],
    "the config's sector, once, and never SavedState's",
  );
  assert.equal(emu.displays.length, 3);
});

test("a power cut while saving leaves the build's settings, and the board working", () => {
  const emu = boot();
  waitForFirstImages(emu);
  assert.equal(command(emu, "server preview.example.test"), "#ok");

  // The second write, part way through programming its record
  const cut = emu.board.cutPowerDuring(2, isConfigWrite);
  emu.typeSerial("wifi add Hall password2\n");
  emu.waitFor("the cut", cut, 10_000);
  const at = emu.serial.length;
  emu.waitForSerial("Config: none in flash, using the build's", 10_000, at);
  emu.waitForSerial("Connected to SSID_1", 30_000, at);
  emu.waitForSerial("WS: live", 60_000, at);
  const shown = show(emu);
  assert.equal(shown.server, "hymnboard.sonrise.io");
  assert.deepEqual(shown.networks, []);
  assert.equal(shown.secret, false);
});
