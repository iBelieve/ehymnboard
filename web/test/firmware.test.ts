import { describe, expect, test } from "vitest";
import {
  FIRMWARE_MAX_SIZE,
  importOtaKey,
  parseSlot,
  releaseError,
  slotImage,
  uploadError,
} from "../src/worker/firmware";
import { bundle } from "./bundle";
import { otherKey, signedBundle, signedImage, TEST_OTA_PUBLIC_KEY } from "./signed";

/** What a board would download */
function bytes(image: ArrayBuffer | null) {
  return image && new Uint8Array(image);
}

const A = new Uint8Array(512).fill(0xa);
const B = new Uint8Array(768).fill(0xb);

describe("bundles", () => {
  test("serve each slot its own image", () => {
    const upload = bundle(A, B);
    expect(uploadError(upload)).toBeNull();
    expect(bytes(slotImage(upload, "a"))).toEqual(A);
    expect(bytes(slotImage(upload, "b"))).toEqual(B);
  });

  test("only to a board that names its slot", () => {
    expect(parseSlot("a")).toBe("a");
    expect(parseSlot("b")).toBe("b");
    expect(parseSlot(undefined)).toBeNull();
    expect(parseSlot("c")).toBeNull();
  });

  test("are checked image by image", () => {
    expect(uploadError(bundle(A, new Uint8Array(0)))).toBe("Image is empty");
    expect(uploadError(bundle(new Uint8Array(100), B))).toMatch(/multiple of 256/);
    expect(uploadError(bundle(A, new Uint8Array(FIRMWARE_MAX_SIZE + 256)))).toMatch(/larger/);
  });

  test("must be whole", () => {
    expect(uploadError(bundle(A, B).subarray(0, 1000))).toMatch(/cut short/);
    expect(uploadError(bundle(A, B, [A.length, B.length - 256]))).toMatch(/extra bytes/);
    expect(slotImage(bundle(A, B).subarray(0, 1000), "a")).toBeNull();
  });
});

test("a single image, as boards from before the A/B bootloader took, is refused", () => {
  // Firmware from before the A/B bootloader mustn't run on it, in either slot
  const refusal = "It isn't a bundle of both slots' images (ehymnboard_ota_bundle.bin)";
  expect(uploadError(A)).toBe(refusal);
  expect(uploadError(new Uint8Array(0))).toBe(refusal);
  for (const slot of ["a", "b"] as const) {
    expect(slotImage(A, slot)).toBeNull();
  }
});

describe("a release's bundle", () => {
  const VERSION = "abc1234-20261203120000";
  const binary = new Uint8Array(1000).fill(0x42);
  const release = 1_765_000_000;
  const key = importOtaKey(TEST_OTA_PUBLIC_KEY);
  const check = async (upload: Uint8Array<ArrayBuffer>, version = VERSION) =>
    releaseError(upload, version, await key);
  const image = (slot: number, fields: { release?: number; version?: string } = {}) =>
    signedImage(binary, { slot, release, version: VERSION, ...fields });

  test("is offered when both slots' images are signed with the release key", async () => {
    expect(await check(await signedBundle(VERSION, release))).toBeNull();
  });

  test("isn't, signed with another key", async () => {
    const other = await otherKey();
    const a = await signedImage(binary, { slot: 0, release, version: VERSION }, other);
    expect(await check(bundle(a, await image(1)))).toBe(
      "Slot A's image isn't signed with the release key",
    );
  });

  test("isn't, with a byte changed", async () => {
    const b = await image(1);
    b[100] = (b[100] ?? 0) ^ 1;
    expect(await check(bundle(await image(0), b))).toBe(
      "Slot B's image isn't signed with the release key",
    );
  });

  test("isn't, with its slots swapped", async () => {
    expect(await check(bundle(await image(1), await image(0)))).toBe(
      "Slot A's image is for slot B",
    );
  });

  test("isn't, of another version, or of two releases", async () => {
    expect(await check(await signedBundle(VERSION), "def5678-20261203120000")).toBe(
      "Slot A's image is version abc1234-20261203120000, not def5678-20261203120000",
    );
    expect(await check(bundle(await image(0), await image(1, { release: release + 1 })))).toBe(
      "Its images are of different releases",
    );
  });

  test("isn't, with a trailer the boards would refuse", async () => {
    // As signed_image.cpp's decode and check: each change is refused before
    // the signature is checked
    const broken = async (at: number, value: number) => {
      const a = await image(0);
      a[a.length - 256 + at] = value;
      return check(bundle(a, await image(1)));
    };
    // Between the slot and the release
    expect(await broken(9, 1)).toBe("Slot A's image has a broken trailer");
    // A version with no NUL in its 48 bytes, or something after its NUL
    const unterminated = await image(0, { version: "v".repeat(48) });
    expect(await check(bundle(unterminated, await image(1)))).toBe(
      "Slot A's image has a broken trailer",
    );
    expect(await broken(20 + VERSION.length + 1, 1)).toBe("Slot A's image has a broken trailer");
    // The binary's length (1000), not the image's, or none
    expect(await broken(16, 0)).toBe("Slot A's image isn't the size its trailer says");
    const empty = await image(0);
    empty.fill(0, empty.length - 256 + 16, empty.length - 256 + 20);
    expect(await check(bundle(empty, await image(1)))).toBe(
      "Slot A's image isn't the size its trailer says",
    );
  });

  test("isn't, unsigned, or a single image", async () => {
    const page = new Uint8Array(256);
    expect(await check(bundle(page, page))).toBe("Slot A's image isn't whole pages with a trailer");
    const unsigned = new Uint8Array(1024).fill(0xa);
    expect(await check(bundle(unsigned, unsigned))).toBe("Slot A's image isn't signed");
    expect(await check(await image(0))).toBe(
      "It isn't a bundle of both slots' images (ehymnboard_ota_bundle.bin)",
    );
    expect(await check(bundle(A, new Uint8Array(0)))).toBe("Image is empty");
  });
});
