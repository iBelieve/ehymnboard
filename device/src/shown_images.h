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

// Screens' images packed as pixel runs, as the server sends them (`packed=1`
// on /images/N, web/src/shared/pixel-runs.ts), and what each panel shows,
// kept in that form for partial refresh. A partial update only drives the
// pixels that change, so the controller needs the old image as well as the
// new one, and its RAM is lost when the board cuts the panel's power after
// each update. An 81,600-byte image is mostly long runs of white and black
// pixels, so it packs to a few KB as run lengths. No pico-sdk dependencies,
// so it's unit tested on the host (see test/).

#include <array>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <optional>
#include <vector>

#include "board_messages.h"

// A screen's image: 960 x 680 pixels, 1 bit each
inline constexpr std::size_t IMAGE_BYTES = 81600;

// A packed image somewhere in memory (C++17 has no std::span)
struct PackedImage
{
    const uint8_t *data = nullptr;
    std::size_t size = 0;
};

inline PackedImage packed_image(const std::vector<uint8_t> &bytes)
{
    return {bytes.data(), bytes.size()};
}

// How many bytes unpack_pixel_runs hands its sink at a time, at most
inline constexpr std::size_t UNPACK_CHUNK_BYTES = 512;

// Unpacks a packed image: `packed` holds the lengths of its runs of 1 and 0
// bits (MSB first), alternately and starting with 1 (the first may be 0
// long), each a LEB128 varint. Hands the sink the image in order, a chunk at
// a time, so it never needs a second buffer. False if `packed` isn't exactly
// an image of `size` bytes (the sink may have had some of it by then).
bool unpack_pixel_runs(PackedImage packed, std::size_t size,
                       const std::function<void(const uint8_t *chunk, std::size_t length)> &sink);

// Whether `packed` unpacks to exactly a screen's image
bool is_packed_image(PackedImage packed);

// The packed image on each panel, and how many partial updates it has had
// since its last full one. The images share one buffer of BUDGET_BYTES,
// allocated with the object and kept packed together, so keeping one never
// needs memory the heap may be too fragmented to give.
class ShownImages
{
  public:
    ShownImages();
    // A copy's buffer wouldn't have BUDGET_BYTES reserved, so keeping an
    // image could allocate
    ShownImages(const ShownImages &) = delete;
    ShownImages &operator=(const ShownImages &) = delete;

    // All three packed images together stay under this. With the download
    // buffer (MAX_PACKED_IMAGE_BYTES), it's less than the 81,600-byte image
    // buffer and 20 KB budget it replaced
    static constexpr std::size_t BUDGET_BYTES = 32 * 1024;
    // Partial updates leave a little ghosting behind, so every fifth update
    // of a panel is a full one (Waveshare's manual says to fully refresh
    // after about five partial ones)
    static constexpr int PARTIALS_BEFORE_FULL = 4;

    // The packed image a partial update of `screen` would start from, or
    // nothing if its next update must be a full one: what it shows isn't
    // known (since boot, or it didn't fit the budget), or it's had
    // PARTIALS_BEFORE_FULL partial updates in a row
    // (valid until the next call that changes what's kept)
    std::optional<PackedImage> for_partial(std::size_t screen) const;

    // `screen`'s panel has `packed` loaded, to show next: its old image isn't
    // needed any more (the panel has it too). Keeps a copy of the new one if
    // it fits the budget beside the others. If the update then fails,
    // forget(screen).
    void loaded(std::size_t screen, PackedImage packed);

    // `screen` drew the image it had loaded, with a partial update or a full
    // one: counts toward its next full update
    void drawn(std::size_t screen, bool partial);

    // Forgets every panel's image, freeing their room: partial refresh was
    // turned off, so the next update of each is a full one
    void forget();

    // Forgets what `screen` shows, freeing its room: an update of it failed
    // partway, so the panel may show neither image and its next update must
    // be a full one
    void forget(std::size_t screen);

    // How much the packed images take
    std::size_t packed_bytes() const;

  private:
    struct Shown
    {
        bool kept = false;
        // Where in storage_ its image is
        std::size_t offset = 0;
        std::size_t size = 0;
        int partials = 0;
    };
    // Frees `screen`'s image, moving those after it down
    void drop(std::size_t screen);

    std::array<Shown, SCREEN_COUNT> screens_;
    // The kept images, one after another; its capacity is BUDGET_BYTES
    std::vector<uint8_t> storage_;
};
