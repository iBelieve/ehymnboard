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

#include "signed_image.h"

#include <algorithm>

#include "little_endian.h"

namespace signed_image
{

static constexpr std::array<uint8_t, 8> MAGIC = {'E', 'H', 'B', 'S', 'I', 'G', '1', '\0'};
static constexpr size_t PAGE_BYTES = 256;

static constexpr size_t MAGIC_AT = 0;
static constexpr size_t SLOT_AT = 8;
static constexpr size_t RELEASE_AT = 12;
static constexpr size_t BINARY_BYTES_AT = 16;
static constexpr size_t VERSION_AT = 20;
static constexpr size_t SIGNATURE_AT = TRAILER_BYTES - SIGNATURE_BYTES;
static_assert(VERSION_AT + VERSION_BYTES <= SIGNATURE_AT);

TrailerBytes encode(const Trailer &trailer)
{
    TrailerBytes bytes{};
    std::copy(MAGIC.begin(), MAGIC.end(), bytes.begin() + MAGIC_AT);
    bytes[SLOT_AT] = trailer.slot;
    little_endian::put_u32(bytes.data(), RELEASE_AT, trailer.release);
    little_endian::put_u32(bytes.data(), BINARY_BYTES_AT, trailer.binary_bytes);
    const auto version = trailer.version.substr(0, VERSION_BYTES - 1);
    std::copy(version.begin(), version.end(), bytes.begin() + VERSION_AT);
    std::copy(trailer.signature.begin(), trailer.signature.end(), bytes.begin() + SIGNATURE_AT);
    return bytes;
}

std::optional<Trailer> decode(const uint8_t *bytes)
{
    if (!std::equal(MAGIC.begin(), MAGIC.end(), bytes + MAGIC_AT))
    {
        return std::nullopt;
    }
    const auto *version = bytes + VERSION_AT;
    const auto *version_end = std::find(version, version + VERSION_BYTES, 0);
    // Unterminated, or anything but zeroes between the fields
    if (version_end == version + VERSION_BYTES ||
        !std::all_of(version_end, bytes + SIGNATURE_AT, [](uint8_t b) { return b == 0; }) ||
        !std::all_of(bytes + SLOT_AT + 1, bytes + RELEASE_AT, [](uint8_t b) { return b == 0; }))
    {
        return std::nullopt;
    }
    Trailer trailer;
    trailer.slot = bytes[SLOT_AT];
    trailer.release = little_endian::get_u32(bytes, RELEASE_AT);
    trailer.binary_bytes = little_endian::get_u32(bytes, BINARY_BYTES_AT);
    trailer.version.assign(version, version_end);
    std::copy_n(bytes + SIGNATURE_AT, SIGNATURE_BYTES, trailer.signature.begin());
    return trailer;
}

std::string check(const Trailer &trailer, size_t image_bytes, const Wanted &wanted)
{
    // In 64 bits, as a size_t is 32 on the board and a large length would wrap
    const uint64_t padded = (uint64_t{trailer.binary_bytes} + PAGE_BYTES - 1) / PAGE_BYTES * PAGE_BYTES;
    if (trailer.binary_bytes == 0 || padded + TRAILER_BYTES != image_bytes)
    {
        return "its size doesn't match its trailer";
    }
    if (trailer.slot != wanted.slot)
    {
        return "it's for the other slot";
    }
    if (trailer.version != wanted.version)
    {
        return "it's version " + trailer.version + ", not " + wanted.version;
    }
    if (trailer.release < wanted.min_release)
    {
        return "it's an older release than this firmware";
    }
    return {};
}

} // namespace signed_image
