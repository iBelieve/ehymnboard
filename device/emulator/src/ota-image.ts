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

// Makes OTA images for the firmware under test. The build makes one for each
// of the A/B bootloader's slots (ehymnboard_ota_image.bin for slot A,
// ehymnboard_b_ota_image.bin for B, the same code linked to run from each):
// the firmware's binary, padded to whole pages, then a 256-byte trailer
// (src/signed_image.h) with its slot, release, length and version, ending in
// an ECDSA P-256 signature with the test signing key (certs/test, which test
// builds trust). A "new" firmware is those images with their version string
// swapped for another of the same length and signed again, so it's the same
// code reporting a different version. The server is sent both in one bundle
// (ehymnboard_ota_bundle.bin).
//
// Boards from before signing took images AES-256-ECB encrypted instead, with
// a trailer ending in a SHA-256 (sealImage()); the bridge bundle is the
// signed images sealed that way.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const PAGE_BYTES = 256;
const TRAILER_BYTES = 256;
const SIGNATURE_BYTES = 64;
const VERSION_BYTES = 48;
const SHA256_BYTES = 32;
const AES_KEY_CHARS = 32;
const SIGNED_MAGIC = Buffer.from("EHBSIG1\0");
const BUNDLE_MAGIC = Buffer.from("EHBOTA2\0");

const DEVICE_DIR = path.join(import.meta.dirname, "..", "..");

/** The test builds' signing key: what the firmware under test trusts. */
export const TEST_SIGNING_KEY = crypto.createPrivateKey(
  fs.readFileSync(path.join(DEVICE_DIR, "certs", "test", "ota-signing.key")),
);

export interface SignedFields {
  /** 0 for slot A, 1 for B. */
  slot: 0 | 1;
  release: number;
  version: string;
}

function pad(binary: Uint8Array) {
  const padded = new Uint8Array(Math.ceil(binary.length / PAGE_BYTES) * PAGE_BYTES).fill(0xff);
  padded.set(binary);
  return padded;
}

/** `binary` as a signed OTA image, as cmake/ota_image.py `sign` makes one. */
export function signImage(
  binary: Uint8Array,
  fields: SignedFields,
  key: crypto.KeyObject = TEST_SIGNING_KEY,
) {
  const padded = pad(binary);
  const image = new Uint8Array(padded.length + TRAILER_BYTES);
  image.set(padded);
  const trailer = Buffer.from(image.buffer, image.byteOffset + padded.length, TRAILER_BYTES);
  SIGNED_MAGIC.copy(trailer, 0);
  trailer[8] = fields.slot;
  trailer.writeUInt32LE(fields.release, 12);
  trailer.writeUInt32LE(binary.length, 16);
  const version = Buffer.from(fields.version);
  if (version.length >= VERSION_BYTES) {
    throw new Error(`version "${fields.version}" is too long`);
  }
  version.copy(trailer, 20);
  const signed = image.subarray(0, image.length - SIGNATURE_BYTES);
  const signature = crypto.sign("sha256", signed, { key, dsaEncoding: "ieee-p1363" });
  image.set(signature, image.length - SIGNATURE_BYTES);
  return image;
}

/** What a signed image's trailer says, and its binary. */
export function openImage(image: Uint8Array) {
  const trailer = Buffer.from(image.subarray(image.length - TRAILER_BYTES));
  if (!trailer.subarray(0, 8).equals(SIGNED_MAGIC)) {
    throw new Error("not a signed OTA image");
  }
  const binaryBytes = trailer.readUInt32LE(16);
  const version = trailer.subarray(20, 20 + VERSION_BYTES);
  const valid = crypto.verify(
    "sha256",
    image.subarray(0, image.length - SIGNATURE_BYTES),
    { key: TEST_SIGNING_KEY, dsaEncoding: "ieee-p1363" },
    trailer.subarray(TRAILER_BYTES - SIGNATURE_BYTES),
  );
  if (!valid) {
    throw new Error("the image isn't signed with the test key");
  }
  return {
    slot: trailer[8],
    release: trailer.readUInt32LE(12),
    version: version.subarray(0, version.indexOf(0)).toString(),
    binary: image.slice(0, binaryBytes),
  };
}

function aes(key: Buffer, data: Uint8Array) {
  const cipher = crypto.createCipheriv("aes-256-ecb", key, null);
  cipher.setAutoPadding(false);
  return new Uint8Array(Buffer.concat([cipher.update(data), cipher.final()]));
}

/** An image as boards from before signing take one (cmake/ota_image.py `seal`). */
export function sealImage(image: Uint8Array, key: Buffer) {
  const padded = pad(image);
  const plain = new Uint8Array(padded.length + TRAILER_BYTES);
  plain.set(padded);
  plain.set(crypto.createHash("sha256").update(padded).digest(), plain.length - SHA256_BYTES);
  return aes(Buffer.from(key.toString().padEnd(AES_KEY_CHARS, "x")), plain);
}

export function bundle(imageA: Uint8Array, imageB: Uint8Array) {
  const lengths = Buffer.alloc(8);
  lengths.writeUInt32LE(imageA.length, 0);
  lengths.writeUInt32LE(imageB.length, 4);
  return new Uint8Array(Buffer.concat([BUNDLE_MAGIC, lengths, imageA, imageB]));
}

export class OtaBuild {
  readonly version: string;
  readonly release: number;
  /** Each slot's binary: [A, B]. */
  readonly binaries: readonly [Uint8Array, Uint8Array];

  /** Reads the images and version from the build directory of `uf2`. */
  constructor(uf2: string) {
    const dir = path.dirname(uf2);
    const base = path.basename(uf2, ".uf2");
    this.version = fs.readFileSync(path.join(dir, "firmware_version.txt"), "utf8").trim();
    const read = (file: string) => openImage(fs.readFileSync(path.join(dir, file)));
    const a = read(`${base}_ota_image.bin`);
    const b = read(`${base}_b_ota_image.bin`);
    if (a.version !== this.version || b.version !== this.version || a.slot !== 0 || b.slot !== 1) {
      throw new Error("the build's images aren't this version's, for slots A and B");
    }
    this.release = a.release;
    this.binaries = [a.binary, b.binary];
  }

  /**
   * A version the build can be relabelled as: the same length as its own, so
   * the string fits where the old one was.
   */
  nextVersion(tag: string) {
    return (tag + this.version.slice(tag.length)).slice(0, this.version.length);
  }

  /** This build's binary for `slot` (0 for A, 1 for B), reporting `version` instead of its own. */
  binaryFor(version: string, slot: 0 | 1 = 0) {
    if (version.length !== this.version.length) {
      throw new Error(`"${version}" isn't ${this.version.length} characters long`);
    }
    const binary = Buffer.from(this.binaries[slot]);
    const from = Buffer.from(this.version + "\0");
    const to = Buffer.from(version + "\0");
    let found = 0;
    for (let at = binary.indexOf(from); at >= 0; at = binary.indexOf(from, at + from.length)) {
      binary.set(to, at);
      found++;
    }
    if (!found) {
      throw new Error(`version "${this.version}" isn't in the firmware binary`);
    }
    return new Uint8Array(binary);
  }

  /**
   * This build's OTA image for `slot` (0 for A, 1 for B), reporting
   * `version` instead of its own, signed as this release unless `fields`
   * says otherwise.
   */
  imageFor(version: string, slot: 0 | 1 = 0, fields: Partial<SignedFields> = {}) {
    return signImage(this.binaryFor(version, slot), {
      slot,
      release: this.release,
      version,
      ...fields,
    });
  }

  /** Both slots' images reporting `version`: [A, B]. */
  imagesFor(version: string): [Uint8Array, Uint8Array] {
    return [this.imageFor(version, 0), this.imageFor(version, 1)];
  }

  /** The bundle to upload for this build reporting `version`. */
  bundleFor(version: string) {
    return bundle(...this.imagesFor(version));
  }
}
