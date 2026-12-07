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

interface Section {
  type: number;
  addr: number;
  offset: number;
  size: number;
  link: number;
  entsize: number;
}

// The section headers of a 32-bit little-endian ELF.
function elfSections(elf: Uint8Array): Section[] {
  const v = new DataView(elf.buffer, elf.byteOffset, elf.byteLength);
  if (v.getUint32(0) !== 0x7f454c46 || elf[4] !== 1 || elf[5] !== 1) {
    throw new Error("not a 32-bit little-endian ELF");
  }
  const shoff = v.getUint32(0x20, true);
  const shentsize = v.getUint16(0x2e, true);
  const shnum = v.getUint16(0x30, true);
  return Array.from({ length: shnum }, (_, i) => {
    const o = shoff + i * shentsize;
    return {
      type: v.getUint32(o + 4, true),
      addr: v.getUint32(o + 12, true),
      offset: v.getUint32(o + 16, true),
      size: v.getUint32(o + 20, true),
      link: v.getUint32(o + 24, true),
      entsize: v.getUint32(o + 36, true),
    };
  });
}

const SHT_PROGBITS = 1;

/**
 * The `length` bytes the ELF loads at `addr` (from the section that holds
 * them), or undefined if no section holds them all.
 */
export function elfBytes(elf: Uint8Array, addr: number, length: number) {
  const section = elfSections(elf).find(
    (s) => s.type === SHT_PROGBITS && s.addr <= addr && addr + length <= s.addr + s.size,
  );
  const start = section && section.offset + addr - section.addr;
  return start === undefined ? undefined : elf.subarray(start, start + length);
}

// Reads function addresses from a 32-bit little-endian ELF's symbol table.
export function elfSymbols(elf: Uint8Array): Map<string, number> {
  const v = new DataView(elf.buffer, elf.byteOffset, elf.byteLength);
  const sections = elfSections(elf);
  const SHT_SYMTAB = 2;
  const symbols = new Map<string, number>();
  for (const s of sections) {
    if (s.type !== SHT_SYMTAB) {
      continue;
    }
    const strtab = sections[s.link];
    for (let o = s.offset; o < s.offset + s.size; o += s.entsize) {
      const nameOff = v.getUint32(o, true);
      const value = v.getUint32(o + 4, true);
      let end = strtab.offset + nameOff;
      while (elf[end] !== 0) {
        end++;
      }
      const name = new TextDecoder().decode(elf.subarray(strtab.offset + nameOff, end));
      if (name) {
        symbols.set(name, value);
      }
    }
  }
  return symbols;
}
