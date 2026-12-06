#include "http_headers.h"
#include "state.h"

#include <cstring>
#include <stdexcept>
#include <string>

#include <gtest/gtest.h>
#include <rapidcheck/gtest.h>

namespace
{

rc::Gen<std::string> etag()
{
    return rc::gen::container<std::string>(*rc::gen::inRange(0, 41), rc::gen::inRange('0', 'z'));
}

} // namespace

TEST(SavedState, InitialStateIsValidAndEmpty)
{
    const auto state = SavedState::initial();

    EXPECT_TRUE(state.is_valid());
    EXPECT_FALSE(state.is_wrong_version());
    EXPECT_EQ(state.write_count, 1);
    EXPECT_STREQ(state.etag1, "");
    EXPECT_STREQ(state.etag2, "");
    EXPECT_STREQ(state.etag3, "");
}

TEST(SavedState, ErasedFlashIsInvalid)
{
    // Erased flash reads as all 0xFF.
    SavedState state;
    std::memset(static_cast<void *>(&state), 0xFF, sizeof(state));

    EXPECT_FALSE(state.is_valid());
}

TEST(SavedState, OlderLayoutIsWrongVersion)
{
    SavedState state;
    state.version = STATE_VERSION - 1;

    EXPECT_TRUE(state.is_valid());
    EXPECT_TRUE(state.is_wrong_version());
}

TEST(SavedState, UpdateKeepsEtagsAndCountsWrites)
{
    const SavedState first;
    const SavedState second(&first, "aaa", "bbb", "2e16e58b5d7ca51f8e5972e3de922816bab545bf");

    EXPECT_EQ(second.write_count, 2);
    EXPECT_STREQ(second.etag1, "aaa");
    EXPECT_STREQ(second.etag2, "bbb");
    EXPECT_STREQ(second.etag3, "2e16e58b5d7ca51f8e5972e3de922816bab545bf");
    EXPECT_TRUE(second.is_valid());
}

TEST(SavedState, RejectsOversizedEtag)
{
    const SavedState first;

    EXPECT_THROW(SavedState(&first, std::string(41, 'a'), "", ""), std::logic_error);
    EXPECT_THROW(SavedState(&first, "", std::string(41, 'a'), ""), std::logic_error);
    EXPECT_THROW(SavedState(&first, "", "", std::string(41, 'a')), std::logic_error);
}

RC_GTEST_PROP(SavedState, RoundTripsAnyEtagThatFits, ())
{
    const auto writes = *rc::gen::inRange(0, 1000000);
    const auto etag1 = *etag();
    const auto etag2 = *etag();
    const auto etag3 = *etag();

    SavedState prev;
    prev.write_count = writes;

    const SavedState next(&prev, etag1, etag2, etag3);

    RC_ASSERT(next.write_count == writes + 1);
    RC_ASSERT(std::string(next.etag1) == etag1);
    RC_ASSERT(std::string(next.etag2) == etag2);
    RC_ASSERT(std::string(next.etag3) == etag3);
    RC_ASSERT(next.is_valid());
    RC_ASSERT(!next.is_wrong_version());
}

TEST(SavedState, InitialStateHasNoOtaHistory)
{
    const auto state = SavedState::initial();

    EXPECT_EQ(state.attempted_version(), "");
    EXPECT_EQ(state.rejected_version(), "");
}

// The OTA notes that firmware from before the A/B bootloader saves
static SavedState with_ota(SavedState state, const std::string &attempted, const std::string &rejected)
{
    std::memset(state.ota_attempted_version, 0, sizeof(state.ota_attempted_version));
    std::memset(state.ota_rejected_version, 0, sizeof(state.ota_rejected_version));
    attempted.copy(state.ota_attempted_version, sizeof(state.ota_attempted_version) - 1);
    rejected.copy(state.ota_rejected_version, sizeof(state.ota_rejected_version) - 1);
    return state;
}

RC_GTEST_PROP(SavedState, ScreenUpdateCarriesOverOlderFirmwaresOtaNotes, ())
{
    // pico_fota_bootloader may roll this firmware back, and the older one
    // reads them to reject it
    const auto version = [] {
        return rc::gen::container<std::string>(*rc::gen::inRange<std::size_t>(0, OTA_VERSION_SIZE),
                                               rc::gen::inRange('0', 'z'));
    };
    const auto attempted = *version();
    const auto rejected = *version();
    const auto first = with_ota(SavedState(), attempted, rejected);

    const SavedState second(&first, "aaa", "", "");

    RC_ASSERT(second.attempted_version() == attempted);
    RC_ASSERT(second.rejected_version() == rejected);
}

TEST(SavedState, UnterminatedFlashStringsAreCut)
{
    // Corrupt flash with no terminators reads as the longest string that fits
    SavedState state;
    std::memset(state.ota_attempted_version, 'a', sizeof(state.ota_attempted_version));

    EXPECT_EQ(state.attempted_version(), std::string(OTA_VERSION_SIZE - 1, 'a'));
    EXPECT_EQ(SavedState(&state, "", "", "").attempted_version(), std::string(OTA_VERSION_SIZE - 1, 'a'));
}

TEST(SavedState, UnterminatedEtagsAreCut)
{
    // As a program cut short leaves them: erased flash after the header
    SavedState state;
    std::memset(state.etag1, 0xFF, sizeof(state.etag1));
    std::memset(state.etag2, 'b', sizeof(state.etag2));
    std::memset(state.etag3, 0xFF, sizeof(state.etag3));

    const auto etags = state.etags();

    EXPECT_EQ(etags[0], std::string(MAX_ETAG_LENGTH, '\xFF'));
    EXPECT_EQ(etags[1], std::string(MAX_ETAG_LENGTH, 'b'));
    EXPECT_EQ(etags[2], std::string(MAX_ETAG_LENGTH, '\xFF'));
    // Each fits the next save
    EXPECT_STREQ(SavedState(&state, etags[0], etags[1], etags[2]).etag2, std::string(MAX_ETAG_LENGTH, 'b').c_str());
}

TEST(SavedState, EtagsReadsTheThreeFields)
{
    const SavedState first;
    const SavedState state(&first, "aaa", "", "!ccc");

    EXPECT_EQ(state.etags(), (std::array<std::string, 3>{"aaa", "", "!ccc"}));
}

TEST(SavedState, ResetKeepsOtaHistoryFromAnotherLayout)
{
    // A rolled back update that saved a newer layout must still be rejected
    const SavedState first;
    auto newer = with_ota(SavedState(&first, "aaa", "bbb", "ccc"), "v3", "v1");
    newer.version = STATE_VERSION + 1;

    const auto state = newer.reset();

    EXPECT_FALSE(state.is_wrong_version());
    EXPECT_EQ(state.write_count, 1);
    EXPECT_STREQ(state.etag1, "");
    EXPECT_EQ(state.attempted_version(), "v3");
    EXPECT_EQ(state.rejected_version(), "v1");
}

TEST(SavedState, ResetDropsWhatALayoutWithoutOtaHasThere)
{
    SavedState older;
    older.version = OTA_STATE_SINCE_VERSION - 1;
    std::memset(older.ota_attempted_version, 'x', sizeof(older.ota_attempted_version));

    const auto state = older.reset();

    EXPECT_EQ(state.attempted_version(), "");
    EXPECT_EQ(state.rejected_version(), "");
}

TEST(GaveUp, KeepsTheStartOfAnEtagAndMatchesOnlyThatImage)
{
    const std::string etag(MAX_ETAG_LENGTH, 'a');
    const auto gave_up = gave_up_on(etag);
    EXPECT_EQ(gave_up.size(), MAX_ETAG_LENGTH - 1);
    EXPECT_TRUE(is_gave_up(gave_up, etag));
    EXPECT_FALSE(is_gave_up(gave_up, std::string(MAX_ETAG_LENGTH, 'b')));
    EXPECT_FALSE(is_gave_up("", ""));
    EXPECT_FALSE(is_gave_up("", "abc"));
    EXPECT_TRUE(is_gave_up(gave_up_on("abc"), "abc"));
    EXPECT_FALSE(is_gave_up(gave_up_on("ab"), "abc"));
}

TEST(GaveUp, SavedEtagHoldsTheShownEtagOrTheMarkedGaveUpOne)
{
    EXPECT_EQ(saved_etag("abc", ""), "abc");
    EXPECT_EQ(saved_etag("", "def"), "!def");
    std::string shown = "x";
    std::string gave_up = "y";
    load_saved_etag("abc", shown, gave_up);
    EXPECT_EQ(shown, "abc");
    EXPECT_EQ(gave_up, "");
    load_saved_etag("!def", shown, gave_up);
    EXPECT_EQ(shown, "");
    EXPECT_EQ(gave_up, "def");
    load_saved_etag("", shown, gave_up);
    EXPECT_EQ(shown, "");
    EXPECT_EQ(gave_up, "");
}

RC_GTEST_PROP(GaveUp, ASavedEtagFitsAndLoadsBack, ())
{
    const auto shown = *etag();
    const auto image = *etag();
    const auto gave_up = shown.empty() ? gave_up_on(image) : std::string();
    const auto saved = saved_etag(shown, gave_up);
    RC_ASSERT(saved.size() <= MAX_ETAG_LENGTH);
    // Fits the saved state's field
    const SavedState first;
    const SavedState state(&first, saved, "", "");
    std::string loaded_shown;
    std::string loaded_gave_up;
    load_saved_etag(state.etag1, loaded_shown, loaded_gave_up);
    RC_ASSERT(loaded_shown == shown);
    RC_ASSERT(loaded_gave_up == gave_up);
    if (!gave_up.empty())
    {
        RC_ASSERT(is_gave_up(loaded_gave_up, image));
    }
}
