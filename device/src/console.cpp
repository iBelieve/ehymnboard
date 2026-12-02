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

#include "console.h"

#include <stdio.h>

#include "config_console.h"
#include "config_store.h"
#include "firmware_version.h"
#include "hardware/watchdog.h"
#include "pico/stdlib.h"
#include "utils.h"

// Characters taken per poll at most, so a flood can't starve the main loop
static constexpr int MAX_CHARS_PER_POLL = 512;

static config_console::LineReader reader;

static void reboot_now()
{
    // Let the reply get out over USB first
    stdio_flush();
    sleep_ms(100);
    watchdog_reboot(0, 0, 0);
    while (true)
    {
        tight_loop_contents();
    }
}

static void run(const std::string &line)
{
    const config_console::BoardInfo info{unique_board_id, FIRMWARE_VERSION, EHYMNBOARD_SERVER_HOST};
    auto outcome = config_console::handle(line, board_config(), info);
    if (outcome.save && !config_save(*outcome.save))
    {
        outcome.reply = "#err couldn't write flash";
        outcome.reboot = false;
    }
    printf("%s\n", outcome.reply.c_str());
    if (outcome.reboot)
    {
        reboot_now();
    }
}

void console_poll()
{
    for (int i = 0; i < MAX_CHARS_PER_POLL; i++)
    {
        const int c = getchar_timeout_us(0);
        if (c == PICO_ERROR_TIMEOUT)
        {
            return;
        }
        if (auto line = reader.push(static_cast<char>(c)))
        {
            run(*line);
        }
    }
}

void console_sleep_ms(uint32_t ms)
{
    const auto until = make_timeout_time_ms(ms);
    while (!time_reached(until))
    {
        console_poll();
        sleep_ms(10);
    }
}
