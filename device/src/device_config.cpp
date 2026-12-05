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

#include "device_config.h"

#include <algorithm>
#include <string_view>

#include "boot_control.h"
#include "little_endian.h"

namespace device_config
{

// The record's layout. A later format may only add fields, in the bytes this
// one leaves zero (and FLAGS' other bits), so older firmware can still read
// it: A/B updates roll back.
static constexpr uint32_t MAGIC = 0x31434845; // "EHC1"
static constexpr uint8_t FORMAT = 1;
static constexpr uint8_t FLAG_SECRET = 0x01;

static constexpr size_t MAGIC_AT = 0;
static constexpr size_t FORMAT_AT = 4;
static constexpr size_t COUNT_AT = 5;
static constexpr size_t FLAGS_AT = 6;
static constexpr size_t SEQ_AT = 8;
static constexpr size_t NETWORKS_AT = 12;
// Each string field has room for its terminator
static constexpr size_t SSID_FIELD = MAX_SSID + 1;
static constexpr size_t PASSPHRASE_FIELD = MAX_PASSPHRASE + 1;
static constexpr size_t NETWORK_FIELD = SSID_FIELD + PASSPHRASE_FIELD;
static constexpr size_t HOST_AT = NETWORKS_AT + MAX_NETWORKS * NETWORK_FIELD;
static constexpr size_t HOST_FIELD = MAX_HOST + 1;
static constexpr size_t SECRET_AT = HOST_AT + HOST_FIELD;
static constexpr size_t CRC_AT = RECORD_BYTES - 4;
static_assert(SECRET_AT + SECRET_BYTES <= CRC_AT);
static_assert(SECTOR_BYTES % RECORD_BYTES == 0);

static void put_string(RecordBytes &bytes, size_t at, const std::string &value)
{
    std::copy(value.begin(), value.end(), bytes.begin() + static_cast<std::ptrdiff_t>(at));
}

// A field's string, or nothing if it isn't terminated within the field
static std::optional<std::string> get_string(const uint8_t *bytes, size_t at, size_t field)
{
    const auto *start = bytes + at;
    const auto *end = std::find(start, start + field, 0);
    if (end == start + field)
    {
        return std::nullopt;
    }
    return std::string(start, end);
}

static bool is_hex(char c)
{
    return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}

static uint8_t hex_value(char c)
{
    if (c >= '0' && c <= '9')
    {
        return static_cast<uint8_t>(c - '0');
    }
    if (c >= 'a' && c <= 'f')
    {
        return static_cast<uint8_t>(c - 'a' + 10);
    }
    return static_cast<uint8_t>(c - 'A' + 10);
}

static Refusal check_ssid(const std::string &ssid)
{
    if (ssid.empty() || ssid.length() > MAX_SSID)
    {
        return "an SSID is 1 to 32 bytes";
    }
    // Nor anything a terminal's Backspace or a stray CR could leave behind
    if (std::any_of(ssid.begin(), ssid.end(), [](char c) { return static_cast<unsigned char>(c) < 0x20 || c == 0x7F; }))
    {
        return "an SSID can't hold control characters";
    }
    return {};
}

static Refusal check_passphrase(const std::string &passphrase)
{
    if (passphrase.length() == MAX_PASSPHRASE)
    {
        if (!std::all_of(passphrase.begin(), passphrase.end(), is_hex))
        {
            return "a 64-character passphrase must be a hex key";
        }
        return {};
    }
    if (passphrase.length() < MIN_PASSPHRASE || passphrase.length() > MAX_PASSPHRASE - 1)
    {
        return "a passphrase is 8 to 63 characters";
    }
    if (!std::all_of(passphrase.begin(), passphrase.end(), [](char c) { return c >= 0x20 && c <= 0x7E; }))
    {
        return "a passphrase is printable ASCII";
    }
    return {};
}

static bool is_label_char(char c)
{
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-';
}

static bool is_label(const std::string &label)
{
    return !label.empty() && label.length() <= MAX_LABEL && label.front() != '-' && label.back() != '-' &&
           std::all_of(label.begin(), label.end(), is_label_char);
}

// A DNS name: dot-separated labels of letters, digits and inner hyphens. At
// least two, so a typo of `server default` isn't taken for a host.
static Refusal check_host(const std::string &host)
{
    if (host.length() > MAX_HOST)
    {
        return "a host name is at most 253 characters";
    }
    size_t start = 0;
    while (true)
    {
        const size_t dot = std::min(host.find('.', start), host.length());
        if (!is_label(host.substr(start, dot - start)))
        {
            return "a host name is labels of letters, digits and inner hyphens, between dots";
        }
        if (dot == host.length())
        {
            break;
        }
        start = dot + 1;
    }
    if (start == 0)
    {
        return "a host name has a dot: `server default` for the build's server";
    }
    return {};
}

static std::vector<Network>::iterator find_network(Config &config, const std::string &ssid)
{
    return std::find_if(config.networks.begin(), config.networks.end(),
                        [&ssid](const Network &network) { return network.ssid == ssid; });
}

// Into `bytes` in place, so a save needs no second 1 KB copy on the stack
static void encode_into(RecordBytes &bytes, const Config &config, uint32_t seq)
{
    bytes.fill(0);
    little_endian::put_u32(bytes.data(), MAGIC_AT, MAGIC);
    bytes[FORMAT_AT] = FORMAT;
    bytes[COUNT_AT] = static_cast<uint8_t>(std::min(config.networks.size(), MAX_NETWORKS));
    bytes[FLAGS_AT] = config.secret ? FLAG_SECRET : 0;
    little_endian::put_u32(bytes.data(), SEQ_AT, seq);
    for (size_t i = 0; i < bytes[COUNT_AT]; i++)
    {
        const auto at = NETWORKS_AT + i * NETWORK_FIELD;
        put_string(bytes, at, config.networks[i].ssid.substr(0, MAX_SSID));
        put_string(bytes, at + SSID_FIELD, config.networks[i].passphrase.substr(0, MAX_PASSPHRASE));
    }
    put_string(bytes, HOST_AT, config.host.substr(0, MAX_HOST));
    if (config.secret)
    {
        std::copy(config.secret->begin(), config.secret->end(), bytes.begin() + SECRET_AT);
    }
    little_endian::put_u32(bytes.data(), CRC_AT, boot::crc32(bytes.data(), CRC_AT));
}

RecordBytes encode(const Config &config, uint32_t seq)
{
    RecordBytes bytes;
    encode_into(bytes, config, seq);
    return bytes;
}

static std::optional<Network> decode_network(const uint8_t *bytes, size_t at)
{
    auto ssid = get_string(bytes, at, SSID_FIELD);
    auto passphrase = get_string(bytes, at + SSID_FIELD, PASSPHRASE_FIELD);
    if (!ssid || !passphrase || !check_ssid(*ssid).empty() || !check_passphrase(*passphrase).empty())
    {
        return std::nullopt;
    }
    return Network{*ssid, *passphrase};
}

std::optional<Decoded> decode(const uint8_t *bytes)
{
    if (little_endian::get_u32(bytes, MAGIC_AT) != MAGIC || bytes[FORMAT_AT] < FORMAT ||
        little_endian::get_u32(bytes, CRC_AT) != boot::crc32(bytes, CRC_AT))
    {
        return std::nullopt;
    }

    Decoded decoded{
        {}, little_endian::get_u32(bytes, SEQ_AT), bytes[FORMAT_AT] == FORMAT && bytes[COUNT_AT] <= MAX_NETWORKS};
    auto &config = decoded.config;
    const size_t count = std::min<size_t>(bytes[COUNT_AT], MAX_NETWORKS);
    for (size_t i = 0; i < count; i++)
    {
        auto network = decode_network(bytes, NETWORKS_AT + i * NETWORK_FIELD);
        if (network && find_network(config, network->ssid) == config.networks.end())
        {
            config.networks.push_back(*network);
        }
        else
        {
            decoded.exact = false;
        }
    }

    auto host = get_string(bytes, HOST_AT, HOST_FIELD);
    if (host && (host->empty() || check_host(*host).empty()))
    {
        config.host = *host;
    }
    else
    {
        decoded.exact = false;
    }

    if ((bytes[FLAGS_AT] & FLAG_SECRET) != 0)
    {
        Secret secret{};
        std::copy_n(bytes + SECRET_AT, SECRET_BYTES, secret.begin());
        config.secret = secret;
    }
    return decoded;
}

std::optional<Found> newest(const uint8_t *sector)
{
    std::optional<Found> found;
    for (size_t slot = 0; slot < SLOTS; slot++)
    {
        auto decoded = decode(sector + slot * RECORD_BYTES);
        if (decoded && (!found || decoded->seq > found->decoded.seq))
        {
            found = Found{*decoded, slot};
        }
    }
    return found;
}

static bool is_erased(const uint8_t *bytes)
{
    return std::all_of(bytes, bytes + RECORD_BYTES, [](uint8_t b) { return b == 0xFF; });
}

std::optional<Write> plan_save(const uint8_t *sector, const Config &config)
{
    // Built where the caller keeps it (every return is this one object): a
    // record is 1 KB, and the main stack has little to spare
    std::optional<Write> write;
    const auto latest = newest(sector);
    // No record is as good as an empty config
    if (latest ? latest->decoded.exact && latest->decoded.config == config : config == Config{})
    {
        return write;
    }
    write.emplace();
    write->erase_first = true;
    // Past any a power cut tore
    for (size_t slot = latest ? latest->slot + 1 : 0; slot < SLOTS; slot++)
    {
        if (is_erased(sector + slot * RECORD_BYTES))
        {
            write->erase_first = false;
            write->slot = slot;
            break;
        }
    }
    encode_into(write->record, config, latest ? latest->decoded.seq + 1 : 1);
    return write;
}

Refusal add_network(Config &config, const std::string &ssid, const std::string &passphrase)
{
    if (auto refusal = check_ssid(ssid); !refusal.empty())
    {
        return refusal;
    }
    if (auto refusal = check_passphrase(passphrase); !refusal.empty())
    {
        return refusal;
    }
    const auto existing = find_network(config, ssid);
    if (existing != config.networks.end())
    {
        existing->passphrase = passphrase;
        return {};
    }
    if (config.networks.size() >= MAX_NETWORKS)
    {
        return "already 4 networks: remove one first";
    }
    config.networks.push_back({ssid, passphrase});
    return {};
}

Refusal remove_network(Config &config, const std::string &ssid)
{
    const auto existing = find_network(config, ssid);
    if (existing == config.networks.end())
    {
        return "no such network";
    }
    if (config.networks.size() == 1)
    {
        return "it's the only network: add another first";
    }
    config.networks.erase(existing);
    return {};
}

Refusal set_host(Config &config, const std::string &host)
{
    if (auto refusal = host.empty() ? Refusal{} : check_host(host); !refusal.empty())
    {
        return refusal;
    }
    config.host = host;
    return {};
}

Refusal set_secret(Config &config, const std::string &hex)
{
    if (hex.length() != 2 * SECRET_BYTES || !std::all_of(hex.begin(), hex.end(), is_hex))
    {
        return "a secret is 64 hex digits";
    }
    Secret secret{};
    for (size_t i = 0; i < SECRET_BYTES; i++)
    {
        secret[i] = static_cast<uint8_t>((hex_value(hex[2 * i]) * 16U) + hex_value(hex[2 * i + 1]));
    }
    config.secret = secret;
    return {};
}

std::string secret_hex(const Secret &secret)
{
    static constexpr std::string_view DIGITS = "0123456789abcdef";
    std::string hex;
    hex.reserve(2 * SECRET_BYTES);
    for (const uint8_t byte : secret)
    {
        hex.push_back(DIGITS[byte >> 4U]);
        hex.push_back(DIGITS[byte & 0xFU]);
    }
    return hex;
}

std::optional<Config> seeded(const Config &config, const std::vector<Network> &build_networks, const Secret &new_secret)
{
    Config next = config;
    if (next.networks.empty())
    {
        // All of them or none: one left out would never be joined again, as
        // a board with networks of its own joins only those
        const bool all_taken = std::all_of(build_networks.begin(), build_networks.end(), [&next](const Network &n) {
            return add_network(next, n.ssid, n.passphrase).empty();
        });
        if (!all_taken)
        {
            next.networks.clear();
        }
    }
    if (!next.secret)
    {
        next.secret = new_secret;
    }
    if (next == config)
    {
        return std::nullopt;
    }
    return next;
}

} // namespace device_config
