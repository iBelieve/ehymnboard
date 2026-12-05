/*
 * eHymnBoard device firmware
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
#pragma once

// 32-bit little-endian numbers in byte records (the board config's, the OTA
// image trailer's)

#include <cstddef>
#include <cstdint>

namespace little_endian
{

inline void put_u32(uint8_t *bytes, size_t at, uint32_t value)
{
    for (size_t i = 0; i < 4; i++)
    {
        bytes[at + i] = static_cast<uint8_t>(value >> (8 * i));
    }
}

inline uint32_t get_u32(const uint8_t *bytes, size_t at)
{
    uint32_t value = 0;
    for (size_t i = 0; i < 4; i++)
    {
        value |= static_cast<uint32_t>(bytes[at + i]) << (8 * i);
    }
    return value;
}

} // namespace little_endian
