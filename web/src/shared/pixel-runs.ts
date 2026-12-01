// A screen packed as pixel runs, which boards ask for with `packed=1` on
// /images/N: the lengths of its runs of set and clear bits (MSB first),
// alternately and starting with set bits (so the first may be 0 long), each a
// LEB128 varint. A board keeps what each panel shows in this form, for
// partial refresh (device/src/shown_images.h, which has the same format), so
// it can keep the download as it comes. A hymn board's screen is mostly long
// runs: 1 to 10 KB instead of 81,600 bytes.

/**
 * The most a board takes a screen packed (MAX_PACKED_IMAGE_BYTES in
 * device/src/fetch_image.h). Hymn numbers and titles pack to 1 to 10 KB; only
 * contrived text (stacks of accents on dense strokes) packs to more than
 * this, and the admin refuses lines that would.
 */
export const BOARD_MAX_PACKED_BYTES = 32 * 1024;

/** Packs a 1-bit image as pixel runs. */
export function packPixelRuns(image: Uint8Array): Uint8Array<ArrayBuffer> {
  const out: number[] = [];
  const pushRun = (length: number) => {
    while (length >= 0x80) {
      out.push(0x80 | (length & 0x7f));
      length >>>= 7;
    }
    out.push(length);
  };
  let bit = 1;
  let length = 0;
  for (const byte of image) {
    // Most bytes are all one color
    if (byte === (bit ? 0xff : 0x00)) {
      length += 8;
      continue;
    }
    for (let b = 7; b >= 0; b--) {
      if (((byte >> b) & 1) === bit) {
        length++;
      } else {
        pushRun(length);
        bit ^= 1;
        length = 1;
      }
    }
  }
  pushRun(length);
  return Uint8Array.from(out);
}
