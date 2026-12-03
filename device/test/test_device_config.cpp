#include "device_config.h"

#include <functional>
#include <ostream>
#include <string>
#include <vector>

#include <gtest/gtest.h>
#include <rapidcheck/gtest.h>

#include "boot_control.h"

namespace device_config
{
// For RapidCheck's counterexamples
void showValue(const Config &config, std::ostream &os)
{
    os << "networks:";
    for (const auto &network : config.networks)
    {
        os << " [" << network.ssid << "]/[" << network.passphrase << "]";
    }
    os << ", host: [" << config.host << "], secret: " << (config.secret ? "yes" : "no");
}
} // namespace device_config

using device_config::Config;
using device_config::Network;
using device_config::RecordBytes;
using device_config::Secret;

namespace
{

Config sample()
{
    Config config;
    config.networks = {{"Church WiFi", "hymns-and-psalms"}, {"Office", "spiritual songs"}};
    config.host = "hymnboard.example.org";
    device_config::Secret secret{};
    for (size_t i = 0; i < secret.size(); i++)
    {
        secret[i] = static_cast<uint8_t>(i * 7);
    }
    config.secret = secret;
    return config;
}

RecordBytes encode(const Config &config)
{
    return device_config::encode(config, 1);
}

// The config a record holds, if it's whole
std::optional<Config> decode(const uint8_t *bytes)
{
    const auto decoded = device_config::decode(bytes);
    if (!decoded)
    {
        return std::nullopt;
    }
    return decoded->config;
}

// Where encode() puts things (device_config.cpp)
constexpr size_t FORMAT_AT = 4;
constexpr size_t COUNT_AT = 5;
constexpr size_t NETWORKS_AT = 12;
constexpr size_t NETWORK_FIELD = 33 + 65;
constexpr size_t HOST_AT = NETWORKS_AT + 4 * NETWORK_FIELD;

// Rewrites the CRC, so a test can check what decode makes of a field
void reseal(RecordBytes &bytes)
{
    const uint32_t crc = boot::crc32(bytes.data(), bytes.size() - 4);
    for (size_t i = 0; i < 4; i++)
    {
        bytes[bytes.size() - 4 + i] = static_cast<uint8_t>(crc >> (8 * i));
    }
}

rc::Gen<std::string> printable(size_t min, size_t max)
{
    return rc::gen::suchThat(rc::gen::container<std::string>(rc::gen::inRange<char>(0x20, 0x7F)),
                             [min, max](const std::string &s) { return s.length() >= min && s.length() <= max; });
}

rc::Gen<std::string> any_ssid()
{
    return rc::gen::suchThat(rc::gen::container<std::string>(rc::gen::inRange<char>(0x20, 0x7F)),
                             [](const std::string &s) { return !s.empty() && s.length() <= 32; });
}

rc::Gen<std::string> any_label()
{
    return rc::gen::suchThat(
        rc::gen::container<std::string>(rc::gen::element('a', 'z', 'Q', '0', '9', '-')),
        [](const std::string &s) { return !s.empty() && s.length() <= 63 && s.front() != '-' && s.back() != '-'; });
}

// Empty (the build's server), or a valid host name
rc::Gen<std::string> any_host()
{
    return rc::gen::map(rc::gen::container<std::vector<std::string>>(any_label()),
                        [](const std::vector<std::string> &labels) {
                            std::string host;
                            for (const auto &label : labels)
                            {
                                if (host.length() + label.length() + 1 > 253)
                                {
                                    break;
                                }
                                host += (host.empty() ? "" : ".") + label;
                            }
                            // One label is no host
                            return host.find('.') == std::string::npos ? std::string() : host;
                        });
}

// Any config the edits can make
rc::Gen<Config> any_config()
{
    return rc::gen::apply(
        [](std::vector<std::pair<std::string, std::string>> networks, std::string host, bool has_secret,
           std::array<uint8_t, 32> secret) {
            Config config;
            for (const auto &[ssid, passphrase] : networks)
            {
                if (config.networks.size() < device_config::MAX_NETWORKS)
                {
                    device_config::add_network(config, ssid, passphrase);
                }
            }
            config.host = host;
            if (has_secret)
            {
                config.secret = secret;
            }
            return config;
        },
        rc::gen::container<std::vector<std::pair<std::string, std::string>>>(
            rc::gen::pair(any_ssid(), printable(8, 63))),
        any_host(), rc::gen::arbitrary<bool>(), rc::gen::arbitrary<std::array<uint8_t, 32>>());
}

} // namespace

TEST(DeviceConfig, RoundTrips)
{
    const auto config = sample();
    const auto bytes = encode(config);
    EXPECT_EQ(decode(bytes.data()), config);
}

TEST(DeviceConfig, AnEmptyConfigRoundTrips)
{
    const Config config;
    const auto bytes = encode(config);
    EXPECT_EQ(decode(bytes.data()), config);
}

TEST(DeviceConfig, ErasedFlashIsNoConfig)
{
    RecordBytes erased;
    erased.fill(0xFF);
    EXPECT_FALSE(decode(erased.data()));
    RecordBytes zeroes{};
    EXPECT_FALSE(decode(zeroes.data()));
}

TEST(DeviceConfig, ATornWriteIsNoConfig)
{
    // A power cut between programming the two pages leaves the second erased
    auto bytes = encode(sample());
    std::fill(bytes.begin() + 256, bytes.end(), 0xFF);
    EXPECT_FALSE(decode(bytes.data()));
}

TEST(DeviceConfig, AnEarlierFormatIsNoConfig)
{
    auto bytes = encode(sample());
    bytes[FORMAT_AT] = 0;
    reseal(bytes);
    EXPECT_FALSE(decode(bytes.data()));
}

TEST(DeviceConfig, ReadsALaterFormatsFields)
{
    // As after a rollback from firmware that wrote a later format, with
    // fields of its own after these
    auto bytes = encode(sample());
    bytes[FORMAT_AT] = 2;
    bytes[6] |= 0x80;
    std::fill(bytes.end() - 100, bytes.end() - 4, 0x5A);
    reseal(bytes);
    EXPECT_EQ(decode(bytes.data()), sample());
}

TEST(DeviceConfig, ReadsAtMostFourNetworks)
{
    auto bytes = encode(sample());
    bytes[COUNT_AT] = 200;
    reseal(bytes);
    const auto config = decode(bytes.data());
    ASSERT_TRUE(config);
    EXPECT_EQ(config->networks, sample().networks);
}

TEST(DeviceConfig, LeavesOutANetworkItWouldntTake)
{
    const std::vector<std::pair<std::function<void(RecordBytes &)>, std::vector<Network>>> cases = {
        // The first SSID, unterminated
        {[](RecordBytes &bytes) { std::fill_n(bytes.begin() + NETWORKS_AT, 33, 'x'); },
         {{"Office", "spiritual songs"}}},
        // The first passphrase, cut to 3 characters
        {[](RecordBytes &bytes) { bytes[NETWORKS_AT + 33 + 3] = 0; }, {{"Office", "spiritual songs"}}},
        // The first SSID, the same as the second: the first is kept
        {[](RecordBytes &bytes) {
             const std::string office = "Office";
             std::copy(office.c_str(), office.c_str() + office.length() + 1, bytes.begin() + NETWORKS_AT);
         },
         {{"Office", "hymns-and-psalms"}}},
    };
    for (size_t i = 0; i < cases.size(); i++)
    {
        auto bytes = encode(sample());
        cases[i].first(bytes);
        reseal(bytes);
        const auto config = decode(bytes.data());
        ASSERT_TRUE(config) << i;
        EXPECT_EQ(config->networks, cases[i].second) << i;
        EXPECT_EQ(config->host, sample().host) << i;
        EXPECT_EQ(config->secret, sample().secret) << i;
    }
}

TEST(DeviceConfig, LeavesOutAHostItWouldntTake)
{
    auto bytes = encode(sample());
    bytes[HOST_AT + 3] = ' ';
    reseal(bytes);
    const auto config = decode(bytes.data());
    ASSERT_TRUE(config);
    EXPECT_EQ(config->host, "");
    EXPECT_EQ(config->networks, sample().networks);
}

TEST(DeviceConfig, AddsNetworks)
{
    Config config;
    EXPECT_EQ(device_config::add_network(config, "A", "password1"), "");
    EXPECT_EQ(device_config::add_network(config, "B", "password2"), "");
    EXPECT_EQ(config.networks, (std::vector<Network>{{"A", "password1"}, {"B", "password2"}}));
}

TEST(DeviceConfig, AddingAKnownNetworkChangesItsPassphrase)
{
    Config config = sample();
    EXPECT_EQ(device_config::add_network(config, "Office", "a new passphrase"), "");
    ASSERT_EQ(config.networks.size(), 2u);
    EXPECT_EQ(config.networks[1], (Network{"Office", "a new passphrase"}));
}

TEST(DeviceConfig, HoldsAtMostFourNetworks)
{
    Config config;
    for (const auto *ssid : {"A", "B", "C", "D"})
    {
        ASSERT_EQ(device_config::add_network(config, ssid, "password"), "");
    }
    EXPECT_EQ(device_config::add_network(config, "E", "password"), "already 4 networks: remove one first");
    // ...but a known one's passphrase can still change
    EXPECT_EQ(device_config::add_network(config, "D", "password2"), "");
    EXPECT_EQ(config.networks.size(), 4u);
}

TEST(DeviceConfig, RefusesBadSsids)
{
    Config config;
    EXPECT_EQ(device_config::add_network(config, "", "password"), "an SSID is 1 to 32 bytes");
    EXPECT_EQ(device_config::add_network(config, std::string(33, 'x'), "password"), "an SSID is 1 to 32 bytes");
    for (const auto &ssid :
         {std::string("a\0b", 3), std::string("Churhc\x7f\x7f"), std::string("a\tb"), std::string("a\rb")})
    {
        EXPECT_EQ(device_config::add_network(config, ssid, "password"), "an SSID can't hold control characters");
    }
    EXPECT_EQ(device_config::add_network(config, std::string(32, 'x'), "password"), "");
    // Any other bytes, such as UTF-8
    EXPECT_EQ(device_config::add_network(config, "Caf\xc3\xa9 \"Wi-Fi\"", "password"), "");
}

TEST(DeviceConfig, RefusesBadPassphrases)
{
    Config config;
    EXPECT_EQ(device_config::add_network(config, "A", "short"), "a passphrase is 8 to 63 characters");
    EXPECT_EQ(device_config::add_network(config, "A", std::string(64, 'x')),
              "a 64-character passphrase must be a hex key");
    EXPECT_EQ(device_config::add_network(config, "A", std::string(65, 'a')), "a passphrase is 8 to 63 characters");
    EXPECT_EQ(device_config::add_network(config, "A", "tab\there!"), "a passphrase is printable ASCII");
    EXPECT_EQ(config.networks.size(), 0u);
    EXPECT_EQ(device_config::add_network(config, "A", std::string(63, '~')), "");
    EXPECT_EQ(device_config::add_network(config, "B", std::string(64, 'F')), "");
}

TEST(DeviceConfig, RemovesNetworksButNotTheLast)
{
    Config config = sample();
    EXPECT_EQ(device_config::remove_network(config, "Nowhere"), "no such network");
    EXPECT_EQ(device_config::remove_network(config, "Church WiFi"), "");
    EXPECT_EQ(config.networks, (std::vector<Network>{{"Office", "spiritual songs"}}));
    EXPECT_EQ(device_config::remove_network(config, "Office"), "it's the only network: add another first");
    EXPECT_EQ(config.networks.size(), 1u);
}

TEST(DeviceConfig, SetsTheHost)
{
    Config config = sample();
    // As long as a Worker preview's alias host can be
    const std::string preview = "claude-project-thread-v6irt4-1-config-hymnboard.some-account.workers.dev";
    EXPECT_EQ(device_config::set_host(config, preview), "");
    EXPECT_EQ(config.host, preview);
    const std::string longest =
        std::string(63, 'a') + "." + std::string(63, 'b') + "." + std::string(63, 'c') + "." + std::string(61, 'd');
    EXPECT_EQ(longest.length(), 253u);
    EXPECT_EQ(device_config::set_host(config, longest), "");
    EXPECT_EQ(device_config::set_host(config, longest + "e"), "a host name is at most 253 characters");
    for (const auto *bad : {"bad/host", ".", "-", "a..b", "x.io.", ".x.io", "-a.io", "a-.io", "a_b.io", "a b"})
    {
        EXPECT_EQ(device_config::set_host(config, bad),
                  "a host name is labels of letters, digits and inner hyphens, between dots")
            << bad;
    }
    EXPECT_EQ(device_config::set_host(config, std::string(64, 'a') + ".io"),
              "a host name is labels of letters, digits and inner hyphens, between dots");
    EXPECT_EQ(device_config::set_host(config, "x-1.Example.ORG"), "");
    for (const auto *single : {"localhost", "Default", "defualt"})
    {
        EXPECT_EQ(device_config::set_host(config, single),
                  "a host name has a dot: `server default` for the build's server")
            << single;
    }
    EXPECT_EQ(device_config::set_host(config, ""), "");
    EXPECT_EQ(config.host, "");
}

TEST(DeviceConfig, SetsTheSecretFromHex)
{
    Config config;
    EXPECT_EQ(device_config::set_secret(config, "00"), "a secret is 64 hex digits");
    EXPECT_EQ(device_config::set_secret(config, std::string(63, 'a') + "g"), "a secret is 64 hex digits");
    EXPECT_FALSE(config.secret);
    EXPECT_EQ(device_config::set_secret(config, "0123456789abcdefABCDEF" + std::string(42, '0')), "");
    ASSERT_TRUE(config.secret);
    EXPECT_EQ((*config.secret)[0], 0x01);
    EXPECT_EQ((*config.secret)[7], 0xef);
    EXPECT_EQ((*config.secret)[10], 0xef);
    EXPECT_EQ((*config.secret)[31], 0x00);
}

RC_GTEST_PROP(DeviceConfigProps, AnyConfigRoundTrips, ())
{
    const auto config = *any_config();
    const auto bytes = encode(config);
    RC_ASSERT(decode(bytes.data()) == config);
}

RC_GTEST_PROP(DeviceConfigProps, AnyCorruptionIsCaught, ())
{
    // Any change of up to 32 bits is caught by the CRC (or decodes to the same
    // config, if it only touched padding... which the CRC covers too)
    const auto config = *any_config();
    auto bytes = encode(config);
    const auto at = *rc::gen::inRange<size_t>(0, bytes.size());
    const auto flip = *rc::gen::inRange<int>(1, 256);
    bytes[at] = static_cast<uint8_t>(bytes[at] ^ flip);
    RC_ASSERT(!decode(bytes.data()));
}

RC_GTEST_PROP(DeviceConfigProps, AnyBytesDecodeSafely, (const std::array<uint8_t, 1024> &bytes))
{
    // Whatever's in flash, decode never reads past it and anything it accepts
    // encodes back to the same bytes
    const auto config = decode(bytes.data());
    if (config)
    {
        RC_ASSERT(decode(encode(*config).data()) == config);
    }
}

RC_GTEST_PROP(DeviceConfigProps, ValidRecordsWithAnyFieldsDecodeSafely, ())
{
    // Random bytes almost never pass the CRC; sealing them does, so this
    // exercises decode's own checks
    auto bytes = *rc::gen::arbitrary<std::array<uint8_t, 1024>>();
    const auto base = encode(*any_config());
    std::copy(base.begin(), base.begin() + 5, bytes.begin());
    reseal(bytes);
    const auto config = decode(bytes.data());
    if (config)
    {
        RC_ASSERT(config->networks.size() <= device_config::MAX_NETWORKS);
        RC_ASSERT(decode(encode(*config).data()) == config);
    }
}

RC_GTEST_PROP(DeviceConfigProps, EditsKeepTheConfigValid, ())
{
    // Whatever the edits, what they leave encodes and decodes
    Config config = *any_config();
    const auto edits = *rc::gen::container<std::vector<std::tuple<int, std::string, std::string>>>(
        rc::gen::tuple(rc::gen::inRange(0, 4), rc::gen::arbitrary<std::string>(), rc::gen::arbitrary<std::string>()));
    for (const auto &[kind, a, b] : edits)
    {
        switch (kind)
        {
        case 0:
            device_config::add_network(config, a, b);
            break;
        case 1:
            device_config::remove_network(config, a);
            break;
        case 2:
            device_config::set_host(config, a);
            break;
        default:
            device_config::set_secret(config, a);
            break;
        }
        RC_ASSERT(config.networks.size() <= device_config::MAX_NETWORKS);
        const auto bytes = encode(config);
        RC_ASSERT(decode(bytes.data()) == config);
    }
}

namespace
{

// The config's flash sector, as the board's flash would do it: an erase sets
// bytes to 0xFF, a program can only clear bits
struct Sector
{
    std::array<uint8_t, device_config::SECTOR_BYTES> bytes;
    int erases = 0;

    Sector()
    {
        bytes.fill(0xFF);
    }

    // Saves `config`, unless a power cut stops the program after `cut_at` of
    // the record's bytes. Returns the write it planned, if any.
    std::optional<device_config::Write> save(const Config &config, size_t cut_at = device_config::RECORD_BYTES)
    {
        auto write = device_config::plan_save(bytes.data(), config);
        if (!write)
        {
            return write;
        }
        if (write->erase_first)
        {
            bytes.fill(0xFF);
            erases++;
        }
        for (size_t i = 0; i < cut_at; i++)
        {
            bytes[write->slot * device_config::RECORD_BYTES + i] &= write->record[i];
        }
        return write;
    }

    std::optional<Config> load() const
    {
        const auto found = device_config::newest(bytes.data());
        if (!found)
        {
            return std::nullopt;
        }
        return found->decoded.config;
    }
};

Config numbered(int n)
{
    Config config;
    device_config::add_network(config, "Network " + std::to_string(n), "password");
    return config;
}

} // namespace

TEST(ConfigSector, AnErasedSectorHasNoConfig)
{
    const Sector sector;
    EXPECT_FALSE(sector.load());
}

TEST(ConfigSector, SavesIntoEachSlotInTurnAndErasesOnlyWhenFull)
{
    Sector sector;
    for (int n = 0; n < 9; n++)
    {
        const auto write = sector.save(numbered(n));
        ASSERT_TRUE(write) << n;
        EXPECT_EQ(write->slot, static_cast<size_t>(n % 4)) << n;
        EXPECT_EQ(write->erase_first, n == 4 || n == 8) << n;
        EXPECT_EQ(sector.load(), numbered(n)) << n;
    }
    EXPECT_EQ(sector.erases, 2);
}

TEST(ConfigSector, ErasesASectorItCantRead)
{
    Sector sector;
    sector.bytes.fill(0);
    const auto write = sector.save(numbered(1));
    ASSERT_TRUE(write);
    EXPECT_TRUE(write->erase_first);
    EXPECT_EQ(sector.load(), numbered(1));
}

TEST(ConfigSector, APowerCutWhileWritingASlotKeepsTheLastConfig)
{
    Sector sector;
    sector.save(numbered(1));
    sector.save(numbered(2), 32);
    EXPECT_EQ(sector.load(), numbered(1));
    // The next save goes past the torn slot, rather than erase the good one
    auto write = sector.save(numbered(3));
    ASSERT_TRUE(write);
    EXPECT_FALSE(write->erase_first);
    EXPECT_EQ(write->slot, 2u);
    EXPECT_EQ(sector.load(), numbered(3));
    sector.save(numbered(4));
    // ...and erases only once the sector's full
    write = sector.save(numbered(5));
    ASSERT_TRUE(write);
    EXPECT_TRUE(write->erase_first);
    EXPECT_EQ(sector.load(), numbered(5));
}

TEST(ConfigSector, SavingTheSameConfigWritesNothing)
{
    Sector sector;
    // None is the same as an empty one
    EXPECT_FALSE(sector.save(Config{}));
    sector.save(numbered(1));
    EXPECT_FALSE(sector.save(numbered(1)));
    EXPECT_EQ(sector.load(), numbered(1));
}

TEST(ConfigSector, SavingOverARecordThisFirmwareCantFullyReadWritesIt)
{
    // A later format, or a host this firmware wouldn't take: the same config
    // as it reads it is still saved, so `server default` after a rollback
    // really does reset the server
    for (const auto &spoil : std::vector<std::function<void(RecordBytes &)>>{
             [](RecordBytes &bytes) { bytes[FORMAT_AT] = 2; },
             [](RecordBytes &bytes) { bytes[HOST_AT] = '_'; },
         })
    {
        Sector sector;
        auto bytes = device_config::encode(sample(), 1);
        spoil(bytes);
        reseal(bytes);
        std::copy(bytes.begin(), bytes.end(), sector.bytes.begin());
        const auto as_read = sector.load();
        ASSERT_TRUE(as_read);
        const auto write = sector.save(*as_read);
        ASSERT_TRUE(write);
        EXPECT_EQ(write->slot, 1u);
        EXPECT_EQ(sector.load(), as_read);
    }
}

RC_GTEST_PROP(ConfigSectorProps, APowerCutAnywhereLeavesTheOldConfigOrTheNew, ())
{
    // After any run of saves, a save cut short anywhere leaves the config it
    // replaced, unless the sector was full and had to be erased first
    Sector sector;
    const auto saves = *rc::gen::inRange(0, 12);
    for (int n = 0; n < saves; n++)
    {
        sector.save(numbered(n));
    }
    const auto before = sector.load();
    const auto cut_at = *rc::gen::inRange<size_t>(0, device_config::RECORD_BYTES + 1);
    const auto write = sector.save(numbered(100), cut_at);
    RC_ASSERT(write);
    const auto after = sector.load();
    if (cut_at == device_config::RECORD_BYTES)
    {
        RC_ASSERT(after == numbered(100));
    }
    else if (write->erase_first)
    {
        RC_ASSERT(!after);
    }
    else
    {
        RC_ASSERT(after == before);
    }
    // ...and the next save works either way
    sector.save(numbered(200));
    RC_ASSERT(sector.load() == numbered(200));
}

TEST(DeviceConfigSeeded, GivesABoardWithNoneTheBuildsNetworksAndASecret)
{
    const std::vector<Network> build = {{"Build A", "passphrase A"}, {"Build B", "passphrase B"}};
    Secret secret{};
    secret.fill(0xAB);
    const auto seeded = device_config::seeded(Config{}, build, secret);
    ASSERT_TRUE(seeded.has_value());
    EXPECT_EQ(seeded->networks, build);
    EXPECT_EQ(seeded->secret, secret);
    EXPECT_EQ(seeded->host, "");
}

TEST(DeviceConfigSeeded, KeepsWhatABoardHas)
{
    Config config;
    ASSERT_EQ(device_config::add_network(config, "Own", "own passphrase"), "");
    ASSERT_EQ(device_config::set_secret(config, std::string(64, '1')), "");
    Secret secret{};
    secret.fill(0xAB);
    // Its own networks, not the build's as well; its own secret
    EXPECT_FALSE(device_config::seeded(config, {{"Build", "passphrase"}}, secret).has_value());

    // Only the missing part
    Config no_secret = config;
    no_secret.secret.reset();
    const auto with_secret = device_config::seeded(no_secret, {{"Build", "passphrase"}}, secret);
    ASSERT_TRUE(with_secret.has_value());
    EXPECT_EQ(with_secret->networks, config.networks);
    EXPECT_EQ(with_secret->secret, secret);
}

TEST(DeviceConfigSeeded, TakesTheBuildsNetworksOnlyIfItTakesEveryOne)
{
    std::vector<Network> build;
    for (size_t i = 0; i < device_config::MAX_NETWORKS; i++)
    {
        build.push_back({"Net " + std::to_string(i), "passphrase"});
    }
    const Secret secret{};
    const auto all = device_config::seeded(Config{}, build, secret);
    ASSERT_TRUE(all.has_value());
    EXPECT_EQ(all->networks, build);

    // One too many, or one it won't take: none, and only the secret
    auto too_many = build;
    too_many.push_back({"Net 4", "passphrase"});
    auto refused = build;
    refused.back().passphrase = "1234567";
    for (const auto &networks : {too_many, refused})
    {
        const auto seeded = device_config::seeded(Config{}, networks, secret);
        ASSERT_TRUE(seeded.has_value());
        EXPECT_TRUE(seeded->networks.empty());
        EXPECT_EQ(seeded->secret, secret);
    }
}

TEST(DeviceConfigSeeded, ABuildWithoutNetworksGivesOnlyASecret)
{
    Secret secret{};
    secret.fill(1);
    const auto seeded = device_config::seeded(Config{}, {}, secret);
    ASSERT_TRUE(seeded.has_value());
    EXPECT_TRUE(seeded->networks.empty());
    EXPECT_EQ(seeded->secret, secret);
}

TEST(DeviceConfigSecretHex, IsWhatSetSecretTakes)
{
    Secret secret{};
    for (size_t i = 0; i < secret.size(); i++)
    {
        secret.at(i) = static_cast<uint8_t>(i * 37);
    }
    const auto hex = device_config::secret_hex(secret);
    EXPECT_EQ(hex.substr(0, 6), "00254a");
    Config config;
    ASSERT_EQ(device_config::set_secret(config, hex), "");
    EXPECT_EQ(config.secret, secret);
}
