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

#include "boot_control.h"
#include "flash_write.h"
#include "hardware/flash.h"
#include "pico/platform.h"

#ifndef EHYMNBOARD_SERVER_HOST
#error "Set EHYMNBOARD_SERVER_HOST (CMakeLists.txt does)"
#endif

// The sector after slot B, before SavedState's (state.cpp)
static constexpr uint32_t CONFIG_OFFSET = boot::SLOT_OFFSETS[1] + boot::SLOT_SIZE;
static_assert(CONFIG_OFFSET == PICO_FLASH_SIZE_BYTES - 2 * FLASH_SECTOR_SIZE,
              "the config sector is the one before SavedState's");
static_assert(device_config::RECORD_BYTES % FLASH_PAGE_SIZE == 0, "the record is whole flash pages");

static device_config::Config config;
static std::string host_this_boot;

void config_load()
{
    // NOLINTNEXTLINE(performance-no-int-to-ptr): memory-mapped flash address
    const auto *stored = reinterpret_cast<const uint8_t *>(XIP_BASE + CONFIG_OFFSET);
    if (auto loaded = device_config::decode(stored))
    {
        config = *loaded;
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
    const auto record = device_config::encode(new_config);
    const bool written = flash_write_safely([&record]() {
        flash_range_erase(CONFIG_OFFSET, FLASH_SECTOR_SIZE);
        flash_range_program(CONFIG_OFFSET, record.data(), record.size());
    });
    // NOLINTNEXTLINE(performance-no-int-to-ptr): memory-mapped flash address
    const auto *stored = reinterpret_cast<const uint8_t *>(XIP_BASE + CONFIG_OFFSET);
    if (!written || std::memcmp(stored, record.data(), record.size()) != 0)
    {
        printf("Config: couldn't write flash\n");
        return false;
    }
    config = new_config;
    return true;
}

const char *server_host()
{
    return host_this_boot.c_str();
}
