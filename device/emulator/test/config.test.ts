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
// touches the panels. A board with no secret makes its own at boot.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FlashOp } from "../src/board.ts";
import type { Emulator } from "../src/emulator.ts";
import { CONFIG_OFFSET, DEFAULT_CONFIG } from "../src/device-config.ts";
import { OtaBuild } from "../src/ota-image.ts";
import { boot, count, FIRMWARE, waitForFirstImages } from "./helpers.ts";

/** The config's sector (config_store.cpp), of four 1 KB records, and SavedState's after it */
const CONFIG = CONFIG_OFFSET;
const RECORD = 0x400;
const SAVED_STATE = 0x1ff000;
const SECTOR_SIZE = 0x1000;
const isConfigWrite = (op: FlashOp) => op.offset >= CONFIG && op.offset < CONFIG + SECTOR_SIZE;

/** The networks an emulated board has in its config unless a test says otherwise */
const DEFAULT_NETWORKS = DEFAULT_CONFIG.networks.map((network) => network.ssid);
/** A network it doesn't have */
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
  nextServer: string;
  networks: string[];
  secret: boolean;
}

function show(emu: Emulator): Shown {
  const reply = command(emu, "show") ?? "";
  assert.match(reply, /^#ok \{/);
  const shown: unknown = JSON.parse(reply.slice("#ok ".length));
  assert.ok(shown && typeof shown === "object");
  assert.deepEqual(Object.keys(shown), [
    "id",
    "firmware",
    "server",
    "nextServer",
    "networks",
    "secret",
  ]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- its keys are checked
  return shown as Shown;
}

/** Every flash erase and program from now on. */
function flashOps(emu: Emulator) {
  const ops: FlashOp[] = [];
  emu.board.on("flash", (op) => ops.push(op));
  return ops;
}

function savedState(emu: Emulator) {
  return emu.board.flash.slice(SAVED_STATE, SAVED_STATE + SECTOR_SIZE);
}

/** Reboots with the console's command; returns the serial index from the new boot. */
function reboot(emu: Emulator) {
  assert.equal(command(emu, "reboot"), "#ok");
  const at = emu.waitForSerial("eHymnboard starting", 10_000, emu.serial.length);
  emu.waitForSerial("Rebooted from the console", 5_000, at);
  return at;
}

test("a fresh board joins a network set over USB, with no reboot, and keeps it across reboots", () => {
  // Nothing in its config: no network to join until it's given one
  const emu = boot({ config: null, aps: [{ ...CHURCH, rssi: -50 }] });
  emu.waitForSerial("Config: none in flash", 10_000);
  emu.waitForSerial("Config: made a secret", 1_000);
  emu.waitForSerial("No known SSIDs found", 15_000);
  assert.deepEqual(show(emu), {
    id: "0000000000000000",
    firmware: show(emu).firmware,
    server: "hymnboard.sonrise.io",
    nextServer: "hymnboard.sonrise.io",
    networks: [],
    secret: true,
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
  emu.waitForSerial("Config: 1 network(s), server default, has a secret", 10_000, rebooted);
  assert.ok(!emu.serial.slice(rebooted).includes("Config: made"), "nothing more to take");
  emu.waitForSerial(`Connected to ${CHURCH.ssid}`, 30_000, rebooted);
  emu.waitForSerial("WS: live", 60_000, rebooted);
  emu.run(30_000);
  assert.equal(emu.displays.length, 3, "no panel redrew");
  assert.deepEqual(savedState(emu), before);

  // A reboot asked for isn't reported as a crash
  const booted = emu.net.requests.filter((r) => r.path === "/device_booted");
  assert.equal(booted.length, 2);
  assert.equal(booted.at(-1)?.query.watchdog_caused_reboot, "0");
  assert.equal(count(emu, "Rebooted due to watchdog timeout"), 0);

  // The passphrase never comes back out: not in the log, not from show
  assert.ok(!emu.serial.includes("quoted"), "the passphrase isn't logged");
});

test("adds, changes and removes networks, and joins only the config's", () => {
  const emu = boot({
    aps: [
      { ssid: "SSID_1", password: "PASSPHRASE_1", rssi: -30 },
      { ...CHURCH, rssi: -70 },
    ],
  });
  waitForFirstImages(emu);
  assert.equal(count(emu, "Connected to SSID_1"), 1);

  // A wrong passphrase first, then `wifi add` again changes it
  assert.equal(command(emu, `wifi add "${CHURCH.ssid}" wrong-passphrase`), "#ok");
  for (const ssid of DEFAULT_NETWORKS) {
    assert.equal(command(emu, `wifi remove ${ssid}`), "#ok");
  }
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
  // ...from the next boot
  assert.equal(show(emu).server, "hymnboard.sonrise.io");
  assert.equal(show(emu).nextServer, "preview.example.test");
  let at = reboot(emu);
  emu.waitForSerial("Config: 2 network(s), server preview.example.test", 10_000, at);
  emu.waitForSerial("WS: DNS lookup of preview.example.test failed", 60_000, at);
  assert.equal(count(emu, "DNS lookup of hymnboard.sonrise.io"), 0);
  assert.equal(show(emu).server, "preview.example.test");

  assert.equal(command(emu, "server"), "#err usage: server <host> | server default");
  assert.equal(command(emu, "server default"), "#ok");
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
    [
      "server hymnboard.sonrise.io.",
      "#err a host name is labels of letters, digits and inner hyphens, between dots",
    ],
    ["secret 1234", "#err a secret is 64 hex digits"],
    ['wifi add "Church password1', "#err unbalanced quote or bad escape"],
    ["format", "#err unknown command: try wifi, server, secret, show or reboot"],
  ]) {
    assert.equal(command(emu, line), reply, line);
  }
  // More than the USB FIFO takes at once
  emu.typeSerial("x".repeat(500));
  emu.run(100);
  assert.equal(command(emu, "x".repeat(100)), "#err line too long");
  // Edits that change nothing
  assert.equal(command(emu, "server default"), "#ok");
  assert.equal(command(emu, "server DEFAULT"), "#ok");
  show(emu);
  assert.deepEqual(ops.filter(isConfigWrite), [], "refusals and show write nothing");

  const secret = "0123456789abcdef".repeat(4);
  assert.equal(command(emu, `secret ${secret}`), "#ok");
  assert.equal(show(emu).secret, true);
  assert.ok(!emu.serial.includes(secret.slice(2)), "the secret never comes back out");
  assert.equal(command(emu, `secret ${secret}`), "#ok", "the same again");
  assert.deepEqual(
    ops.filter((op) => op.offset >= CONFIG && op.offset < CONFIG + 2 * SECTOR_SIZE),
    [{ kind: "program", offset: CONFIG + 2 * RECORD, length: RECORD }],
    "the config's next slot (the first holds its config, the second the secret it made at boot), once, and never SavedState's",
  );
  assert.equal(emu.displays.length, 3);
});

test("sends the secret it made on its socket, over TLS, and the one set over USB after", () => {
  const emu = boot();
  waitForFirstImages(emu);
  /** The secret on each socket upgrade so far, if any */
  const sent = () =>
    emu.net.requests
      .filter((r) => r.path === "/ws")
      .map((r) => /\r\nAuthorization: Bearer ([^\r]*)\r\n/.exec(r.raw)?.[1]);
  const made = sent()[0] ?? "";
  assert.match(made, /^[0-9a-f]{64}$/);
  assert.ok(
    emu.net.requests.filter((r) => r.path === "/ws").every((r) => r.tls !== undefined),
    "only over TLS",
  );
  assert.ok(!emu.serial.includes(made.slice(0, 16)), "it never logs it");

  // The same one after a reboot: it's kept, not made again
  let at = reboot(emu);
  emu.waitForSerial("WS: live", 60_000, at);
  assert.ok(!emu.serial.slice(at).includes("Config: made"));
  assert.deepEqual(new Set(sent()), new Set([made]));

  // One set over USB (the "Set up a board" page's) replaces it: on its next
  // socket, which here comes after a reboot, as it does on the page
  const secret = "0123456789abcdef".repeat(4);
  assert.equal(command(emu, `secret ${secret}`), "#ok");
  at = reboot(emu);
  emu.waitForSerial("WS: live", 60_000, at);
  assert.equal(sent().at(-1), secret);
  assert.equal(emu.displays.length, 3, "no panel redrew");
});

test("a power cut while saving keeps the last config", () => {
  // With a secret, so its first boot saves nothing
  const emu = boot({ config: { ...DEFAULT_CONFIG, secret: "ab".repeat(32) } });
  waitForFirstImages(emu);
  const ops = flashOps(emu);
  assert.equal(command(emu, "server preview.example.test"), "#ok");

  // Cut part way through writing the next slot: the last config stays
  let cut = emu.board.cutPowerDuring(1, isConfigWrite);
  emu.typeSerial("wifi add Hall password2\n");
  emu.waitFor("the cut", cut, 10_000);
  let at = emu.serial.length;
  emu.waitForSerial("Config: 2 network(s), server preview.example.test", 10_000, at);
  emu.waitForSerial("WS: DNS lookup of preview.example.test failed", 60_000, at);

  // The next saves go past the torn slot, and only the one after the last
  // slot erases the sector
  for (const line of [
    "wifi add Hall password2",
    "wifi remove SSID_2",
    "wifi add Office password2",
  ]) {
    assert.equal(command(emu, line), "#ok", line);
  }
  // (The first slot holds the config it started with)
  assert.deepEqual(
    ops.filter(isConfigWrite).map((op) => [op.kind, op.offset - CONFIG]),
    [
      ["program", RECORD],
      ["program", 2 * RECORD],
      ["program", 3 * RECORD],
      ["erase", 0],
      ["program", 0],
      ["program", RECORD],
    ],
  );
  assert.deepEqual(show(emu).networks, ["SSID_1", "Hall", "Office"]);

  // A cut during the erase a full sector needs: this flash model erases only
  // its first slot then, so the last config, in the fourth, stays. (A real
  // flash could be left anywhere between; the records' CRCs catch it.)
  for (const host of ["a.example.test", "b.example.test"]) {
    assert.equal(command(emu, `server ${host}`), "#ok");
  }
  cut = emu.board.cutPowerDuring(1, (op) => isConfigWrite(op) && op.kind === "erase");
  emu.typeSerial("server d.example.test\n");
  emu.waitFor("the cut", cut, 10_000);
  at = emu.serial.length;
  emu.waitForSerial("Config: 3 network(s), server b.example.test", 10_000, at);
});

test("with no whole config in flash, starts with none, and is set up again over USB", () => {
  const emu = boot();
  waitForFirstImages(emu);
  assert.equal(command(emu, "wifi add Hall password2"), "#ok");
  assert.equal(command(emu, "server preview.example.test"), "#ok");
  // Every record torn
  for (let slot = 0; slot < SECTOR_SIZE / RECORD; slot++) {
    emu.board.flash[CONFIG + slot * RECORD + 100] ^= 0xff;
  }
  emu.powerCycle();
  let at = emu.serial.length;
  emu.waitForSerial("Config: none in flash", 10_000, at);
  // A secret of its own again: an admin lets it enroll that one
  emu.waitForSerial("Config: made a secret", 1_000, at);
  emu.waitForSerial("No known SSIDs found", 30_000, at);
  const shown = show(emu);
  assert.equal(shown.server, "hymnboard.sonrise.io");
  assert.deepEqual(shown.networks, []);
  assert.equal(shown.secret, true);

  at = emu.serial.length;
  assert.equal(command(emu, "wifi add SSID_1 PASSPHRASE_1"), "#ok");
  emu.waitForSerial("Connected to SSID_1", 60_000, at);
  emu.waitForSerial("WS: live", 60_000, at);
  emu.run(30_000);
  assert.equal(emu.displays.length, 3, "no panel redrew");
});

test("won't reboot new firmware still on trial", () => {
  const build = new OtaBuild(FIRMWARE);
  const next = build.nextVersion("config");
  const emu = boot();
  emu.server.firmware = { version: next, images: build.imagesFor(next) };
  const at = emu.waitForSerial("OTA: running newly installed firmware", 240_000);
  assert.equal(
    command(emu, "reboot"),
    "#err new firmware is on trial: try again once it's committed",
  );
  emu.waitForSerial("OTA: firmware is healthy, committing", 120_000, at);
  reboot(emu);
});
