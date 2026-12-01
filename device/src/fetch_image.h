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
#include <vector>

#include "lwip/apps/http_client.h"
#include "pico/stdlib.h"

enum class FetchImageResult : uint8_t
{
    NEW_IMAGE,
    NO_CHANGE,
    ERROR,
};

// The most a screen's image may take packed. The busiest screens the server's
// rasterizer draws take under 30 KB (web/test/pixel-runs.test.ts); this
// leaves room beside the images kept for partial refresh and TLS's peak
inline constexpr std::size_t MAX_PACKED_IMAGE_BYTES = 48 * 1024;

// Downloads a screen's image, packed as pixel runs (see shown_images.h),
// into `packed`, unless `etag` is current (a 304). A redraw (`redraw`, see
// "redraw" in board_messages.h) asks for it even then. A new image is only
// NEW_IMAGE once it's checked to unpack to exactly a screen.
FetchImageResult fetch_image(int image, std::string &etag, bool redraw, std::vector<uint8_t> &packed);
