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

#include "update_notes.h"

#include <algorithm>
#include <cstdint>

namespace update_notes
{

// The notes' layout in the record. Notes of any other format (or none, all
// zeros) read as empty. Later firmware must keep these fields where they are
// (adding any new ones after them): an update that reads its installer's
// notes as empty can't tell they were about it, and rewrites them without the
// attempt, so if it then fails after reaching the server, the firmware it
// rolls back to installs it again, over and over.
static constexpr uint8_t FORMAT = 1;
static constexpr uint8_t FLAG_REACHED_SERVER = 0x01;

static constexpr size_t FORMAT_AT = 0;
static constexpr size_t FLAGS_AT = 1;
static constexpr size_t ATTEMPTED_AT = 2;
static constexpr size_t REJECTED_AT = ATTEMPTED_AT + VERSION_BYTES;
static constexpr size_t RETRIED_AT = REJECTED_AT + VERSION_BYTES;
static_assert(RETRIED_AT + VERSION_BYTES <= boot::NOTES_BYTES);

using Bytes = std::array<uint8_t, boot::NOTES_BYTES>;

bool Notes::operator==(const Notes &other) const
{
    return attempted == other.attempted && reached_server == other.reached_server && rejected == other.rejected &&
           retried == other.retried;
}

static void put_version(Bytes &bytes, size_t at, const std::string &version)
{
    const size_t length = std::min(version.length(), VERSION_BYTES - 1);
    std::copy_n(version.begin(), length, bytes.begin() + static_cast<std::ptrdiff_t>(at));
}

// Flash contents aren't trusted to be terminated, so this stops a byte short
static std::string get_version(const Bytes &bytes, size_t at)
{
    const auto *start = bytes.data() + at;
    const auto *end = std::find(start, start + VERSION_BYTES - 1, uint8_t{0});
    return {start, end};
}

Notes read(const std::optional<boot::Record> &record)
{
    if (!record || record->notes[FORMAT_AT] != FORMAT)
    {
        return {};
    }
    const Bytes &bytes = record->notes;
    Notes notes;
    notes.attempted = get_version(bytes, ATTEMPTED_AT);
    notes.reached_server = (bytes[FLAGS_AT] & FLAG_REACHED_SERVER) != 0;
    notes.rejected = get_version(bytes, REJECTED_AT);
    notes.retried = get_version(bytes, RETRIED_AT);
    return notes;
}

boot::Record with(boot::Record record, const Notes &notes)
{
    Bytes bytes{};
    bytes[FORMAT_AT] = FORMAT;
    bytes[FLAGS_AT] = notes.reached_server ? FLAG_REACHED_SERVER : 0;
    put_version(bytes, ATTEMPTED_AT, notes.attempted);
    put_version(bytes, REJECTED_AT, notes.rejected);
    put_version(bytes, RETRIED_AT, notes.retried);
    record.notes = bytes;
    return record;
}

boot::Record installing(const std::optional<boot::Record> &current, uint8_t slot, boot::Image image,
                        const std::string &version)
{
    Notes notes = read(current);
    notes.attempted = version;
    notes.reached_server = false;
    // A retry is only for the version it was granted to
    if (notes.retried != version)
    {
        notes.retried.clear();
    }
    return with(boot::installing(current, slot, image), notes);
}

std::optional<boot::Record> reached_server(const std::optional<boot::Record> &current, uint8_t slot)
{
    Notes notes = read(current);
    if (!current || !boot::on_trial(current, slot) || notes.reached_server)
    {
        return std::nullopt;
    }
    notes.reached_server = true;
    return with(*current, notes);
}

std::optional<boot::Record> abandoned(const std::optional<boot::Record> &current, uint8_t slot)
{
    const auto record = boot::abandoned(current, slot);
    if (!record)
    {
        return std::nullopt;
    }
    // It only gives up once its socket is live (see ota.cpp)
    Notes notes = read(current);
    notes.reached_server = true;
    return with(*record, notes);
}

std::optional<boot::Record> committed(const std::optional<boot::Record> &current, uint8_t slot, boot::Image image,
                                      const std::string &version)
{
    const auto record = boot::committed(current, slot, image);
    const Notes notes = read(current);
    Notes done = notes;
    // Only what's about this version: firmware that was rolled back to
    // commits too, and mustn't take away a retry it granted another
    if (done.attempted == version)
    {
        done.attempted.clear();
        done.reached_server = false;
    }
    if (done.rejected == version)
    {
        done.rejected.clear();
    }
    if (done.retried == version)
    {
        done.retried.clear();
    }

    if (!record)
    {
        // Already committed
        return !current || done == notes ? std::nullopt : std::optional(with(*current, done));
    }
    return with(*record, done);
}

std::optional<Rollback> rollback(const std::optional<boot::Record> &current, uint8_t slot)
{
    const auto record = boot::rollback_forgotten(current, slot);
    if (!record)
    {
        return std::nullopt;
    }

    Notes notes = read(current);
    Rollback result;
    result.version = notes.attempted;
    if (!notes.attempted.empty())
    {
        // Rejected if it failed while it could reach the server, or failed
        // its retry; otherwise the failure may have been only an outage
        result.rejected = notes.reached_server || notes.retried == notes.attempted;
        if (result.rejected)
        {
            notes.rejected = notes.attempted;
            notes.retried.clear();
        }
        else
        {
            notes.retried = notes.attempted;
        }
    }
    notes.attempted.clear();
    notes.reached_server = false;
    result.record = with(*record, notes);
    return result;
}

std::optional<boot::Record> rejection_forgotten(const std::optional<boot::Record> &current, const std::string &version)
{
    Notes notes = read(current);
    if (!current || version.empty() || notes.rejected != version)
    {
        return std::nullopt;
    }
    notes.rejected.clear();
    return with(*current, notes);
}

} // namespace update_notes
