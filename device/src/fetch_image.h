/*
 * eHymnBoard device firmware
 * Copyright (C) 2025  Michael Spencer <sonrisesoftware@gmail.com>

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

#include <cstddef>
#include <cstdint>
#include <string>

#include "lwip/apps/http_client.h"
#include "pico/stdlib.h"
#include "shown_images.h"

enum class FetchImageResult : uint8_t
{
    NEW_IMAGE,
    NO_CHANGE,
    ERROR,
};

// The most a screen's image may take packed. The busiest text found packs to
// under 28 KB (web/test/pixel-runs.test.ts), and the admin refuses lines
// whose screen would pack to more than this (BOARD_MAX_PACKED_BYTES in
// web/src/shared/pixel-runs.ts). The buffer for it is allocated once, at boot
// (see fetch_image.cpp)
inline constexpr std::size_t MAX_PACKED_IMAGE_BYTES = 32 * 1024;

// Downloads a screen's image, packed as pixel runs (see shown_images.h),
// unless `etag` is current (a 304). A redraw (`redraw`, see "redraw" in
// board_messages.h) asks for it even then. A new image is only NEW_IMAGE once
// it's checked to unpack to exactly a screen; then fetched_image() has it
// until the next call.
FetchImageResult fetch_image(int image, std::string &etag, bool redraw);

// The image the last fetch_image() downloaded: only an image if that call
// answered NEW_IMAGE, and only until the next call, which empties it first
PackedImage fetched_image();
