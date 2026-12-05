#include "config_console.h"

#include <string>

#include <gtest/gtest.h>
#include <rapidcheck/gtest.h>

using config_console::BoardInfo;
using config_console::handle;
using config_console::LineReader;
using config_console::Outcome;
using device_config::Config;
using device_config::Network;

namespace
{

const BoardInfo INFO{"E6614103E71F8D26", "2026.12.02-abc1234", "hymnboard.sonrise.io", "hymnboard.sonrise.io"};

Outcome run(const std::string &line, const Config &config = {})
{
    return handle(line, config, INFO);
}

Config one_network()
{
    Config config;
    config.networks = {{"Church", "password1"}};
    return config;
}

std::vector<std::string> lines_of(const std::string &typed)
{
    LineReader reader;
    std::vector<std::string> lines;
    for (const char c : typed)
    {
        if (auto line = reader.push(c))
        {
            lines.push_back(*line);
        }
    }
    return lines;
}

} // namespace

TEST(LineReader, EndsLinesAtCrLfOrBoth)
{
    // As a Web Serial page, screen or minicom, and some terminals send them
    EXPECT_EQ(lines_of("show\nwifi add a b\n\n"), (std::vector<std::string>{"show", "wifi add a b", ""}));
    EXPECT_EQ(lines_of("show\rshow\r"), (std::vector<std::string>{"show", "show"}));
    EXPECT_EQ(lines_of("show\r\nshow\r\n\r\n"), (std::vector<std::string>{"show", "show", ""}));
    EXPECT_EQ(lines_of("show\n\rshow\r"), (std::vector<std::string>{"show", "", "show"}));
}

TEST(LineReader, TakesBackspaces)
{
    // A whole UTF-8 character at a time, as a terminal sends one DEL for it
    EXPECT_EQ(lines_of("Caf\xc3\xa9\x7f"
                       "e \xe2\x82\xac\x7f\xf0\x9f\x8e\xb5\x7f!\n"),
              (std::vector<std::string>{"Cafe !"}));
    EXPECT_EQ(lines_of("wifi add Churhc\x7f\x7f"
                       "ch pass\b\bss\n"),
              (std::vector<std::string>{"wifi add Church pass"}));
    EXPECT_EQ(lines_of("\b\x7fshow\n"), (std::vector<std::string>{"show"}));
    // Bytes that aren't UTF-8, as a Latin-1 terminal sends for "5£" and
    // "a°": one at a time, never the character before
    EXPECT_EQ(lines_of("5\xa3\x7f\n"
                       "a\xb0\xb0\x7f\x7f\n"
                       "\xa3\x7f\x7f\n"),
              (std::vector<std::string>{"5", "a", ""}));
}

TEST(LineReader, RefusesALongLineUnlessBackspacedUnderTheLimit)
{
    LineReader reader;
    const auto type = [&reader](const std::string &typed) {
        std::optional<std::string> line;
        for (const char c : typed)
        {
            line = reader.push(c);
        }
        return line;
    };
    const auto too_long = type(std::string(config_console::MAX_LINE + 1, 'x') + "\n");
    ASSERT_TRUE(too_long);
    EXPECT_EQ(run(*too_long).reply, "#err line too long");
    // Taken back under the limit, it's a line again
    EXPECT_EQ(type(std::string(config_console::MAX_LINE + 1, 'x') + "\x7f\n"),
              std::string(config_console::MAX_LINE, 'x'));
    // Past what the reader holds, no Backspace saves it
    const auto far_too_long = type(std::string(10000, 'x') + std::string(10000, '\x7f') + "show\n");
    ASSERT_TRUE(far_too_long);
    EXPECT_EQ(run(*far_too_long).reply, "#err line too long");
    // ...and the next line starts afresh
    EXPECT_EQ(type("show\n"), "show");
}

TEST(ConfigConsole, AddsANetwork)
{
    const auto outcome = run(R"(wifi add "St. John's WiFi" "a \"quoted\" pass\\phrase")");
    EXPECT_EQ(outcome.reply, "#ok");
    ASSERT_TRUE(outcome.save);
    EXPECT_EQ(outcome.save->networks, (std::vector<Network>{{"St. John's WiFi", R"(a "quoted" pass\phrase)"}}));
    EXPECT_FALSE(outcome.reboot);
}

TEST(ConfigConsole, TakesUnquotedWordsAndExtraSpaces)
{
    const auto outcome = run("  wifi\tadd   Church   password1  ");
    EXPECT_EQ(outcome.reply, "#ok");
    ASSERT_TRUE(outcome.save);
    EXPECT_EQ(outcome.save->networks, (std::vector<Network>{{"Church", "password1"}}));
}

TEST(ConfigConsole, ChangesAKnownNetworksPassphrase)
{
    const auto outcome = run(R"(wifi add Church "new password")", one_network());
    ASSERT_TRUE(outcome.save);
    EXPECT_EQ(outcome.save->networks, (std::vector<Network>{{"Church", "new password"}}));
}

TEST(ConfigConsole, RemovesANetworkButNotTheLast)
{
    auto config = one_network();
    EXPECT_EQ(run("wifi remove Church", config).reply, "#err it's the only network: add another first");
    config.networks.push_back({"Hall", "password2"});
    const auto outcome = run(R"(wifi remove "Church")", config);
    EXPECT_EQ(outcome.reply, "#ok");
    ASSERT_TRUE(outcome.save);
    EXPECT_EQ(outcome.save->networks, (std::vector<Network>{{"Hall", "password2"}}));
}

TEST(ConfigConsole, EditsAreSavedEvenIfTheyLookTheSame)
{
    // The store skips writing them if flash already holds them
    auto config = one_network();
    config.host = "preview.example.test";
    config.secret = device_config::Secret{0xAA};
    for (const auto *line : {"wifi add Church password1", "server preview.example.test",
                             "secret aa00000000000000000000000000000000000000000000000000000000000000"})
    {
        const auto outcome = run(line, config);
        EXPECT_EQ(outcome.reply, "#ok") << line;
        EXPECT_EQ(outcome.save, config) << line;
    }
}

TEST(ConfigConsole, RefusalsSaveNothing)
{
    for (const auto *line : {"wifi add Church short", "wifi remove Nowhere", "server bad/host", "secret 1234",
                             "wifi add", "wifi", "wifi list", "wifi add a b c", "server", "server a b"})
    {
        const auto outcome = run(line, one_network());
        EXPECT_EQ(outcome.reply.rfind("#err ", 0), 0u) << line;
        EXPECT_FALSE(outcome.save) << line;
        EXPECT_FALSE(outcome.reboot) << line;
    }
}

TEST(ConfigConsole, SetsAndResetsTheServer)
{
    auto outcome = run("server preview.example.workers.dev", one_network());
    EXPECT_EQ(outcome.reply, "#ok");
    ASSERT_TRUE(outcome.save);
    EXPECT_EQ(outcome.save->host, "preview.example.workers.dev");
    EXPECT_EQ(outcome.save->networks, one_network().networks);

    const auto previewed = *outcome.save;
    for (const auto *line : {"server default", "server Default", "server DEFAULT", "server \"\""})
    {
        outcome = run(line, previewed);
        ASSERT_TRUE(outcome.save) << line;
        EXPECT_EQ(outcome.save->host, "") << line;
    }
    EXPECT_EQ(run("server", previewed).reply, "#err usage: server <host> | server default");
    EXPECT_EQ(run("server defualt", previewed).reply,
              "#err a host name has a dot: `server default` for the build's server");
}

TEST(ConfigConsole, SetsTheSecret)
{
    const auto outcome = run("secret " + std::string(64, 'a'));
    EXPECT_EQ(outcome.reply, "#ok");
    ASSERT_TRUE(outcome.save);
    ASSERT_TRUE(outcome.save->secret);
    EXPECT_EQ((*outcome.save->secret)[0], 0xaa);
}

TEST(ConfigConsole, ShowsTheBoardWithoutItsSecrets)
{
    Config config;
    config.networks = {{"Church", "password1"}, {"Say \"hi\"\x01", "password2"}};
    config.secret = device_config::Secret{0xAB};
    const auto outcome = run("show", config);
    EXPECT_EQ(outcome.reply, R"(#ok {"id":"E6614103E71F8D26","firmware":"2026.12.02-abc1234",)"
                             R"("server":"hymnboard.sonrise.io","nextServer":"hymnboard.sonrise.io",)"
                             R"("networks":["Church","Say \"hi\"\u0001"],"secret":true})");
    EXPECT_EQ(outcome.reply.find("password"), std::string::npos);
    EXPECT_EQ(outcome.reply.find("ab0000"), std::string::npos);
    EXPECT_FALSE(outcome.save);
}

TEST(ConfigConsole, ShowsTheServerInUseAndTheNextBoots)
{
    Config config;
    config.host = "preview.example.workers.dev";
    EXPECT_EQ(run("show", config).reply,
              R"(#ok {"id":"E6614103E71F8D26","firmware":"2026.12.02-abc1234",)"
              R"("server":"hymnboard.sonrise.io","nextServer":"preview.example.workers.dev",)"
              R"("networks":[],"secret":false})");
}

TEST(ConfigConsole, Reboots)
{
    const auto outcome = run("reboot");
    EXPECT_EQ(outcome.reply, "#ok");
    EXPECT_TRUE(outcome.reboot);
    EXPECT_FALSE(outcome.save);
}

TEST(ConfigConsole, RefusesMalformedLines)
{
    EXPECT_EQ(run("").reply, "#err empty command");
    EXPECT_EQ(run("   ").reply, "#err empty command");
    EXPECT_EQ(run("frobnicate").reply, "#err unknown command: try wifi, server, secret, show or reboot");
    EXPECT_EQ(run("show me").reply, "#err unknown command: try wifi, server, secret, show or reboot");
    EXPECT_EQ(run("reboot now").reply, "#err unknown command: try wifi, server, secret, show or reboot");
    for (const auto *line :
         {R"(wifi add "Church password1)", R"(wifi add "Chu\rch" password1)", R"(wifi add "Church"x password1)",
          R"(wifi add Chu"rch" password1)", R"(wifi add "Church\)"})
    {
        EXPECT_EQ(run(line).reply, "#err unbalanced quote or bad escape") << line;
    }
}

namespace
{

// A value as a quoted token
std::string quote(const std::string &value)
{
    std::string token = "\"";
    for (const char c : value)
    {
        if (c == '"' || c == '\\')
        {
            token.push_back('\\');
        }
        token.push_back(c);
    }
    return token + "\"";
}

} // namespace

RC_GTEST_PROP(ConfigConsoleProps, AnyQuotedNetworkIsAddedAsIs, ())
{
    const auto ssid = *rc::gen::suchThat(rc::gen::container<std::string>(rc::gen::inRange<char>(0x20, 0x7F)),
                                         [](const std::string &s) { return !s.empty() && s.length() <= 32; });
    const auto passphrase =
        *rc::gen::suchThat(rc::gen::container<std::string>(rc::gen::inRange<char>(0x20, 0x7F)),
                           [](const std::string &s) { return s.length() >= 8 && s.length() <= 63; });
    const auto outcome = run("wifi add " + quote(ssid) + " " + quote(passphrase));
    RC_ASSERT(outcome.reply == "#ok");
    RC_ASSERT(outcome.save);
    RC_ASSERT(outcome.save->networks == (std::vector<Network>{{ssid, passphrase}}));
}

RC_GTEST_PROP(ConfigConsoleProps, AnyLineGetsOneReplyAndKeepsTheConfigValid, (const std::string &line))
{
    const auto config = one_network();
    const auto outcome = run(line, config);
    RC_ASSERT(outcome.reply.rfind("#ok", 0) == 0u || outcome.reply.rfind("#err ", 0) == 0u);
    RC_ASSERT(outcome.reply.find('\n') == std::string::npos);
    if (outcome.save)
    {
        RC_ASSERT(!outcome.save->networks.empty());
        const auto decoded = device_config::decode(device_config::encode(*outcome.save, 1).data());
        RC_ASSERT(decoded && decoded->config == *outcome.save);
    }
}
