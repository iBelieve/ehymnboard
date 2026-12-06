// OTA firmware uploads and downloads. A release is uploaded as a bundle of
// two images, one for each of the A/B bootloader's slots (the same firmware,
// linked to run from each; the build's ehymnboard_ota_bundle.bin): an 8-byte
// magic, each image's length (little-endian 32-bit), then image A and image B.
// A board asks for the image for the slot it isn't running from
// (`/firmware/image?slot=a|b`); one on pico_fota_bootloader doesn't say, and
// gets slot A's, the only one it can run. A single image, from a build
// before the A/B bootloader, is only for those boards: firmware that expects
// pico_fota_bootloader mustn't run on a board on the A/B bootloader (it reads
// and writes that bootloader's flags where the boot record now is).

// Must match the device: images are written to flash in 256-byte pages and a
// slot is 1000 KB
export const FIRMWARE_PAGE_SIZE = 256;
// Versions are at most 47 characters
export const FIRMWARE_VERSION_PATTERN = /^[0-9A-Za-z._-]{1,47}$/;
export const FIRMWARE_MAX_SIZE = 1000 * 1024;

const BUNDLE_MAGIC = new TextEncoder().encode("EHBOTA2\0");
const BUNDLE_HEADER_SIZE = BUNDLE_MAGIC.length + 8;

export type Slot = "a" | "b";

type Bytes = Uint8Array<ArrayBuffer>;

function isBundle(data: Bytes) {
  return data.length >= BUNDLE_HEADER_SIZE && BUNDLE_MAGIC.every((byte, i) => data[i] === byte);
}

/** The images in an upload: [A, B], or [A] for a single image. */
function splitImages(data: Bytes): Bytes[] | string {
  if (!isBundle(data)) {
    return [data];
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const lengthA = view.getUint32(BUNDLE_MAGIC.length, true);
  const lengthB = view.getUint32(BUNDLE_MAGIC.length + 4, true);
  if (BUNDLE_HEADER_SIZE + lengthA + lengthB !== data.length) {
    return "Bundle is cut short or has extra bytes";
  }
  return [
    data.subarray(BUNDLE_HEADER_SIZE, BUNDLE_HEADER_SIZE + lengthA),
    data.subarray(BUNDLE_HEADER_SIZE + lengthA),
  ];
}

/** Why an upload can't be offered to the boards, or null if it can. */
export function uploadError(data: Bytes): string | null {
  const images = splitImages(data);
  if (typeof images === "string") {
    return images;
  }
  for (const image of images) {
    if (image.length === 0) {
      return "Image is empty";
    }
    if (image.length % FIRMWARE_PAGE_SIZE !== 0) {
      return `Image size must be a multiple of ${FIRMWARE_PAGE_SIZE} bytes`;
    }
    if (image.length > FIRMWARE_MAX_SIZE) {
      return `Image is larger than ${FIRMWARE_MAX_SIZE} bytes`;
    }
  }
  return null;
}

/**
 * The image to send a board that asked for `slot` (any other value is slot
 * A), from a valid upload; null if the upload has none for it (a single
 * image has none for a board that names a slot). A buffer of its own, not a
 * view: workerd sends a view as a stream, with no Content-Length.
 */
export function slotImage(upload: Bytes, slot: string | undefined): ArrayBuffer | null {
  const images = splitImages(upload);
  if (typeof images === "string" || (images.length === 1 && slot !== undefined)) {
    return null;
  }
  return (slot === "b" ? images[1] : images[0])?.slice().buffer ?? null;
}

// Signed images (device/src/signed_image.h): the binary in whole pages, then a
// 256-byte trailer: a magic, the slot it was linked for (0 for A, 1 for B),
// the release number and the binary's length (little-endian 32-bit), the
// version (48 bytes, NUL-padded), and last an ECDSA P-256 signature (r then
// s) of SHA-256 over everything before it.
const SIGNED_MAGIC = new TextEncoder().encode("EHBSIG1\0");
const TRAILER_SIZE = 256;
const SIGNATURE_SIZE = 64;
const VERSION_SIZE = 48;
const SLOTS = ["A", "B"] as const;

/** A signed image's trailer. */
export type SignedImage = { slot: number; release: number; version: string };

// Where each field is in the trailer
const SLOT_AT = 8;
const RELEASE_AT = 12;
const BINARY_BYTES_AT = 16;
const VERSION_AT = 20;
const SIGNATURE_AT = TRAILER_SIZE - SIGNATURE_SIZE;

const zeroes = (bytes: Uint8Array) => bytes.every((b) => b === 0);

/**
 * A signed image's trailer, its signature unchecked, or why it has none. As
 * strict as the board (signed_image.cpp's decode and check): the version
 * ends in a NUL, the bytes between the fields are zeroes, and the binary's
 * length, padded to whole pages, is the image's without the trailer.
 */
export function signedImage(image: Bytes): SignedImage | string {
  if (image.length < TRAILER_SIZE + FIRMWARE_PAGE_SIZE || image.length % FIRMWARE_PAGE_SIZE) {
    return "isn't whole pages with a trailer";
  }
  const trailer = image.subarray(image.length - TRAILER_SIZE);
  if (!SIGNED_MAGIC.every((byte, i) => trailer[i] === byte)) {
    return "isn't signed";
  }
  const view = new DataView(trailer.buffer, trailer.byteOffset, trailer.byteLength);
  const version = trailer.subarray(VERSION_AT, VERSION_AT + VERSION_SIZE);
  const end = version.indexOf(0);
  if (
    end < 0 ||
    !zeroes(trailer.subarray(VERSION_AT + end, SIGNATURE_AT)) ||
    !zeroes(trailer.subarray(SLOT_AT + 1, RELEASE_AT))
  ) {
    return "has a broken trailer";
  }
  const binaryBytes = view.getUint32(BINARY_BYTES_AT, true);
  const padded = Math.ceil(binaryBytes / FIRMWARE_PAGE_SIZE) * FIRMWARE_PAGE_SIZE;
  if (padded + TRAILER_SIZE !== image.length) {
    return "isn't the size its trailer says";
  }
  return {
    slot: view.getUint8(SLOT_AT),
    release: view.getUint32(RELEASE_AT, true),
    version: new TextDecoder().decode(version.subarray(0, end)),
  };
}

/**
 * The release number of a bundle's slot A image, if it's a signed image (its
 * signature unchecked): firmware from before signing, the bridge's included,
 * has none.
 */
export function bundleRelease(upload: Bytes): number | null {
  const images = splitImages(upload);
  const fields = typeof images === "string" || images.length !== 2 ? null : images[0];
  const signed = fields ? signedImage(fields) : null;
  return signed && typeof signed !== "string" ? signed.release : null;
}

/** The release key's public half (device/certs/ota-signing.pub.pem), from its PEM. */
export async function importOtaKey(pem: string): Promise<CryptoKey> {
  const base64 = pem.replace(/-----(BEGIN|END) PUBLIC KEY-----|\s/g, "");
  const der = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey("spki", der, { name: "ECDSA", namedCurve: "P-256" }, false, [
    "verify",
  ]);
}

/**
 * Why a release's OTA bundle can't be offered to the boards as `version`, if
 * it can't: it must hold slot A's image then slot B's, each signed with
 * `key` for its slot, both of `version` and of one release. The boards check
 * each image again; this is so the server never offers one they'd refuse.
 */
export async function releaseError(
  bundle: Bytes,
  version: string,
  key: CryptoKey,
): Promise<string | null> {
  const error = uploadError(bundle);
  const images = splitImages(bundle);
  if (error || typeof images === "string" || images.length !== 2) {
    return error ?? "It isn't a bundle of both slots' images";
  }
  const signed: SignedImage[] = [];
  for (const [slot, image] of images.entries()) {
    const name = SLOTS[slot] ?? "?";
    const fields = signedImage(image);
    if (typeof fields === "string") {
      return `Slot ${name}'s image ${fields}`;
    }
    const signature = image.subarray(image.length - SIGNATURE_SIZE);
    const message = image.subarray(0, image.length - SIGNATURE_SIZE);
    if (
      !(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, signature, message))
    ) {
      return `Slot ${name}'s image isn't signed with the release key`;
    }
    if (fields.slot !== slot) {
      return `Slot ${name}'s image is for slot ${SLOTS[fields.slot] ?? fields.slot}`;
    }
    if (fields.version !== version) {
      return `Slot ${name}'s image is version ${fields.version}, not ${version}`;
    }
    signed.push(fields);
  }
  if (signed[0]?.release !== signed[1]?.release) {
    return "Its images are of different releases";
  }
  return null;
}
