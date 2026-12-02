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

// The board's config (device_config.h) in flash, in the sector before
// SavedState's: the A/B layout leaves it free (see boot_control.h), and
// neither an update nor a SavedState write touches it.

#include "device_config.h"

// Reads the config from flash; call once at boot, before anything else here
void config_load();

// The config as last loaded or saved: empty if the board has none
const device_config::Config &board_config();

// Writes `config` to flash and makes it the board's. Returns whether it
// could; the old config stays if not.
bool config_save(const device_config::Config &config);

// The server's host name for this run: the config's, as loaded at boot, or
// the build's default (EHYMNBOARD_SERVER_HOST). Fixed until the next boot, so
// every request and the socket go to the same server.
const char *server_host();
