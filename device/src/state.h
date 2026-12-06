/*
 * eHymnBoard device firmware
 * Copyright (C) 2025-2026  Michael Spencer <sonrisesoftware@gmail.com>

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

#include <array>
#include <cstddef>
#include <cstdint>
#include <string>

inline constexpr auto SAVED_STATE_MAGIC = 0x0123456789ABCDEF;
inline constexpr uint16_t STATE_VERSION = 2;

// Firmware versions come from and are capped at 47 characters by
// cmake/firmware_version.cmake
inline constexpr std::size_t OTA_VERSION_SIZE = 48; // 47 + 1 for null terminator

// The first STATE_VERSION with the OTA fields, which stay where they are in
// every later version too
inline constexpr uint16_t OTA_STATE_SINCE_VERSION = 2;

// Example Etag: 2e16e58b5d7ca51f8e5972e3de922816bab545bf
struct SavedState
{
    uint64_t magic = SAVED_STATE_MAGIC;
    uint16_t version = STATE_VERSION;

    // Firmware from before the A/B bootloader keeps its OTA notes here (the
    // version being installed, and one that was rolled back). This firmware
    // keeps its own in the boot record (see update_notes.h), but carries
    // these over unchanged: if pico_fota_bootloader rolls it back, the older
    // firmware reads them to reject it. They come first and never move, so
    // firmware on either side of a STATE_VERSION change can read them (see
    // reset()).
    char ota_attempted_version[OTA_VERSION_SIZE] = {};
    char ota_rejected_version[OTA_VERSION_SIZE] = {};

    int write_count = 0;
    char etag1[41] = {}; // 40 + 1 for null terminator
    char etag2[41] = {}; // 40 + 1 for null terminator
    char etag3[41] = {}; // 40 + 1 for null terminator

    SavedState() : write_count(1)
    {
    }

    // The state after a screen update, keeping the OTA fields. Etags must be
    // at most 40 characters (a SHA-1 hex digest). Defined in saved_state.cpp,
    // which has no flash access, so it's unit tested on the host.
    SavedState(const SavedState *prev_state, const std::string &etag1, const std::string &etag2,
               const std::string &etag3);

    // A fresh state to replace this one when it has the wrong version,
    // keeping the OTA fields if its layout has them
    SavedState reset() const;

    std::string attempted_version() const;
    std::string rejected_version() const;

    // The three etag fields, each read no further than its buffer (flash
    // contents aren't trusted to be terminated)
    std::array<std::string, 3> etags() const;

    void save();

    bool is_valid() const
    {
        return magic == SAVED_STATE_MAGIC;
    }

    bool is_wrong_version() const
    {
        return version != STATE_VERSION;
    }

    static SavedState initial()
    {
        return SavedState();
    }
};

// What a panel that failed to draw an image is saved as (in its etag field,
// in place of the etag it shows): "!" and the start of that image's etag.
// What the panel shows is unknown, and it isn't tried again until the server
// wants another image for it, or a redraw, a reboot included (an etag never
// has a '!'). Firmware without this reads it as an etag the server never
// wants, so it draws the panel, as it would anyway.
inline constexpr char GAVE_UP_MARK = '!';

// The start of `etag` kept for a panel that failed to draw it (see
// GAVE_UP_MARK), or "" if `etag` is
std::string gave_up_on(const std::string &etag);

// Whether `wanted` is the image a panel failed to draw, `gave_up` (from
// gave_up_on, "" for none)
bool is_gave_up(const std::string &gave_up, const std::string &wanted);

// A screen's saved etag field: `gave_up` marked if there is one, else `shown`
std::string saved_etag(const std::string &shown, const std::string &gave_up);

// Splits a saved etag field back into what the panel shows and the image it
// failed to draw: one of them is ""
void load_saved_etag(const std::string &saved, std::string &shown, std::string &gave_up);

extern const SavedState *flash_saved_state;
