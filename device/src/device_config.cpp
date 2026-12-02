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

#include "boot_control.h"

namespace device_config
{

// The record's layout. A later format may add fields after these (and must
// keep reading this one), so a board keeps its settings across updates.
static constexpr uint32_t MAGIC = 0x31434845; // "EHC1"
static constexpr uint8_t FORMAT = 1;
static constexpr uint8_t FLAG_SECRET = 0x01;

static constexpr size_t MAGIC_AT = 0;
static constexpr size_t FORMAT_AT = 4;
static constexpr size_t COUNT_AT = 5;
static constexpr size_t FLAGS_AT = 6;
static constexpr size_t NETWORKS_AT = 8;
// Each string field has room for its terminator
static constexpr size_t SSID_FIELD = MAX_SSID + 1;
static constexpr size_t PASSPHRASE_FIELD = MAX_PASSPHRASE + 1;
static constexpr size_t NETWORK_FIELD = SSID_FIELD + PASSPHRASE_FIELD;
static constexpr size_t HOST_AT = NETWORKS_AT + MAX_NETWORKS * NETWORK_FIELD;
static constexpr size_t HOST_FIELD = MAX_HOST + 1;
static constexpr size_t SECRET_AT = HOST_AT + HOST_FIELD;
static constexpr size_t CRC_AT = RECORD_BYTES - 4;
static_assert(SECRET_AT + SECRET_BYTES <= CRC_AT);

static void put_u32(RecordBytes &bytes, size_t at, uint32_t value)
{
    for (size_t i = 0; i < 4; i++)
    {
        bytes[at + i] = static_cast<uint8_t>(value >> (8 * i));
    }
}

static uint32_t get_u32(const uint8_t *bytes, size_t at)
{
    uint32_t value = 0;
    for (size_t i = 0; i < 4; i++)
    {
        value |= static_cast<uint32_t>(bytes[at + i]) << (8 * i);
    }
    return value;
}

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
    if (ssid.find('\0') != std::string::npos)
    {
        return "an SSID can't hold a NUL";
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

static Refusal check_host(const std::string &host)
{
    if (host.length() > MAX_HOST)
    {
        return "a host name is at most 63 characters";
    }
    const bool valid = std::all_of(host.begin(), host.end(), [](char c) {
        return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '-';
    });
    if (!valid)
    {
        return "a host name is letters, digits, dots and hyphens";
    }
    return {};
}

static std::vector<Network>::iterator find_network(Config &config, const std::string &ssid)
{
    return std::find_if(config.networks.begin(), config.networks.end(),
                        [&ssid](const Network &network) { return network.ssid == ssid; });
}

RecordBytes encode(const Config &config)
{
    RecordBytes bytes{};
    put_u32(bytes, MAGIC_AT, MAGIC);
    bytes[FORMAT_AT] = FORMAT;
    bytes[COUNT_AT] = static_cast<uint8_t>(std::min(config.networks.size(), MAX_NETWORKS));
    bytes[FLAGS_AT] = config.secret ? FLAG_SECRET : 0;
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
    put_u32(bytes, CRC_AT, boot::crc32(bytes.data(), CRC_AT));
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

std::optional<Config> decode(const uint8_t *bytes)
{
    if (get_u32(bytes, MAGIC_AT) != MAGIC || bytes[FORMAT_AT] != FORMAT ||
        get_u32(bytes, CRC_AT) != boot::crc32(bytes, CRC_AT) || bytes[COUNT_AT] > MAX_NETWORKS)
    {
        return std::nullopt;
    }

    Config config;
    for (size_t i = 0; i < bytes[COUNT_AT]; i++)
    {
        auto network = decode_network(bytes, NETWORKS_AT + i * NETWORK_FIELD);
        if (!network || find_network(config, network->ssid) != config.networks.end())
        {
            return std::nullopt;
        }
        config.networks.push_back(*network);
    }

    auto host = get_string(bytes, HOST_AT, HOST_FIELD);
    if (!host || !check_host(*host).empty())
    {
        return std::nullopt;
    }
    config.host = *host;

    if ((bytes[FLAGS_AT] & FLAG_SECRET) != 0)
    {
        Secret secret{};
        std::copy_n(bytes + SECRET_AT, SECRET_BYTES, secret.begin());
        config.secret = secret;
    }
    return config;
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
    if (auto refusal = check_host(host); !refusal.empty())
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

} // namespace device_config
