#include "device_config.h"

#include <string>

#include <gtest/gtest.h>
#include <rapidcheck/gtest.h>

#include "boot_control.h"

using device_config::Config;
using device_config::decode;
using device_config::encode;
using device_config::Network;
using device_config::RecordBytes;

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
    return rc::gen::suchThat(rc::gen::container<std::string>(rc::gen::inRange<char>(1, 127)),
                             [](const std::string &s) { return !s.empty() && s.length() <= 32; });
}

rc::Gen<std::string> any_host()
{
    return rc::gen::suchThat(rc::gen::container<std::string>(rc::gen::element('a', 'z', 'Q', '0', '9', '.', '-')),
                             [](const std::string &s) { return s.length() <= 63; });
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

TEST(DeviceConfig, AnotherFormatIsNoConfig)
{
    auto bytes = encode(sample());
    bytes[4] = 2;
    reseal(bytes);
    EXPECT_FALSE(decode(bytes.data()));
}

TEST(DeviceConfig, TooManyNetworksIsNoConfig)
{
    auto bytes = encode(sample());
    bytes[5] = 5;
    reseal(bytes);
    EXPECT_FALSE(decode(bytes.data()));
}

TEST(DeviceConfig, AnUnterminatedSsidIsNoConfig)
{
    auto bytes = encode(sample());
    std::fill(bytes.begin() + 8, bytes.begin() + 8 + 33, 'x');
    reseal(bytes);
    EXPECT_FALSE(decode(bytes.data()));
}

TEST(DeviceConfig, AnInvalidPassphraseIsNoConfig)
{
    auto bytes = encode(sample());
    // The first network's passphrase, cut to 3 characters
    bytes[8 + 33 + 3] = 0;
    reseal(bytes);
    EXPECT_FALSE(decode(bytes.data()));
}

TEST(DeviceConfig, ADuplicateNetworkIsNoConfig)
{
    Config config = sample();
    config.networks[1].ssid = config.networks[0].ssid;
    auto bytes = encode(config);
    EXPECT_FALSE(decode(bytes.data()));
}

TEST(DeviceConfig, AnInvalidHostIsNoConfig)
{
    Config config = sample();
    config.host = "bad host";
    auto bytes = encode(config);
    EXPECT_FALSE(decode(bytes.data()));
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
    EXPECT_EQ(device_config::add_network(config, std::string("a\0b", 3), "password"), "an SSID can't hold a NUL");
    EXPECT_EQ(device_config::add_network(config, std::string(32, 'x'), "password"), "");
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
    EXPECT_EQ(device_config::set_host(config, "preview-1.hymnboard.workers.dev"), "");
    EXPECT_EQ(config.host, "preview-1.hymnboard.workers.dev");
    EXPECT_EQ(device_config::set_host(config, "bad/host"), "a host name is letters, digits, dots and hyphens");
    EXPECT_EQ(device_config::set_host(config, std::string(64, 'a')), "a host name is at most 63 characters");
    EXPECT_EQ(config.host, "preview-1.hymnboard.workers.dev");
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

RC_GTEST_PROP(DeviceConfigProps, AnyBytesDecodeSafely, (const std::array<uint8_t, 512> &bytes))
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
    auto bytes = *rc::gen::arbitrary<std::array<uint8_t, 512>>();
    const auto base = encode(*any_config());
    std::copy(base.begin(), base.begin() + 8, bytes.begin());
    bytes[5] = static_cast<uint8_t>(*rc::gen::inRange(0, 6));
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
