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

#include "config_store.h"

#include <stdio.h>

#include <cstring>
#include <string>
#include <vector>

#include "boot_control.h"
#include "flash_write.h"
#include "hardware/flash.h"
#include "pico/platform.h"
#include "pico/rand.h"

#ifndef EHYMNBOARD_SERVER_HOST
#error "Set EHYMNBOARD_SERVER_HOST (CMakeLists.txt does)"
#endif

// The sector after slot B, before SavedState's (state.cpp)
static constexpr uint32_t CONFIG_OFFSET = boot::SLOT_OFFSETS[1] + boot::SLOT_SIZE;
static_assert(CONFIG_OFFSET == PICO_FLASH_SIZE_BYTES - 2 * FLASH_SECTOR_SIZE,
              "the config sector is the one before SavedState's");
static_assert(device_config::SECTOR_BYTES == FLASH_SECTOR_SIZE, "the records fill one sector");
static_assert(device_config::RECORD_BYTES % FLASH_PAGE_SIZE == 0, "a record is whole flash pages");

static device_config::Config config;
static std::string host_this_boot;
// Whether the record config_load() read holds only what this firmware reads
// (not a later format's, or networks it refuses): if not, the seed leaves it
static bool loaded_exactly = true;

static const uint8_t *stored_sector()
{
    // NOLINTNEXTLINE(performance-no-int-to-ptr): memory-mapped flash address
    return reinterpret_cast<const uint8_t *>(XIP_BASE + CONFIG_OFFSET);
}

void config_load()
{
    if (auto found = device_config::newest(stored_sector()))
    {
        config = found->decoded.config;
        loaded_exactly = found->decoded.exact;
        printf("Config: %u network(s), server %s, %s\n", static_cast<unsigned>(config.networks.size()),
               config.host.empty() ? "default" : config.host.c_str(), config.secret ? "has a secret" : "no secret");
    }
    else
    {
        printf("Config: none in flash, using the build's\n");
    }
    host_this_boot = config.host.empty() ? EHYMNBOARD_SERVER_HOST : config.host;
}

const device_config::Config &board_config()
{
    return config;
}

bool config_save(const device_config::Config &new_config)
{
    const auto write = device_config::plan_save(stored_sector(), new_config);
    if (!write)
    {
        // Already there
        config = new_config;
        return true;
    }
    const uint32_t offset = CONFIG_OFFSET + write->slot * device_config::RECORD_BYTES;
    const bool written = flash_write_safely([&write, offset]() {
        if (write->erase_first)
        {
            flash_range_erase(CONFIG_OFFSET, FLASH_SECTOR_SIZE);
        }
        flash_range_program(offset, write->record.data(), write->record.size());
    });
    const auto saved = device_config::newest(stored_sector());
    if (!written || !saved || saved->decoded.config != new_config)
    {
        printf("Config: couldn't write flash\n");
        return false;
    }
    config = new_config;
    return true;
}

// 32 random bytes, for a board's own secret. pico_rand mixes one ring
// oscillator bit into its 128-bit state on each call, so many calls go
// between the words kept: more than its seed at boot is behind the secret
static device_config::Secret make_secret()
{
    static_assert(device_config::SECRET_BYTES % sizeof(uint64_t) == 0, "a secret is whole 64-bit words");
    static constexpr int DRAWS_PER_WORD = 64;
    device_config::Secret secret{};
    for (size_t i = 0; i < secret.size(); i += sizeof(uint64_t))
    {
        uint64_t random = 0;
        for (int draw = 0; draw < DRAWS_PER_WORD; draw++)
        {
            random = get_rand_64();
        }
        memcpy(&secret.at(i), &random, sizeof(random));
    }
    return secret;
}

void config_seed(const std::vector<device_config::Network> &build_networks)
{
    if (!loaded_exactly)
    {
        // Saving would drop what a later firmware saved, which it needs if
        // the board goes back to it
        printf("Config: holds what this firmware doesn't read (a later firmware's), leaving it as it is\n");
        return;
    }
    const bool had_networks = !config.networks.empty();
    const bool had_secret = config.secret.has_value();
    const auto next = device_config::seeded(config, build_networks, had_secret ? *config.secret : make_secret());
    // On every boot it happens, not just the one that saves: seeded() takes
    // all of the build's networks or none
    if (!had_networks && !build_networks.empty() && (!next || next->networks.empty()))
    {
        printf("Config: left the build's networks out (more than %u, or one it won't keep); joining them still\n",
               static_cast<unsigned>(device_config::MAX_NETWORKS));
    }
    if (!next || !config_save(*next))
    {
        return;
    }
    if (!had_networks && !config.networks.empty())
    {
        printf("Config: took the build's %u network(s)\n", static_cast<unsigned>(config.networks.size()));
    }
    if (!had_secret)
    {
        printf("Config: made a secret\n");
    }
}

std::string board_secret_hex()
{
    return config.secret ? device_config::secret_hex(*config.secret) : std::string();
}

const char *server_host()
{
    return host_this_boot.c_str();
}
