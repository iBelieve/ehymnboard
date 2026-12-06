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

// Fast paths: firmware functions the emulator answers itself, in JavaScript,
// instead of emulating them an instruction at a time. They are the pure
// functions most of the emulated time went to (mbedTLS's big-number
// arithmetic, SHA-256 and ChaCha20, the boot records' CRC-32), and the
// Pico SDK's sleeps and busy waits, which an idle board spends its time in
// (setting an alarm, waiting for its interrupt, then spinning on the
// timer). Each does exactly what the C does, to the same memory, and charges
// the cycles the emulated code took (measured, to within a few per cent), so
// the firmware's simulated time runs as before. A wrong answer can't hide:
// the other end of every one but the CRC is real (Node's TLS, the server's
// signatures). The CRC's isn't: the firmware's and the bootloader's are both
// answered here, so a wrong one would agree with itself; pio-bus.test.ts
// runs with no fast paths at all.
//
// Functions are found by name in the build's ELFs, and a fast path only
// takes a call whose code in flash is the ELF's: a board may run other code
// at the same address (pico_fota_bootloader, or another build in a slot).
import type { RP2040 } from "rp2040js";
import { elfBytes, elfSymbols } from "./elf.ts";

const FLASH_BASE = 0x10000000;
const SRAM_BASE = 0x20000000;
const TIMER_BASE = 0x40054000;
const TIMERAWH = 0x24;
const TIMERAWL = 0x28;
/** How many bytes of a function's code must match the ELF's. */
const MATCH_BYTES = 16;

/** What a fast path needs of the board. */
export interface FastPathBoard {
  readonly mcu: RP2040;
  readonly clock: {
    readonly nanos: number;
    readonly nanosToNextAlarm: number;
    tick(deltaNanos: number): void;
  };
  /** Whether the clock has an alarm (nanosToNextAlarm is 0 without one). */
  readonly hasAlarm: boolean;
  /** Whether the WiFi chip is selected: PIO must step in lockstep with the CPU. */
  readonly busActive: boolean;
}

/**
 * Answers a call to the function at the PC, or returns false to let the
 * emulated code run. Called with the registers at the function's entry;
 * `end` is the simulated time (ns) the run stops at.
 */
export type FastPath = (board: FastPathBoard, end: number) => boolean;

/** Returns from the function: r0 = result, after `cycles` cycles. */
function finish(board: FastPathBoard, cycles: number, result?: number) {
  const { core } = board.mcu;
  if (result !== undefined) {
    core.registers[0] = result >>> 0;
  }
  // As `bx lr`: an exception return if a handler tail-called the function
  core.BXWritePC(core.LR);
  board.clock.tick((cycles * 1e9) / (board.mcu.clocks.sysFreq || 125_000_000));
  return true;
}

/** The bytes at `addr`: a view of flash or SRAM, else a copy. */
function bytesAt(mcu: RP2040, addr: number, length: number) {
  if (addr >= FLASH_BASE && addr + length <= FLASH_BASE + mcu.flash.length) {
    return mcu.flash.subarray(addr - FLASH_BASE, addr - FLASH_BASE + length);
  }
  if (addr >= SRAM_BASE && addr + length <= SRAM_BASE + mcu.sram.length) {
    return mcu.sram.subarray(addr - SRAM_BASE, addr - SRAM_BASE + length);
  }
  const copy = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    copy[i] = mcu.readUint8(addr + i);
  }
  return copy;
}

/** Writes bytes at `addr`. */
function writeBytes(mcu: RP2040, addr: number, bytes: Uint8Array) {
  if (addr >= SRAM_BASE && addr + bytes.length <= SRAM_BASE + mcu.sram.length) {
    mcu.sram.set(bytes, addr - SRAM_BASE);
    return;
  }
  for (let i = 0; i < bytes.length; i++) {
    mcu.writeUint8(addr + i, bytes[i]);
  }
}

/** Little-endian 32-bit words, read and written in place where they're in SRAM. */
function read32(mcu: RP2040, addr: number) {
  const i = addr - SRAM_BASE;
  return i >= 0 && i + 4 <= mcu.sram.length
    ? mcu.sramView.getUint32(i, true)
    : mcu.readUint32(addr);
}

function write32(mcu: RP2040, addr: number, value: number) {
  const i = addr - SRAM_BASE;
  if (i >= 0 && i + 4 <= mcu.sram.length) {
    mcu.sramView.setUint32(i, value, true);
  } else {
    mcu.writeUint32(addr, value);
  }
}

const TWO_32 = 2 ** 32;

/** a * b + c + d, for 32-bit a, b, c, d: [low word, high word]. */
function mulAdd(a: number, b: number, c: number, d: number) {
  const aL = a & 0xffff;
  const aH = a >>> 16;
  const bL = b & 0xffff;
  const bH = b >>> 16;
  const ll = aL * bL;
  const lh = aL * bH;
  const hl = aH * bL;
  const mid = (ll >>> 16) + (lh & 0xffff) + (hl & 0xffff);
  const low = (mid & 0xffff) * 0x10000 + (ll & 0xffff) + c + d; // < 3 * 2^32: exact
  const high = aH * bH + (lh >>> 16) + (hl >>> 16) + (mid >>> 16) + Math.floor(low / TWO_32);
  return [low >>> 0, high >>> 0] as const;
}

/**
 * mbedtls_mpi_core_mla(d, d_len, s, s_len, b): d += s * b, returning the
 * carry out of d. Limb by limb in the C's order, so overlapping d and s
 * come out as they do there.
 */
const mpiCoreMla: FastPath = (board) => {
  const { mcu } = board;
  const r = mcu.core.registers;
  let d = r[0];
  const dLen = r[1];
  let s = r[2];
  const sLen = Math.min(r[3], dLen);
  const b = read32(mcu, mcu.core.SP);
  let c = 0;
  for (let i = 0; i < sLen; i++, d += 4, s += 4) {
    const [low, high] = mulAdd(read32(mcu, s), b, c, read32(mcu, d));
    write32(mcu, d, low);
    c = high;
  }
  const excess = dLen - sLen;
  for (let i = 0; i < excess; i++, d += 4) {
    const sum = read32(mcu, d) + c;
    write32(mcu, d, sum >>> 0);
    c = sum >= TWO_32 ? 1 : 0;
  }
  // Measured: 8 limbs at a time, then one at a time, then the carry
  const cycles = 68 + 281 * Math.floor(sLen / 8) + 55 * (sLen % 8) + 15 * excess;
  return finish(board, cycles, c);
};

/** mbedtls_mpi_core_sub(X, A, B, limbs): X = A - B, returning the borrow. */
const mpiCoreSub: FastPath = (board) => {
  const { mcu } = board;
  const r = mcu.core.registers;
  const [x, a, b, limbs] = [r[0], r[1], r[2], r[3]];
  let c = 0;
  for (let i = 0; i < limbs; i++) {
    const ai = read32(mcu, a + 4 * i);
    const bi = read32(mcu, b + 4 * i);
    const z = ai < c ? 1 : 0;
    const t = (ai - c) >>> 0;
    c = (t < bi ? 1 : 0) + z;
    write32(mcu, x + 4 * i, (t - bi) >>> 0);
  }
  return finish(board, 19 + 19 * limbs, c);
};

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

/** Where mbedtls_sha256_context keeps state[8]: after buffer[64] and total[2]. */
const SHA256_STATE = 64 + 8;
const sha256W = new Uint32Array(64);

/**
 * mbedtls_internal_sha256_process(ctx, data): one SHA-256 compression of a
 * 64-byte block into ctx->state; returns 0.
 */
const sha256Process: FastPath = (board) => {
  const { mcu } = board;
  const r = mcu.core.registers;
  const stateAt = r[0] + SHA256_STATE;
  const block = bytesAt(mcu, r[1], 64);
  const w = sha256W;
  for (let i = 0; i < 16; i++) {
    w[i] =
      (block[4 * i] << 24) | (block[4 * i + 1] << 16) | (block[4 * i + 2] << 8) | block[4 * i + 3];
  }
  for (let i = 16; i < 64; i++) {
    const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
    const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
    w[i] = w[i - 16] + s0 + w[i - 7] + s1;
  }
  const h = Array.from({ length: 8 }, (_, i) => read32(mcu, stateAt + 4 * i));
  let [a, b, c, d, e, f, g, hh] = h;
  for (let i = 0; i < 64; i++) {
    const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
    const ch = (e & f) ^ (~e & g);
    const t1 = (hh + s1 + ch + SHA256_K[i] + w[i]) | 0;
    const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
    const maj = (a & b) ^ (a & c) ^ (b & c);
    const t2 = (s0 + maj) | 0;
    hh = g;
    g = f;
    f = e;
    e = (d + t1) | 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) | 0;
  }
  [a, b, c, d, e, f, g, hh].forEach((v, i) => write32(mcu, stateAt + 4 * i, (h[i] + v) >>> 0));
  return finish(board, 7381, 0);
};

/** One ChaCha20 quarter round on x[a], x[b], x[c], x[d]. */
function quarterRound(x: Uint32Array, a: number, b: number, c: number, d: number) {
  x[a] += x[b];
  x[d] = rotr(x[d] ^ x[a], 16);
  x[c] += x[d];
  x[b] = rotr(x[b] ^ x[c], 20);
  x[a] += x[b];
  x[d] = rotr(x[d] ^ x[a], 24);
  x[c] += x[d];
  x[b] = rotr(x[b] ^ x[c], 25);
}

const chachaState = new Uint32Array(16);

/** chacha20_block(initial_state[16], keystream[64]): one block of keystream. */
const chacha20Block: FastPath = (board) => {
  const { mcu } = board;
  const r = mcu.core.registers;
  const initial = Array.from({ length: 16 }, (_, i) => read32(mcu, r[0] + 4 * i));
  const x = chachaState;
  x.set(initial);
  for (let i = 0; i < 10; i++) {
    quarterRound(x, 0, 4, 8, 12);
    quarterRound(x, 1, 5, 9, 13);
    quarterRound(x, 2, 6, 10, 14);
    quarterRound(x, 3, 7, 11, 15);
    quarterRound(x, 0, 5, 10, 15);
    quarterRound(x, 1, 6, 11, 12);
    quarterRound(x, 2, 7, 8, 13);
    quarterRound(x, 3, 4, 9, 14);
  }
  const out = new Uint8Array(64);
  const view = new DataView(out.buffer);
  for (let i = 0; i < 16; i++) {
    view.setUint32(4 * i, (x[i] + initial[i]) >>> 0, true);
  }
  writeBytes(mcu, r[1], out);
  return finish(board, 2644);
};

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, i) => {
  let crc = i;
  for (let bit = 0; bit < 8; bit++) {
    crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return crc;
});

/** boot::crc32(data, length, crc): zlib's CRC-32, continuing from `crc`. */
const bootCrc32: FastPath = (board) => {
  const { mcu } = board;
  const r = mcu.core.registers;
  const length = r[1];
  const data = bytesAt(mcu, r[0], length);
  let crc = ~r[2];
  for (let i = 0; i < length; i++) {
    crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return finish(board, 15 + 13 * length, ~crc);
};

/**
 * busy_wait_until(t) and sleep_until(t): wait until the timer reaches t,
 * taking interrupts meanwhile (the busy wait ends every sleep). Moves the
 * clock on instead, but no further than its next alarm, so an interrupt
 * still comes when it would, and returns to the same call after it; with
 * one waiting, or while PIO must step, the emulated code runs.
 */
const waitUntil: FastPath = (board, end) => {
  const { mcu, clock } = board;
  const { core } = mcu;
  if (
    board.busActive ||
    core.pendingInterrupts & core.enabledInterrupts ||
    core.pendingNMI ||
    core.pendingPendSV ||
    core.pendingSystick ||
    core.pendingSVCall
  ) {
    return false;
  }
  const r = core.registers;
  const target = r[1] * TWO_32 + r[0];
  const now = timerMicros(mcu);
  if (now >= target) {
    return finish(board, 20);
  }
  // To the microsecond the timer reads `target`, or the next alarm, or the run's end
  const toTarget = (target - now) * 1000 - (clock.nanos % 1000);
  const toAlarm = board.hasAlarm ? clock.nanosToNextAlarm : Infinity;
  clock.tick(Math.max(1, Math.min(toTarget, toAlarm, end - clock.nanos)));
  // The PC stays put: the next step comes back here, or takes the interrupt
  return true;
};

/** The timer, in microseconds since boot. */
function timerMicros(mcu: RP2040) {
  return mcu.readUint32(TIMER_BASE + TIMERAWH) * TWO_32 + mcu.readUint32(TIMER_BASE + TIMERAWL);
}

/**
 * sleep_ms(ms): a tail call to sleep_until(now + ms), as it is in the C, so
 * that coming back to it after an interrupt doesn't start the sleep again.
 * Only while flash holds this ELF's sleep_until() too: sleep_ms()'s own code
 * matching says nothing of where another build put it.
 */
function sleepMs(symbols: Map<string, number>, elf: Uint8Array): FastPath | undefined {
  const at = symbols.get("sleep_until");
  const sleepUntil = at === undefined ? undefined : at & ~1;
  const code = sleepUntil === undefined ? undefined : elfBytes(elf, sleepUntil, MATCH_BYTES);
  if (sleepUntil === undefined || !code) {
    return undefined;
  }
  return (board) => {
    const { mcu } = board;
    const here = bytesAt(mcu, sleepUntil, MATCH_BYTES);
    if (!code.every((byte, i) => byte === here[i])) {
      return false;
    }
    const r = mcu.core.registers;
    const target = Math.min(timerMicros(mcu) + r[0] * 1000, Number.MAX_SAFE_INTEGER);
    r[0] = target >>> 0;
    r[1] = Math.floor(target / TWO_32);
    mcu.core.PC = sleepUntil;
    return true;
  };
}

/**
 * The fast paths, by the name of the function each answers: each made from
 * the ELF and its symbols, for those that need another function.
 */
const FAST_PATHS: Record<
  string,
  (symbols: Map<string, number>, elf: Uint8Array) => FastPath | undefined
> = {
  mbedtls_mpi_core_mla: () => mpiCoreMla,
  mbedtls_mpi_core_sub: () => mpiCoreSub,
  mbedtls_internal_sha256_process: () => sha256Process,
  chacha20_block: () => chacha20Block,
  _ZN4boot5crc32EPKhjm: () => bootCrc32,
  busy_wait_until: () => waitUntil,
  sleep_until: () => waitUntil,
  sleep_ms: sleepMs,
};

interface Entry {
  run: FastPath;
  /** The function's first bytes, as the ELF has them. */
  code: Uint8Array;
}

/**
 * The fast paths for code from a set of ELFs (the firmware's for each slot,
 * the bootloader's), plus any `extra` ones by name (such as the WiFi bus's).
 */
export class FastPaths {
  /** One byte per halfword of flash: 1 where a fast path may start. */
  readonly marks: Uint8Array;
  readonly #entries = new Map<number, Entry[]>();
  /** Entry points whose code was checked, and what each is. */
  #checked = new Map<number, FastPath | null>();

  constructor(
    elfs: Uint8Array[],
    extra: Record<string, FastPath> = {},
    flashBytes = 2 * 1024 * 1024,
  ) {
    this.marks = new Uint8Array(flashBytes / 2);
    const paths = {
      ...FAST_PATHS,
      ...Object.fromEntries(Object.entries(extra).map(([n, p]) => [n, () => p])),
    };
    for (const elf of elfs) {
      const symbols = elfSymbols(elf);
      for (const [name, make] of Object.entries(paths)) {
        const at = symbols.get(name);
        const run = at === undefined ? undefined : make(symbols, elf);
        if (at === undefined || run === undefined) {
          continue;
        }
        const pc = at & ~1;
        const code = elfBytes(elf, pc, MATCH_BYTES);
        const offset = pc - FLASH_BASE;
        if (!code || offset < 0 || offset >= flashBytes) {
          continue;
        }
        this.marks[offset >>> 1] = 1;
        const entries = this.#entries.get(pc) ?? [];
        entries.push({ run, code });
        this.#entries.set(pc, entries);
      }
    }
  }

  /** Forget which code was checked: call when flash changes. */
  flashChanged() {
    this.#checked = new Map();
  }

  /** The fast path for a call to `pc`, if flash there holds its code. */
  at(pc: number, flash: Uint8Array) {
    let path = this.#checked.get(pc);
    if (path === undefined) {
      const offset = pc - FLASH_BASE;
      const here = flash.subarray(offset, offset + MATCH_BYTES);
      const match = this.#entries.get(pc)?.find((e) => e.code.every((byte, i) => byte === here[i]));
      path = match?.run ?? null;
      this.#checked.set(pc, path);
    }
    return path ?? undefined;
  }
}
