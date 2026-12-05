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

// A firmware image as the server hands it to boards: the firmware's binary,
// padded to whole flash pages, then a 256-byte trailer saying what it is,
// signed with the release key (cmake/ota_image.py `sign`). A board installs
// only an image whose signature checks out with the public key it was built
// with, for the slot it's going into, of the version it asked for, and of a
// release no older than its own. Checking the trailer is hardware
// independent, so it's unit tested on the host; the signature is checked
// with mbedTLS (ota_slots.cpp).

#include <array>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>

namespace signed_image
{

constexpr size_t TRAILER_BYTES = 256;
// ECDSA P-256's r and s, 32 bytes each, big-endian
constexpr size_t SIGNATURE_BYTES = 64;
// The signature covers the image up to here from its end: all but itself
constexpr size_t SIGNED_FROM_END = SIGNATURE_BYTES;
// As firmware_version.cmake caps versions at 47 characters
constexpr size_t VERSION_BYTES = 48;

using Signature = std::array<uint8_t, SIGNATURE_BYTES>;

struct Trailer
{
    // 0 for slot A, 1 for B
    uint8_t slot = 0;
    // When the firmware's commit was made (seconds since 1970): later
    // releases have higher numbers
    uint32_t release = 0;
    // The binary's length, before the trailer and any padding
    uint32_t binary_bytes = 0;
    std::string version;
    Signature signature{};

    bool operator==(const Trailer &other) const
    {
        return slot == other.slot && release == other.release && binary_bytes == other.binary_bytes &&
               version == other.version && signature == other.signature;
    }
};

using TrailerBytes = std::array<uint8_t, TRAILER_BYTES>;

TrailerBytes encode(const Trailer &trailer);
// Nothing if it isn't a trailer of this format
std::optional<Trailer> decode(const uint8_t *bytes);

// What the board wants of an image of `image_bytes` (trailer included)
struct Wanted
{
    uint8_t slot = 0;
    std::string version;
    // The running firmware's release: an older one is refused
    uint32_t min_release = 0;
};

// Why an image with this trailer can't be installed, or empty if it can be
// once its signature's checked
std::string check(const Trailer &trailer, size_t image_bytes, const Wanted &wanted);

} // namespace signed_image
