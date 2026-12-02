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

// Takes config commands (config_console.h) over USB serial. Polled from the
// main loop and wherever the firmware waits a while (the start-up pause,
// joining WiFi), so a board stuck off-line can still be set up.

#include <cstdint>

// Handles whatever's come in over USB serial, without waiting
void console_poll();

// Sleeps for `ms`, handling commands meanwhile
void console_sleep_ms(uint32_t ms);
