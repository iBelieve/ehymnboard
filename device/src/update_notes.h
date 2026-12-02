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

// What the firmware keeps about its updates, in the boot record's notes (see
// boot_control.h), so each step of an update is one record write: a power cut
// leaves either the step before it or the step after, never half of each.
// Hardware independent, so it's unit tested on the host.

#include <cstddef>
#include <optional>
#include <string>

#include "boot_control.h"

namespace update_notes
{

// Versions come from and are capped at 47 characters by
// cmake/firmware_version.cmake
constexpr size_t VERSION_BYTES = 48;

struct Notes
{
    // The version installed and not yet committed, so a rollback knows
    // which one failed
    std::string attempted;
    // Whether the attempted version's trial got its socket to the server
    // live. A trial that never did may have failed only for an outage.
    bool reached_server = false;
    // A version that was rolled back: not installed again until the server
    // offers another
    std::string rejected;
    // A version rolled back without its trial reaching the server, which
    // gets one more try before it's rejected
    std::string retried;

    bool operator==(const Notes &other) const;
};

// The notes in a record; none without one
Notes read(const std::optional<boot::Record> &record);
// `record` with these notes
boot::Record with(boot::Record record, const Notes &notes);

// Installs `version`, written to `slot`, on trial
boot::Record installing(const std::optional<boot::Record> &current, uint8_t slot, boot::Image image,
                        const std::string &version);

// The firmware on trial in `slot` got its socket live. Nothing if it isn't
// on trial or the notes say so already.
std::optional<boot::Record> reached_server(const std::optional<boot::Record> &current, uint8_t slot);

// The firmware on trial in `slot` knows it's broken (see boot::abandoned())
std::optional<boot::Record> abandoned(const std::optional<boot::Record> &current, uint8_t slot);

// The firmware `version` in `slot` (whose image is `image`) works: it's
// committed, and the notes on its update are done with. Nothing if that
// changes nothing.
std::optional<boot::Record> committed(const std::optional<boot::Record> &current, uint8_t slot, boot::Image image,
                                      const std::string &version);

struct Rollback
{
    // The version that failed; empty if no update was being tried (the
    // bootloader went back because the confirmed image went bad)
    std::string version;
    // Whether it's rejected now, or gets one more try
    bool rejected = false;
    // What to write: the rollback dealt with, in one record
    boot::Record record;
};

// What the firmware in `slot`, which the bootloader went back to, makes of
// it. Nothing if the bootloader didn't go back to it.
std::optional<Rollback> rollback(const std::optional<boot::Record> &current, uint8_t slot);

// The rejection of `version` is forgotten, as the board couldn't get online
// after its rollback either: the network was down, not the update broken.
// Nothing if it isn't the rejected version.
std::optional<boot::Record> rejection_forgotten(const std::optional<boot::Record> &current, const std::string &version);

} // namespace update_notes
