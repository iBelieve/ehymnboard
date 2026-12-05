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

#include "config_console.h"

#include <algorithm>
#include <cctype>
#include <vector>

namespace config_console
{

using device_config::Config;
using device_config::Refusal;

static bool is_continuation(char c)
{
    return (static_cast<unsigned char>(c) & 0xC0U) == 0x80U;
}

// Takes back the last character: a terminal's Backspace sends one DEL for a
// UTF-8 character of up to four bytes. Bytes that aren't one (as a Latin-1
// terminal sends for £ or °) go one at a time, never taking the character
// before them along.
static void erase_last(std::string &line)
{
    size_t continuations = 0;
    while (continuations < 3 && continuations < line.length() &&
           is_continuation(line[line.length() - 1 - continuations]))
    {
        continuations++;
    }
    const size_t lead = line.length() - continuations;
    const bool whole = lead > 0 && (static_cast<unsigned char>(line[lead - 1]) & 0xC0U) == 0xC0U;
    if (continuations > 0 && whole)
    {
        line.erase(lead - 1);
    }
    else if (!line.empty())
    {
        line.pop_back();
    }
}

std::optional<std::string> LineReader::push(char c)
{
    const bool was_after_cr = after_cr;
    after_cr = c == '\r';
    if (c == '\n' && was_after_cr)
    {
        return std::nullopt;
    }
    if (c == '\r' || c == '\n')
    {
        std::string done;
        done.swap(line);
        if (overflowed)
        {
            overflowed = false;
            done.assign(MAX_LINE + 1, ' ');
        }
        return done;
    }
    if (overflowed)
    {
        return std::nullopt;
    }
    // Backspace or Delete, as terminals send for Backspace
    if (c == '\b' || c == 0x7F)
    {
        erase_last(line);
        return std::nullopt;
    }
    if (line.length() == MAX_HELD)
    {
        overflowed = true;
        line.clear();
        return std::nullopt;
    }
    line.push_back(c);
    return std::nullopt;
}

static bool is_space(char c)
{
    return c == ' ' || c == '\t';
}

// A quoted token's contents, from just past its opening quote; `at` ends past
// its closing quote. Nothing if it's unterminated or has an unknown escape.
static std::optional<std::string> quoted(const std::string &line, size_t &at)
{
    std::string token;
    while (at < line.length())
    {
        const char c = line[at++];
        if (c == '"')
        {
            return token;
        }
        if (c == '\\')
        {
            if (at == line.length() || (line[at] != '"' && line[at] != '\\'))
            {
                return std::nullopt;
            }
            token.push_back(line[at++]);
            continue;
        }
        token.push_back(c);
    }
    return std::nullopt;
}

// The line's words, or nothing if a quote is unterminated or a token is bad
static std::optional<std::vector<std::string>> tokenize(const std::string &line)
{
    std::vector<std::string> tokens;
    size_t at = 0;
    while (true)
    {
        while (at < line.length() && is_space(line[at]))
        {
            at++;
        }
        if (at == line.length())
        {
            return tokens;
        }
        if (line[at] == '"')
        {
            at++;
            auto token = quoted(line, at);
            // A closing quote must end the token
            if (!token || (at < line.length() && !is_space(line[at])))
            {
                return std::nullopt;
            }
            tokens.push_back(*token);
            continue;
        }
        const size_t start = at;
        while (at < line.length() && !is_space(line[at]) && line[at] != '"')
        {
            at++;
        }
        if (at < line.length() && line[at] == '"')
        {
            return std::nullopt;
        }
        tokens.push_back(line.substr(start, at - start));
    }
}

static void append_json_string(std::string &json, const std::string &value)
{
    json.push_back('"');
    for (const char c : value)
    {
        if (c == '"' || c == '\\')
        {
            json.push_back('\\');
            json.push_back(c);
        }
        else if (static_cast<unsigned char>(c) < 0x20)
        {
            static constexpr char HEX[] = "0123456789abcdef";
            json += "\\u00";
            const unsigned byte = static_cast<unsigned char>(c);
            json.push_back(HEX[byte / 16U]);
            json.push_back(HEX[byte % 16U]);
        }
        else
        {
            json.push_back(c);
        }
    }
    json.push_back('"');
}

static std::string show(const Config &config, const BoardInfo &info)
{
    std::string json = "#ok {\"id\":";
    append_json_string(json, info.id);
    json += ",\"firmware\":";
    append_json_string(json, info.firmware);
    json += ",\"server\":";
    append_json_string(json, info.host_in_use);
    json += ",\"nextServer\":";
    append_json_string(json, config.host.empty() ? info.default_host : config.host);
    json += ",\"networks\":[";
    for (size_t i = 0; i < config.networks.size(); i++)
    {
        if (i > 0)
        {
            json.push_back(',');
        }
        append_json_string(json, config.networks[i].ssid);
    }
    json += "],\"secret\":";
    json += config.secret ? "true" : "false";
    json.push_back('}');
    return json;
}

static bool is_default(const std::string &word)
{
    static const std::string DEFAULT = "default";
    return word.length() == DEFAULT.length() &&
           std::equal(word.begin(), word.end(), DEFAULT.begin(),
                      [](char a, char b) { return std::tolower(static_cast<unsigned char>(a)) == b; });
}

// The outcome of an edit of `config` into `changed`
static Outcome edited(const Config &changed, const Refusal &refusal)
{
    if (!refusal.empty())
    {
        return {"#err " + refusal, std::nullopt};
    }
    // Saved even if it looks the same: config_save() leaves flash alone if the
    // record there already holds it, but this firmware may have left out
    // parts of it (see device_config::decode())
    return {"#ok", changed};
}

static Outcome wifi(const std::vector<std::string> &args, const Config &config)
{
    Config changed = config;
    if (args.size() == 4 && args[1] == "add")
    {
        const auto refusal = device_config::add_network(changed, args[2], args[3]);
        return edited(changed, refusal);
    }
    if (args.size() == 3 && args[1] == "remove")
    {
        const auto refusal = device_config::remove_network(changed, args[2]);
        return edited(changed, refusal);
    }
    return {"#err usage: wifi add \"<ssid>\" \"<passphrase>\" | wifi remove \"<ssid>\"", std::nullopt};
}

Outcome handle(const std::string &line, const Config &config, const BoardInfo &info)
{
    if (line.length() > MAX_LINE)
    {
        return {"#err line too long", std::nullopt};
    }
    auto tokens = tokenize(line);
    if (!tokens)
    {
        return {"#err unbalanced quote or bad escape", std::nullopt};
    }
    const auto &args = *tokens;
    if (args.empty())
    {
        return {"#err empty command", std::nullopt};
    }

    const auto &command = args[0];
    if (command == "wifi")
    {
        return wifi(args, config);
    }
    if (command == "server" && args.size() == 2)
    {
        Config changed = config;
        const auto refusal = device_config::set_host(changed, is_default(args[1]) ? "" : args[1]);
        return edited(changed, refusal);
    }
    if (command == "server")
    {
        return {"#err usage: server <host> | server default", std::nullopt};
    }
    if (command == "secret" && args.size() == 2)
    {
        Config changed = config;
        const auto refusal = device_config::set_secret(changed, args[1]);
        return edited(changed, refusal);
    }
    if (command == "show" && args.size() == 1)
    {
        return {show(config, info), std::nullopt};
    }
    if (command == "reboot" && args.size() == 1)
    {
        return {"#ok", std::nullopt, true};
    }
    return {"#err unknown command: try wifi, server, secret, show or reboot", std::nullopt};
}

} // namespace config_console
