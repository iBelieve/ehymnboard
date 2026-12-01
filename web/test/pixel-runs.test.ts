import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { getFont } from "../src/shared/font";
import { BOARD_MAX_PACKED_BYTES, packPixelRuns } from "../src/shared/pixel-runs";
import { renderScreen } from "../src/shared/render";
import { SCREEN_BYTES } from "../src/shared/screen";

// The most a board takes an image packed (MAX_PACKED_IMAGE_BYTES in
// device/src/fetch_image.h)
/** A line whose screen, on both of its lines, packs to more than a board takes. */
const TOO_INTRICATE = "\u2044\u0328\u030a\u2044".repeat(20);

/** Unpacks pixel runs as the board does, or throws if they aren't an image of `size` bytes. */
function unpack(packed: Uint8Array, size: number): Uint8Array {
  const image = new Uint8Array(size);
  let bit = 1;
  let at = 0;
  let pixel = 0;
  while (at < packed.length) {
    let length = 0;
    for (let shift = 0; ; shift += 7) {
      const byte = packed[at++];
      if (byte === undefined) {
        throw new Error("cut short");
      }
      length += (byte & 0x7f) * 2 ** shift;
      if (!(byte & 0x80)) {
        break;
      }
    }
    for (const end = pixel + length; pixel < end; pixel++) {
      if (pixel >= size * 8) {
        throw new Error("too long");
      }
      image[pixel >> 3]! |= bit << (7 - (pixel & 7));
    }
    bit ^= 1;
  }
  if (pixel !== size * 8) {
    throw new Error("too short");
  }
  return image;
}

/** Bytes from a small seeded generator, mostly runs of one color with some noise. */
function randomImage(seed: number, size: number) {
  let state = seed;
  const next = () => (state = (Math.imul(state, 1103515245) + 12345) >>> 0) >>> 16;
  return Uint8Array.from({ length: size }, () => {
    const kind = next() % 9;
    return kind < 4 ? 0xff : kind < 7 ? 0x00 : next() & 0xff;
  });
}

describe("packPixelRuns", () => {
  // The same examples as the board's tests (device/test/test_shown_images.cpp),
  // so both ends agree on the format
  test("packs a white panel to one run", () => {
    // 652,800 set pixels: one varint
    expect([...packPixelRuns(new Uint8Array(SCREEN_BYTES).fill(0xff))]).toEqual([0x80, 0xec, 0x27]);
  });

  test("starts with an empty run of set pixels for a clear first pixel", () => {
    expect([...packPixelRuns(Uint8Array.of(0x7f, 0xff))]).toEqual([0, 1, 15]);
    expect(unpack(Uint8Array.of(0, 1, 15), 2)).toEqual(Uint8Array.of(0x7f, 0xff));
  });

  test("unpacks to what it packed", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const image = randomImage(seed, seed);
      expect(unpack(packPixelRuns(image), image.length), `seed ${seed}`).toEqual(image);
    }
  });

  test("packs every reference screen to a few KB, and back", () => {
    const fixtures = new URL("./fixtures/render/", import.meta.url);
    const names = readdirSync(fixtures).filter((name) => name.endsWith(".pbm"));
    expect(names.length).toBeGreaterThan(10);
    for (const name of names) {
      // A PBM's short header, then the screen buffer
      const screen = new Uint8Array(readFileSync(new URL(name, fixtures)).subarray(-SCREEN_BYTES));
      const packed = packPixelRuns(screen);
      expect(packed.length, name).toBeLessThan(11 * 1024);
      expect(unpack(packed, SCREEN_BYTES), name).toEqual(screen);
    }
  });

  test("packs busy screens of text under what a board takes, but not contrived ones", () => {
    // The busiest found of every character up to U+2200 repeated across both
    // lines (the fraction slash's diagonal strokes, 70 times), and lines of
    // the narrowest and widest letters
    for (const [line1, line2] of [
      ["⁄".repeat(70), "⁄".repeat(70)],
      ["I".repeat(24), "I".repeat(24)],
      ["W".repeat(20), "M".repeat(20)],
    ] as const) {
      const packed = packPixelRuns(renderScreen(getFont(), line1, line2));
      expect(packed.length, line1).toBeLessThan(28 * 1024);
    }
    // Accents stacked on them take it over (the admin refuses such lines)
    expect(
      packPixelRuns(renderScreen(getFont(), TOO_INTRICATE, TOO_INTRICATE)).length,
    ).toBeGreaterThan(BOARD_MAX_PACKED_BYTES);
  });
});
