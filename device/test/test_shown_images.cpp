#include "shown_images.h"

#include <array>
#include <vector>

#include <gtest/gtest.h>
#include <rapidcheck/gtest.h>

namespace
{

constexpr std::size_t PANEL_BYTES = IMAGE_BYTES;

void push_varint(std::vector<uint8_t> &packed, std::size_t value)
{
    while (value >= 0x80U)
    {
        packed.push_back(static_cast<uint8_t>(0x80U | (value & 0x7FU)));
        value >>= 7U;
    }
    packed.push_back(static_cast<uint8_t>(value));
}

// Packs an image as the server does (web/src/shared/pixel-runs.ts), a bit at a time
std::vector<uint8_t> pack(const std::vector<uint8_t> &image)
{
    std::vector<uint8_t> packed;
    unsigned bit = 1;
    std::size_t length = 0;
    for (const uint8_t byte : image)
    {
        for (unsigned b = 8; b-- > 0;)
        {
            if (((static_cast<unsigned>(byte) >> b) & 1U) == bit)
            {
                length++;
                continue;
            }
            push_varint(packed, length);
            bit ^= 1U;
            length = 1;
        }
    }
    push_varint(packed, length);
    return packed;
}

std::vector<uint8_t> unpack(PackedImage packed, std::size_t size, bool &ok)
{
    std::vector<uint8_t> image;
    ok = unpack_pixel_runs(packed, size, [&image](const uint8_t *chunk, std::size_t length) {
        EXPECT_GT(length, 0U);
        EXPECT_LE(length, UNPACK_CHUNK_BYTES);
        image.insert(image.end(), chunk, chunk + length);
    });
    return image;
}

std::vector<uint8_t> unpack(const std::vector<uint8_t> &packed, std::size_t size, bool &ok)
{
    return unpack(packed_image(packed), size, ok);
}

// Whether a vector of bytes unpacks to a screen
bool is_screen(const std::vector<uint8_t> &packed)
{
    return is_packed_image(packed_image(packed));
}

// A white panel with black bars across it, like lines of large text
std::vector<uint8_t> panel_with_bars(std::size_t bars)
{
    std::vector<uint8_t> image(PANEL_BYTES, 0xFF);
    for (std::size_t bar = 0; bar < bars; bar++)
    {
        for (std::size_t row = 0; row < 40; row++)
        {
            for (std::size_t col = 10; col < 100; col++)
            {
                image.at((100 + bar * 120 + row) * 120 + col) = (col % 7 == 0) ? 0x0F : 0x00;
            }
        }
    }
    return image;
}

// Images that are mostly runs, with some noise, as screens of text are
rc::Gen<std::vector<uint8_t>> image()
{
    return rc::gen::container<std::vector<uint8_t>>(rc::gen::weightedOneOf<uint8_t>(
        {{4, rc::gen::just<uint8_t>(0xFF)}, {3, rc::gen::just<uint8_t>(0x00)}, {2, rc::gen::arbitrary<uint8_t>()}}));
}

} // namespace

// The same examples as the server's tests (web/test/pixel-runs.test.ts), so
// both ends agree on the format
TEST(PixelRuns, UnpacksAWhitePanelFromOneRun)
{
    // 652,800 white pixels: one varint
    bool ok = false;
    EXPECT_EQ(unpack({0x80, 0xEC, 0x27}, PANEL_BYTES, ok), std::vector<uint8_t>(PANEL_BYTES, 0xFF));
    EXPECT_TRUE(ok);
}

TEST(PixelRuns, StartsWithAnEmptyRunOfWhiteForABlackFirstPixel)
{
    bool ok = false;
    EXPECT_EQ(unpack({0, 1, 15}, 2, ok), (std::vector<uint8_t>{0x7F, 0xFF}));
    EXPECT_TRUE(ok);
    EXPECT_EQ(pack({0x7F, 0xFF}), (std::vector<uint8_t>{0, 1, 15}));
}

TEST(PixelRuns, UnpacksScreensOfTextFromAFewKB)
{
    const auto image = panel_with_bars(4);
    const auto packed = pack(image);
    EXPECT_LT(packed.size(), 8000U);
    bool ok = false;
    EXPECT_EQ(unpack(packed, image.size(), ok), image);
    EXPECT_TRUE(ok);
    EXPECT_TRUE(is_screen(packed));
}

TEST(PixelRuns, KnowsAScreenFromAnythingElse)
{
    EXPECT_TRUE(is_screen({0x80, 0xEC, 0x27}));
    // One pixel short, one too many, cut short, and nothing at all
    EXPECT_FALSE(is_screen({0xFF, 0xEB, 0x27}));
    EXPECT_FALSE(is_screen({0x80, 0xEC, 0x27, 1}));
    EXPECT_FALSE(is_screen({0x80, 0xEC}));
    EXPECT_FALSE(is_screen(std::vector<uint8_t>{}));
    // The raw image, as a server that doesn't pack it would send
    EXPECT_FALSE(is_screen(panel_with_bars(2)));
}

RC_GTEST_PROP(PixelRuns, UnpacksWhatWasPacked, ())
{
    const auto original = *image();
    bool ok = false;
    RC_ASSERT(unpack(pack(original), original.size(), ok) == original);
    RC_ASSERT(ok);
}

RC_GTEST_PROP(PixelRuns, RejectsPackedImagesOfAnotherSize, ())
{
    const auto original = *image().as("image");
    const auto other = *rc::gen::suchThat(rc::gen::inRange<std::size_t>(0, 200),
                                          [&original](std::size_t s) { return s != original.size(); });
    bool ok = true;
    unpack(pack(original), other, ok);
    RC_ASSERT(!ok);
}

RC_GTEST_PROP(PixelRuns, NeverOverrunsOnGarbage, (const std::vector<uint8_t> &garbage))
{
    const auto size = *rc::gen::inRange<std::size_t>(0, 100);
    bool ok = false;
    const auto image = unpack(garbage, size, ok);
    RC_ASSERT(image.size() <= size);
    RC_ASSERT(!ok || image.size() == size);
}

TEST(PixelRuns, RejectsACutShortVarint)
{
    bool ok = true;
    unpack({0x80}, 1, ok);
    EXPECT_FALSE(ok);
    // Five varint bytes is more than any panel needs
    unpack({0x80, 0x80, 0x80, 0x80, 0x00}, 1, ok);
    EXPECT_FALSE(ok);
}

// Checks that no panel's image is known, so each one's next update is full
static void expect_none_kept(const ShownImages &shown)
{
    for (std::size_t screen = 0; screen < SCREEN_COUNT; screen++)
    {
        EXPECT_FALSE(shown.for_partial(screen)) << "screen " << screen + 1;
    }
    EXPECT_EQ(shown.packed_bytes(), 0U);
}

// Draws every screen fully, as after a boot
static void draw_all_fully(ShownImages &shown, const std::vector<uint8_t> &image)
{
    for (std::size_t screen = 0; screen < SCREEN_COUNT; screen++)
    {
        shown.loaded(screen, packed_image(pack(image)));
        shown.drawn(screen, false);
    }
}

TEST(ShownImages, NeedsAFullUpdateFirst)
{
    ShownImages shown;
    expect_none_kept(shown);
}

TEST(ShownImages, KeepsWhatAPanelShowsForItsNextPartialUpdate)
{
    ShownImages shown;
    const auto image = panel_with_bars(2);
    shown.loaded(1, packed_image(pack(image)));
    shown.drawn(1, false);
    ASSERT_TRUE(shown.for_partial(1));
    EXPECT_FALSE(shown.for_partial(0));
    bool ok = false;
    EXPECT_EQ(unpack(*shown.for_partial(1), image.size(), ok), image);
    EXPECT_TRUE(ok);
    EXPECT_EQ(shown.packed_bytes(), shown.for_partial(1)->size);
}

TEST(ShownImages, MakesEveryFifthUpdateAFullOne)
{
    ShownImages shown;
    const auto image = panel_with_bars(1);
    shown.loaded(0, packed_image(pack(image)));
    shown.drawn(0, false);
    for (int i = 0; i < ShownImages::PARTIALS_BEFORE_FULL; i++)
    {
        ASSERT_TRUE(shown.for_partial(0)) << "partial update " << i + 1;
        shown.loaded(0, packed_image(pack(image)));
        shown.drawn(0, true);
    }
    EXPECT_FALSE(shown.for_partial(0));
    // The full update starts the count again
    shown.loaded(0, packed_image(pack(image)));
    shown.drawn(0, false);
    EXPECT_TRUE(shown.for_partial(0));
}

TEST(ShownImages, DropsAnImageThatDoesntFitBesideTheOthers)
{
    ShownImages shown;
    // About 12 KB packed each: two fit the budget, the third doesn't
    std::vector<uint8_t> busy(PANEL_BYTES, 0xFF);
    for (std::size_t i = 0; i < 6000; i++)
    {
        busy.at(i * 8) = 0x00;
    }
    const auto packed = pack(busy);
    ASSERT_LT(2 * packed.size(), ShownImages::BUDGET_BYTES);
    ASSERT_GT(3 * packed.size(), ShownImages::BUDGET_BYTES);
    for (std::size_t screen = 0; screen < SCREEN_COUNT; screen++)
    {
        shown.loaded(screen, packed_image(packed));
        shown.drawn(screen, false);
    }
    EXPECT_TRUE(shown.for_partial(0));
    EXPECT_TRUE(shown.for_partial(1));
    EXPECT_FALSE(shown.for_partial(2));
    EXPECT_LE(shown.packed_bytes(), ShownImages::BUDGET_BYTES);

    // A panel's own old image doesn't count against its new one
    shown.loaded(1, packed_image(packed));
    shown.drawn(1, false);
    EXPECT_TRUE(shown.for_partial(1));
}

TEST(ShownImages, ForgetsEveryPanel)
{
    ShownImages shown;
    draw_all_fully(shown, panel_with_bars(3));
    shown.forget();
    expect_none_kept(shown);
}

TEST(ShownImages, ForgetsOnePanel)
{
    ShownImages shown;
    draw_all_fully(shown, panel_with_bars(3));
    shown.forget(1);
    // Fatal: both are dereferenced below
    ASSERT_TRUE(shown.for_partial(0));
    EXPECT_FALSE(shown.for_partial(1));
    ASSERT_TRUE(shown.for_partial(2));
    EXPECT_EQ(shown.packed_bytes(), shown.for_partial(0)->size + shown.for_partial(2)->size);
}

TEST(ShownImages, KeepsTheOthersIntactWhenOneIsReplaced)
{
    ShownImages shown;
    const std::array<std::vector<uint8_t>, SCREEN_COUNT> images = {panel_with_bars(1), panel_with_bars(2),
                                                                   panel_with_bars(3)};
    for (std::size_t screen = 0; screen < SCREEN_COUNT; screen++)
    {
        shown.loaded(screen, packed_image(pack(images.at(screen))));
    }
    // The first is replaced by a bigger one, which moves the others down and
    // puts it after them
    const auto bigger = panel_with_bars(5);
    shown.loaded(0, packed_image(pack(bigger)));
    for (std::size_t screen = 0; screen < SCREEN_COUNT; screen++)
    {
        const auto kept = shown.for_partial(screen);
        ASSERT_TRUE(kept) << "screen " << screen + 1;
        bool ok = false;
        EXPECT_EQ(unpack(*kept, IMAGE_BYTES, ok), screen == 0 ? bigger : images.at(screen)) << "screen " << screen + 1;
        EXPECT_TRUE(ok);
    }
}
