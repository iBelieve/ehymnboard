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

// The firmware's side of A/B updates (see boot_control.h): it runs from slot A
// or B, downloads an update into the other slot, and asks the bootloader to
// try it. Under pico_fota_bootloader it does no updates, only moves the board
// to the A/B bootloader once it has proven itself (see bootloader_install.h).

#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>

// The slot this firmware is linked for and runs from: 0 is A, 1 is B
uint8_t running_slot();

// What the server calls a slot in the image URL: "a" or "b"
const char *slot_name(uint8_t slot);

// The slot an update goes into
uint8_t update_slot();

// The largest image (with its trailer) a slot holds
size_t slot_capacity();

// Whether this boot runs newly installed firmware that hasn't committed yet
bool after_firmware_update();

// Whether the A/B bootloader started this firmware, so it can install updates
bool can_install_updates();

// This firmware, `version`, works: tells the bootloader to keep it, and
// closes the notes on its update. Under pico_fota_bootloader, also installs
// the A/B bootloader (from slot A). Writes flash only when something
// changes; safe to call again.
void commit_running_firmware(const std::string &version);

// The version a rollback left rejected (see update_notes.h); none before the
// A/B bootloader
std::string rejected_version();

struct RollbackSeen
{
    // The version that failed; empty if no update was being tried
    std::string version;
    // Whether it's rejected, or gets one more try
    bool rejected = false;
};
// If the bootloader went back to this firmware after another failed: deals
// with it, in one record write, and says what failed. Only on the A/B
// bootloader (firmware from before it handles pico_fota_bootloader's).
std::optional<RollbackSeen> handle_rollback();

// Firmware on trial got its socket live, so an outage can't be what fails
// it. Writes flash once per update.
void note_reached_server();

// This firmware, on trial, is broken: on the next boot the bootloader goes
// back to the other slot at once (pico_fota_bootloader does on any reboot)
void abandon_update();

// The board couldn't get online after the rollback of `version` either:
// forgets that it's rejected. Whether it was.
bool forget_rejection(const std::string &version);

// Starts an update: the update slot is erased ahead of the writes as they come
void begin_update();
// Writes `length` bytes (whole 256-byte pages) at `offset` in the update slot
bool write_update(const uint8_t *data, size_t offset, size_t length);
struct UpdateCheck
{
    // Why the image can't be installed, or empty if it can
    std::string refusal;
    // Why the check itself failed (mbedTLS ran out of memory), so it's worth
    // checking again later, or empty
    std::string failure;
};
// Whether the first `size` bytes written can be installed as `version`: a
// signed image (signed_image.h) for the update slot, of that version, no
// older a release than this firmware, signed with the release key
UpdateCheck check_update(size_t size, const std::string &version);
// Whether the written image was linked to run from the slot it's in
bool update_runs_in_its_slot();
// After an update that won't be installed (its download failed, or its check
// did): erases the start of the update slot, if anything was written there,
// so the bootloader can never start what was. Images aren't encrypted, so it
// could be anyone's code, and the bootloader checks only a CRC, or for a slot
// the boot record doesn't describe, that it looks like firmware.
void discard_update();
// Tells the bootloader to try the update, `version`, on the next boot, and
// reboots
[[noreturn]] void install_update(size_t size, const std::string &version);
