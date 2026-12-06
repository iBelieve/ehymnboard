#include "signed_image.h"

#include <string>

#include <gtest/gtest.h>
#include <rapidcheck/gtest.h>

using signed_image::check;
using signed_image::decode;
using signed_image::encode;
using signed_image::Trailer;
using signed_image::Wanted;

namespace
{

Trailer sample()
{
    Trailer trailer;
    trailer.slot = 1;
    trailer.release = 1764720000;
    trailer.binary_bytes = 600000;
    trailer.version = "a0e76ad";
    for (size_t i = 0; i < trailer.signature.size(); i++)
    {
        trailer.signature[i] = static_cast<uint8_t>(i + 1);
    }
    return trailer;
}

// The whole image's size for a binary of `binary_bytes`
size_t image_bytes(size_t binary_bytes)
{
    return (binary_bytes + 255) / 256 * 256 + signed_image::TRAILER_BYTES;
}

const Wanted WANTED{1, "a0e76ad", 1764720000};

} // namespace

TEST(SignedImage, RoundTrips)
{
    const auto bytes = encode(sample());
    EXPECT_EQ(decode(bytes.data()), sample());
}

TEST(SignedImage, HasTheLayoutOtaImagePyWrites)
{
    // As cmake/ota_image.py `sign` and the emulator's ota-image.ts write it
    const auto bytes = encode(sample());
    EXPECT_EQ(std::string(bytes.begin(), bytes.begin() + 8), std::string("EHBSIG1\0", 8));
    EXPECT_EQ(bytes[8], 1);
    EXPECT_EQ(bytes[12], 1764720000 & 0xFF);
    EXPECT_EQ(bytes[15], 1764720000 >> 24);
    EXPECT_EQ(bytes[16], 600000 & 0xFF);
    EXPECT_EQ(std::string(reinterpret_cast<const char *>(bytes.data() + 20)), "a0e76ad");
    EXPECT_EQ(bytes[192], 1);
    EXPECT_EQ(bytes[255], 64);
}

TEST(SignedImage, OnlyItsOwnFormatDecodes)
{
    signed_image::TrailerBytes erased;
    erased.fill(0xFF);
    EXPECT_FALSE(decode(erased.data()));
    // An AES-encrypted image's trailer, as decrypted with the wrong key
    signed_image::TrailerBytes zeroes{};
    EXPECT_FALSE(decode(zeroes.data()));

    auto bytes = encode(sample());
    bytes[7] = '2';
    EXPECT_FALSE(decode(bytes.data()));

    // An unterminated version
    bytes = encode(sample());
    std::fill_n(bytes.begin() + 20, 48, 'x');
    EXPECT_FALSE(decode(bytes.data()));

    // Anything but zeroes where nothing goes
    for (const size_t at : {9, 11, 100, 191})
    {
        bytes = encode(sample());
        bytes[at] = 1;
        EXPECT_FALSE(decode(bytes.data())) << at;
    }
}

TEST(SignedImage, TakesTheImageTheBoardWants)
{
    EXPECT_EQ(check(sample(), image_bytes(600000), WANTED), "");
    // A later release, too
    auto later = WANTED;
    later.min_release = 1;
    EXPECT_EQ(check(sample(), image_bytes(600000), later), "");
}

TEST(SignedImage, RefusesAnImageNotTheOneWanted)
{
    EXPECT_EQ(check(sample(), image_bytes(600000) + 256, WANTED), "its size doesn't match its trailer");
    EXPECT_EQ(check(sample(), image_bytes(599000), WANTED), "its size doesn't match its trailer");
    auto empty = sample();
    empty.binary_bytes = 0;
    EXPECT_EQ(check(empty, 256, WANTED), "its size doesn't match its trailer");
    // A length that would wrap round in the board's 32-bit size_t
    auto huge = sample();
    huge.binary_bytes = 0xFFFFFFFF;
    EXPECT_EQ(check(huge, 256, WANTED), "its size doesn't match its trailer");

    auto wanted = WANTED;
    wanted.slot = 0;
    EXPECT_EQ(check(sample(), image_bytes(600000), wanted), "it's for the other slot");

    wanted = WANTED;
    wanted.version = "b1f2c3d";
    EXPECT_EQ(check(sample(), image_bytes(600000), wanted), "it's version a0e76ad, not b1f2c3d");

    wanted = WANTED;
    wanted.min_release = sample().release + 1;
    EXPECT_EQ(check(sample(), image_bytes(600000), wanted), "it's an older release than this firmware");
}

RC_GTEST_PROP(SignedImageProps, AnyTrailerRoundTrips,
              (uint8_t slot, uint32_t release, uint32_t binary_bytes, const signed_image::Signature &signature))
{
    Trailer trailer;
    trailer.slot = slot;
    trailer.release = release;
    trailer.binary_bytes = binary_bytes;
    trailer.version = *rc::gen::container<std::string>(rc::gen::inRange<char>(1, 127));
    trailer.version.resize(std::min<size_t>(trailer.version.size(), 47));
    trailer.signature = signature;
    const auto bytes = encode(trailer);
    RC_ASSERT(decode(bytes.data()) == trailer);
}

RC_GTEST_PROP(SignedImageProps, AnyBytesDecodeSafely, (const signed_image::TrailerBytes &noise))
{
    // Random bytes all but never start with the magic, so also a trailer with
    // a few of its bytes changed, which decodes or not by where they are
    auto bytes = noise;
    if (*rc::gen::arbitrary<bool>())
    {
        bytes = encode(sample());
        const auto changes = *rc::gen::inRange<size_t>(0, 4);
        for (size_t i = 0; i < changes; i++)
        {
            bytes[*rc::gen::inRange<size_t>(0, bytes.size())] = *rc::gen::arbitrary<uint8_t>();
        }
    }
    const auto trailer = decode(bytes.data());
    if (trailer)
    {
        RC_ASSERT(encode(*trailer) == bytes);
    }
}
