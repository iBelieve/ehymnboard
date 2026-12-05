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
// device_config.h), one per line, from a serial terminal or the admin's
// "Set up a board" page (web/src/client/SetUpBoardPage.tsx):
//
//   wifi add "<ssid>" "<passphrase>"   adds a network, or changes its passphrase
//   wifi remove "<ssid>"               removes one (never the last)
//   server <host>                      the server, from the next boot
//   server default                     the build's server, from the next boot
//   secret <64 hex digits>             the board's secret
//   show                               the board and its config, as JSON
//   reboot
//
// A value with spaces or quotes goes in double quotes, with \" and \\ for a
// quote and a backslash. A line ends at a CR, an LF or both, and Backspace
// works, as typed in a terminal. Each command gets one line back, starting
// with "#ok" or "#err" so it stands out from the board's log in the same
// stream; `show` never gives back a passphrase or the secret. An edit that
// changes nothing isn't saved. Hardware independent, so it's unit tested on
// the host.

#include <optional>
#include <string>

#include "device_config.h"

namespace config_console
{

// Longer lines are refused: the longest command fits with room to spare
constexpr size_t MAX_LINE = 511;
// What LineReader holds of a line, so Backspace can take it back under
// MAX_LINE; a line longer than this is refused whatever follows
constexpr size_t MAX_HELD = 4 * MAX_LINE;

// Gathers characters into lines
class LineReader
{
  public:
    // The line `c` ended, if it ended one (too long, if it ran past MAX_HELD,
    // so it's refused)
    std::optional<std::string> push(char c);

  private:
    std::string line;
    bool overflowed = false;
    // An LF straight after a CR ends no line of its own
    bool after_cr = false;
};

// What `show` reports besides the config
struct BoardInfo
{
    std::string id;
    std::string firmware;
    // The server it talks to with no host in its config
    std::string default_host;
    // The server it's talking to: the one in its config when it booted
    std::string host_in_use;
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
