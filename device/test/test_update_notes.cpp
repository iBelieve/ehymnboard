#include "update_notes.h"

#include <array>
#include <set>
#include <string>

#include <gtest/gtest.h>
#include <rapidcheck/gtest.h>

using boot::Image;
using boot::Record;
using boot::SLOT_A;
using boot::SLOT_B;
using update_notes::Notes;

namespace
{

constexpr Image IMAGE{1000, 0x11};

Record confirmed_with(const Notes &notes, uint8_t slot = SLOT_A)
{
    Record record;
    record.active = slot;
    record.images = {IMAGE, IMAGE};
    return update_notes::with(record, notes);
}

// What the bootloader writes when a trial ends without a commit
Record rolled_back(const Record &trial)
{
    Record record = trial;
    record.active = boot::other_slot(trial.active);
    record.state = boot::State::CONFIRMED;
    record.tries_left = 0;
    record.rolled_back = true;
    return record;
}

} // namespace

TEST(UpdateNotes, NoRecordOrFreshNotesReadEmpty)
{
    EXPECT_EQ(update_notes::read(std::nullopt), Notes{});
    EXPECT_EQ(update_notes::read(Record{}), Notes{});
}

TEST(UpdateNotes, NotesOfAnotherFormatReadEmpty)
{
    Record record = confirmed_with({"v2", true, "v1", "v3"});
    record.notes[0] = 2;
    EXPECT_EQ(update_notes::read(record), Notes{});
}

RC_GTEST_PROP(UpdateNotes, NotesRoundTrip, ())
{
    const auto version = [] {
        return rc::gen::container<std::string>(*rc::gen::inRange<size_t>(0, update_notes::VERSION_BYTES),
                                               rc::gen::inRange('!', '~'));
    };
    const Notes notes{*version(), *rc::gen::arbitrary<bool>(), *version(), *version()};

    const Record record = update_notes::with(Record{}, notes);

    RC_ASSERT(update_notes::read(record) == notes);
    RC_ASSERT(boot::decode(boot::encode(record).data())->notes == record.notes);
}

TEST(UpdateNotes, ALongerVersionIsCut)
{
    const std::string long_version(update_notes::VERSION_BYTES + 5, 'v');
    const Notes notes = update_notes::read(update_notes::with(Record{}, {long_version, false, "", ""}));
    EXPECT_EQ(notes.attempted, long_version.substr(0, update_notes::VERSION_BYTES - 1));
}

TEST(UpdateNotes, InstallingNotesTheAttemptInTheSameRecord)
{
    const Record current = confirmed_with({"", false, "v1", ""});

    const Record record = update_notes::installing(current, SLOT_B, IMAGE, "v2");

    EXPECT_TRUE(boot::on_trial(record, SLOT_B));
    EXPECT_EQ(update_notes::read(record), (Notes{"v2", false, "v1", ""}));
}

TEST(UpdateNotes, InstallingKeepsARetryOnlyForItsVersion)
{
    const Record current = confirmed_with({"", false, "", "v2"});

    EXPECT_EQ(update_notes::read(update_notes::installing(current, SLOT_B, IMAGE, "v2")).retried, "v2");
    EXPECT_EQ(update_notes::read(update_notes::installing(current, SLOT_B, IMAGE, "v3")).retried, "");
}

TEST(UpdateNotes, ReachingTheServerIsNotedOnceAndOnlyOnTrial)
{
    const Record trial = update_notes::installing(confirmed_with({}), SLOT_B, IMAGE, "v2");

    const auto noted = update_notes::reached_server(trial, SLOT_B);
    ASSERT_TRUE(noted.has_value());
    EXPECT_TRUE(update_notes::read(noted).reached_server);
    EXPECT_FALSE(update_notes::reached_server(noted, SLOT_B).has_value());
    EXPECT_FALSE(update_notes::reached_server(trial, SLOT_A).has_value());
    EXPECT_FALSE(update_notes::reached_server(confirmed_with({}), SLOT_A).has_value());
}

TEST(UpdateNotes, AFailureAfterReachingTheServerIsRejected)
{
    const Record trial =
        *update_notes::reached_server(update_notes::installing(confirmed_with({}), SLOT_B, IMAGE, "v2"), SLOT_B);

    const auto rollback = update_notes::rollback(rolled_back(trial), SLOT_A);

    ASSERT_TRUE(rollback.has_value());
    EXPECT_EQ(rollback->version, "v2");
    EXPECT_TRUE(rollback->rejected);
    EXPECT_FALSE(rollback->record.rolled_back);
    EXPECT_EQ(update_notes::read(rollback->record), (Notes{"", false, "v2", ""}));
}

TEST(UpdateNotes, AnAbandonedTrialIsRejected)
{
    const Record trial = update_notes::installing(confirmed_with({}), SLOT_B, IMAGE, "v2");

    const auto abandoned = update_notes::abandoned(trial, SLOT_B);

    ASSERT_TRUE(abandoned.has_value());
    EXPECT_EQ(abandoned->tries_left, 0);
    EXPECT_TRUE(update_notes::rollback(rolled_back(*abandoned), SLOT_A)->rejected);
    EXPECT_FALSE(update_notes::abandoned(confirmed_with({}), SLOT_A).has_value());
}

TEST(UpdateNotes, AFailureThatNeverReachedTheServerGetsOneRetry)
{
    // An outage across the whole trial isn't the update's fault
    const Record trial = update_notes::installing(confirmed_with({}), SLOT_B, IMAGE, "v2");

    const auto first = update_notes::rollback(rolled_back(trial), SLOT_A);
    ASSERT_TRUE(first.has_value());
    EXPECT_EQ(first->version, "v2");
    EXPECT_FALSE(first->rejected);
    EXPECT_EQ(update_notes::read(first->record), (Notes{"", false, "", "v2"}));

    // The same version fails its retry the same way: now it's rejected
    const Record again = update_notes::installing(first->record, SLOT_B, IMAGE, "v2");
    const auto second = update_notes::rollback(rolled_back(again), SLOT_A);
    ASSERT_TRUE(second.has_value());
    EXPECT_TRUE(second->rejected);
    EXPECT_EQ(update_notes::read(second->record), (Notes{"", false, "v2", ""}));
}

TEST(UpdateNotes, ARollbackWithNoAttemptOnlyClearsTheFlag)
{
    // The flag on its own must never pin a failure on the next update
    Record record = confirmed_with({"", false, "v1", ""});
    record.rolled_back = true;

    const auto rollback = update_notes::rollback(record, SLOT_A);

    ASSERT_TRUE(rollback.has_value());
    EXPECT_EQ(rollback->version, "");
    EXPECT_FALSE(rollback->rejected);
    EXPECT_FALSE(rollback->record.rolled_back);
    EXPECT_EQ(update_notes::read(rollback->record), update_notes::read(record));
    EXPECT_FALSE(update_notes::rollback(confirmed_with({}), SLOT_A).has_value());
}

TEST(UpdateNotes, CommittingClosesItsOwnUpdate)
{
    const Record trial = *update_notes::reached_server(
        update_notes::installing(confirmed_with({"", false, "v2", "v2"}), SLOT_B, IMAGE, "v2"), SLOT_B);

    const auto record = update_notes::committed(trial, SLOT_B, IMAGE, "v2");

    ASSERT_TRUE(record.has_value());
    EXPECT_FALSE(boot::on_trial(record, SLOT_B));
    EXPECT_EQ(update_notes::read(record), Notes{});
    EXPECT_FALSE(update_notes::committed(record, SLOT_B, IMAGE, "v2").has_value());
}

TEST(UpdateNotes, CommittingKeepsWhatIsAboutAnotherVersion)
{
    // The firmware rolled back to commits, and v2 keeps its retry and v0
    // its rejection
    const Record current = confirmed_with({"", false, "v0", "v2"});

    EXPECT_FALSE(update_notes::committed(current, SLOT_A, IMAGE, "v1").has_value());
}

TEST(UpdateNotes, CommittingWithNoRecordWritesOne)
{
    const auto record = update_notes::committed(std::nullopt, SLOT_A, IMAGE, "v1");
    ASSERT_TRUE(record.has_value());
    EXPECT_EQ(update_notes::read(record), Notes{});
}

TEST(UpdateNotes, OnlyTheRolledBackVersionsRejectionIsForgotten)
{
    const Record current = confirmed_with({"", false, "v2", ""});

    const auto forgotten = update_notes::rejection_forgotten(current, "v2");
    ASSERT_TRUE(forgotten.has_value());
    EXPECT_EQ(update_notes::read(forgotten).rejected, "");
    EXPECT_FALSE(update_notes::rejection_forgotten(current, "v3").has_value());
    EXPECT_FALSE(update_notes::rejection_forgotten(current, "").has_value());
}

namespace
{

// One board's boot record through random updates, boots and power cuts.
// Every write is one record, written whole or (cut) not at all, as the
// ping-pong sectors guarantee.
struct Board
{
    std::optional<Record> record;
    std::array<std::string, 2> slot_version{"v0", ""};
    std::set<std::string> broken;
    // Versions whose trial the bootloader ended: the only ones a rollback
    // may reject or retry
    std::set<std::string> rolled_back;

    uint8_t running() const
    {
        return record ? record->active : SLOT_A;
    }

    void write(const std::optional<Record> &next)
    {
        if (next && !*rc::gen::weightedElement<bool>({{4, false}, {1, true}}))
        {
            record = next;
        }
    }

    // An update is downloaded into the other slot and installed
    void install()
    {
        const auto slot = running();
        if (boot::on_trial(record, slot))
        {
            return;
        }
        const auto next = *rc::gen::element<std::string>("v1", "v2", "v3");
        if (next == slot_version[slot] || next == update_notes::read(record).rejected)
        {
            return;
        }
        slot_version[boot::other_slot(slot)] = next;
        if (*rc::gen::arbitrary<bool>())
        {
            broken.insert(next);
        }
        write(update_notes::installing(record, boot::other_slot(slot), IMAGE, next));
    }

    // A boot: the bootloader decides
    void boot()
    {
        const auto slot = running();
        const auto decision = boot::decide(record, {true, !slot_version[SLOT_B].empty()});
        if (decision.write && decision.write->rolled_back && boot::on_trial(record, slot))
        {
            rolled_back.insert(slot_version[slot]);
        }
        write(decision.write);
    }

    // The firmware running now does one of its writes
    void run()
    {
        const auto slot = running();
        const std::string &version = slot_version[slot];
        const bool works = broken.count(version) == 0;
        switch (*rc::gen::inRange(0, 3))
        {
        case 0: { // It boots after a rollback
            const auto rollback = update_notes::rollback(record, slot);
            write(rollback ? std::optional(rollback->record) : std::nullopt);
            break;
        }
        case 1: // Its socket goes live
            write(update_notes::reached_server(record, slot));
            break;
        default: // It commits if it works, or gives up if it knows it doesn't
            write(works ? update_notes::committed(record, slot, IMAGE, version)
                        : update_notes::abandoned(record, slot));
            break;
        }
    }

    void step()
    {
        switch (*rc::gen::inRange(0, 3))
        {
        case 0:
            install();
            break;
        case 1:
            boot();
            break;
        default:
            run();
            break;
        }
    }
};

} // namespace

RC_GTEST_PROP(UpdateNotes, PowerCutsNeverMakeTheBoardRejectAnUpdateThatWasntRolledBack, ())
{
    // Only a version whose trial the bootloader ended may be rejected or
    // retried: notes kept apart from the boot record broke this
    Board board;
    const auto steps = *rc::gen::inRange(1, 60);
    for (int i = 0; i < steps; i++)
    {
        board.step();
        const Notes notes = update_notes::read(board.record);
        RC_ASSERT(notes.rejected.empty() || board.rolled_back.count(notes.rejected) == 1);
        RC_ASSERT(notes.retried.empty() || board.rolled_back.count(notes.retried) == 1);
    }
}
