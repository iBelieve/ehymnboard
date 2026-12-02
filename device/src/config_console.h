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

// The commands a board takes over USB serial to set its config (see
// device_config.h), one per line, such as from the admin's "Set up a board"
// page:
//
//   wifi add "<ssid>" "<passphrase>"   adds a network, or changes its passphrase
//   wifi remove "<ssid>"               removes one (never the last)
//   server <host>                      the server; `server` alone for the default
//   secret <64 hex digits>             the board's secret
//   show                               the board and its config, as JSON
//   reboot
//
// A value with spaces or quotes goes in double quotes, with \" and \\ for a
// quote and a backslash. Each command gets one line back, starting with "#ok"
// or "#err" so it stands out from the board's log in the same stream; `show`
// never gives back a passphrase or the secret. Hardware independent, so it's
// unit tested on the host.

#include <optional>
#include <string>

#include "device_config.h"

namespace config_console
{

// Longer lines are refused: the longest command fits with room to spare
constexpr size_t MAX_LINE = 255;

// Gathers characters into lines, dropping CRs
class LineReader
{
  public:
    // The line `c` ended, if it ended one. A line that was too long comes back
    // as nothing but its first MAX_LINE + 1 characters, so it's refused.
    std::optional<std::string> push(char c);

  private:
    std::string line;
};

// What `show` reports besides the config
struct BoardInfo
{
    std::string id;
    std::string firmware;
    // The server it talks to with no host in its config
    std::string default_host;
};

struct Outcome
{
    // "#ok" or "#err <why>" (or `show`'s JSON), unless `save` fails
    std::string reply;
    // The config to save, if the command changed it
    std::optional<device_config::Config> save;
    bool reboot = false;
};

Outcome handle(const std::string &line, const device_config::Config &config, const BoardInfo &info);

} // namespace config_console
