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

// A board's config record (device/src/device_config.cpp's layout), as the
// firmware would have saved it: so an emulated board starts with WiFi
// networks of its own, as a board set up over USB does, rather than with
// none. The firmware reads it at boot like any other.
import zlib from "node:zlib";

/** The config sector (config_store.cpp), of four records. */
export const CONFIG_OFFSET = 0x1fe000;
const RECORD_BYTES = 1024;

const MAGIC = 0x31434845; // "EHC1"
const FORMAT = 1;
const FLAG_SECRET = 0x01;
const MAX_NETWORKS = 4;
const SSID_FIELD = 33;
const PASSPHRASE_FIELD = 65;
const NETWORKS_AT = 12;
const HOST_AT = NETWORKS_AT + MAX_NETWORKS * (SSID_FIELD + PASSPHRASE_FIELD);
const HOST_FIELD = 254;
const SECRET_AT = HOST_AT + HOST_FIELD;
const SECRET_BYTES = 32;
const CRC_AT = RECORD_BYTES - 4;

export interface BoardConfig {
  networks: { ssid: string; passphrase: string }[];
  /** The server's host name; the build's default if not given. */
  host?: string;
  /** 64 hex digits; without one, the firmware makes its own at boot. */
  secret?: string;
}

/**
 * The networks an emulated board has unless a test says otherwise: the
 * default access point's (see EmulatorOptions.aps), and one it never sees.
 */
export const DEFAULT_CONFIG: BoardConfig = {
  networks: [
    { ssid: "SSID_1", passphrase: "PASSPHRASE_1" },
    { ssid: "SSID_2", passphrase: "PASSPHRASE_2" },
  ],
};

function putString(record: Buffer, at: number, field: number, value: string) {
  const bytes = Buffer.from(value);
  if (bytes.length >= field) {
    throw new Error(`"${value}" doesn't fit its ${field}-byte field`);
  }
  bytes.copy(record, at);
}

/** `config` as the record the firmware saves with sequence number `seq`. */
export function encodeConfig(config: BoardConfig, seq = 1): Uint8Array {
  if (config.networks.length > MAX_NETWORKS) {
    throw new Error(`at most ${MAX_NETWORKS} networks`);
  }
  const record = Buffer.alloc(RECORD_BYTES);
  record.writeUInt32LE(MAGIC, 0);
  record[4] = FORMAT;
  record[5] = config.networks.length;
  record[6] = config.secret === undefined ? 0 : FLAG_SECRET;
  record.writeUInt32LE(seq, 8);
  for (const [i, { ssid, passphrase }] of config.networks.entries()) {
    const at = NETWORKS_AT + i * (SSID_FIELD + PASSPHRASE_FIELD);
    putString(record, at, SSID_FIELD, ssid);
    putString(record, at + SSID_FIELD, PASSPHRASE_FIELD, passphrase);
  }
  putString(record, HOST_AT, HOST_FIELD, config.host ?? "");
  if (config.secret !== undefined) {
    const secret = Buffer.from(config.secret, "hex");
    if (secret.length !== SECRET_BYTES || !/^[0-9a-f]{64}$/i.test(config.secret)) {
      throw new Error("a secret is 64 hex digits");
    }
    secret.copy(record, SECRET_AT);
  }
  record.writeUInt32LE(zlib.crc32(record.subarray(0, CRC_AT)), CRC_AT);
  return new Uint8Array(record);
}
