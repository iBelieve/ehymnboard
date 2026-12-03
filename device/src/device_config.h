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

// A board's own settings, kept in flash so one firmware image fits every
// board: the WiFi networks it may join, the server it talks to and its
// secret. Written over USB (see config_console.h) and read at boot. The
// record and its edits are hardware independent, so they're unit tested on
// the host; config_store.h keeps it in flash.

#include <array>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <vector>

namespace device_config
{

constexpr size_t MAX_NETWORKS = 4;
// 802.11 SSIDs are at most 32 bytes
constexpr size_t MAX_SSID = 32;
// A WPA2 passphrase is 8 to 63 characters, or a 64-character hex key
constexpr size_t MIN_PASSPHRASE = 8;
constexpr size_t MAX_PASSPHRASE = 64;
// A DNS name of two or more labels, without a trailing dot, and each label
constexpr size_t MAX_HOST = 253;
constexpr size_t MAX_LABEL = 63;
constexpr size_t SECRET_BYTES = 32;

// A record in flash: four flash pages, ending in a CRC-32 of the rest. Its
// sector holds four, written in turn (see plan_save()).
constexpr size_t RECORD_BYTES = 1024;
constexpr size_t SECTOR_BYTES = 4096;
constexpr size_t SLOTS = SECTOR_BYTES / RECORD_BYTES;
using RecordBytes = std::array<uint8_t, RECORD_BYTES>;

struct Network
{
    std::string ssid;
    std::string passphrase;

    bool operator==(const Network &other) const
    {
        return ssid == other.ssid && passphrase == other.passphrase;
    }
};

using Secret = std::array<uint8_t, SECRET_BYTES>;

struct Config
{
    // In the order they were added
    std::vector<Network> networks;
    // The server's host name; empty for the build's default
    std::string host;
    std::optional<Secret> secret;

    bool operator==(const Config &other) const
    {
        return networks == other.networks && host == other.host && secret == other.secret;
    }
    bool operator!=(const Config &other) const
    {
        return !(*this == other);
    }
};

// `seq` numbers the saves, so the newest record in the sector wins
RecordBytes encode(const Config &config, uint32_t seq);

struct Decoded
{
    Config config;
    uint32_t seq = 0;
    // Whether `config` is all the record holds: nothing left out, and no
    // later format's fields
    bool exact = false;
};

// Nothing if `bytes` (RECORD_BYTES of them) isn't a whole record, such as
// erased flash or a write a power cut tore. Reads records of later formats
// too (they keep this one's fields where they are), so a board rolled back
// to older firmware keeps its settings, and leaves out a network or host
// this firmware wouldn't take rather than the whole record.
std::optional<Decoded> decode(const uint8_t *bytes);

// The sector's newest whole record, and its slot
struct Found
{
    Decoded decoded;
    size_t slot = 0;
};
std::optional<Found> newest(const uint8_t *sector);

// How to save a config into the sector (SECTOR_BYTES at `sector`): into the
// first erased slot after the newest record, so a power cut part way through
// leaves the newest record whole. Only when there's none is the sector erased
// first, and the record written into the first slot. Nothing if the newest
// record holds just this config already, or there's none and it's empty.
struct Write
{
    bool erase_first = false;
    size_t slot = 0;
    RecordBytes record{};
};
std::optional<Write> plan_save(const uint8_t *sector, const Config &config);

// Why an edit was refused; empty if it was made
using Refusal = std::string;

// Adds a network, or changes the passphrase of one already there
Refusal add_network(Config &config, const std::string &ssid, const std::string &passphrase);
// Removes a network, unless it's the last: a board left with none couldn't
// get online to be told otherwise
Refusal remove_network(Config &config, const std::string &ssid);
// An empty host goes back to the build's default
Refusal set_host(Config &config, const std::string &host);
// From 64 hex digits
Refusal set_secret(Config &config, const std::string &hex);
// In 64 hex digits, lower case
std::string secret_hex(const Secret &secret);

// What a board's config becomes at boot, or nothing if it stays as it is:
// with the build's networks (`build_networks`) if it has none of its own,
// so a later firmware built without networks keeps them, and with
// `new_secret` if it has no secret, to enroll with the server (see
// web/src/worker/boards.ts). It takes the build's networks only if it takes
// every one (at most MAX_NETWORKS, each one add_network() takes): otherwise
// it keeps none, and joins the build's as a board with none does
std::optional<Config> seeded(const Config &config, const std::vector<Network> &build_networks,
                             const Secret &new_secret);

} // namespace device_config
