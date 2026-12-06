/*
 * eHymnBoard device firmware
 * Copyright (C) 2025-2026  Michael Spencer <sonrisesoftware@gmail.com>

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

#include "board_link.h"
#include "board_messages.h"
#include "config_store.h"
#include "console.h"
#include "fetch_image.h"
#include "firmware_version.h"
#include "healthchecks.h"
#include "long_watchdog.h"
#include "ota.h"
#include "pico/binary_info.h"
#include "pico/cyw43_arch.h"
#include "pico/stdlib.h"
#include "pico/unique_id.h"
#include "request_path.h"
#include "shown_images.h"
#include "state.h"
#include "tls.h"
#include "utils.h"
#include "waveshare.h"
#include "wifi.h"
#include "ws_connection.h"
#include <algorithm>
#include <array>
#include <optional>
#include <stdio.h>
#include <string>

// How long to wait before retrying screens whose download failed
static constexpr uint64_t FETCH_RETRY_MS = 15'000;
// How long downloads may keep failing before the board reboots
static constexpr uint64_t DOWNLOADS_FAILING_REBOOT_MS = 180'000;
// How long a redraw's downloads may keep failing before the board gives up on
// it until the next night. It doesn't reboot: its panels show the right images
static constexpr uint64_t REDRAW_GIVE_UP_MS = 180'000;
// How often the main loop runs
static constexpr uint32_t LOOP_MS = 100;
// How long a panel that didn't draw stays without power before its second go
static constexpr uint32_t PANEL_RETRY_DELAY_MS = 100;

// 64 bits: to_ms_since_boot()'s 32 wrap after 49 days, which would stall the
// retries and deadlines kept in these
static uint64_t now_ms()
{
    return to_us_since_boot(get_absolute_time()) / 1000;
}

namespace
{

// How a downloaded image went onto its panel
enum class Drawn : uint8_t
{
    FULL,
    PARTIAL,
    // The panel didn't draw it (see PanelUpdate::NO_RESPONSE)
    FAILED,
};

} // namespace

// One go at drawing the downloaded image on a panel: with a partial update
// from `old`, the packed image it shows, if there is one, otherwise (or if
// `old` doesn't unpack) with a full one. Sets `partial` to how it was drawn.
static PanelUpdate draw_once(Waveshare13K &screen, const std::vector<uint8_t> *old, bool &partial)
{
    // Each go takes as long as a full update, or a stuck panel's timeouts,
    // after a download that may have been slow: a watchdog reset between a
    // draw and its save would leave the board wrong about what it shows
    long_watchdog_update();
    partial = false;
    if (!screen.init())
    {
        screen.shutdown();
        return PanelUpdate::NO_RESPONSE;
    }
    auto result = old != nullptr ? screen.displayPartial(*old, image_buffer) : PanelUpdate::NO_OLD_IMAGE;
    partial = result == PanelUpdate::DRAWN;
    if (result == PanelUpdate::NO_OLD_IMAGE)
    {
        result = screen.display(image_buffer);
    }
    screen.shutdown();
    return result;
}

// Draws the downloaded image on a panel (see draw_once). A panel that didn't
// draw gets one more go, after a moment without power, with a full update:
// an update cut short may have left it showing neither image.
static Drawn draw(int screen_id, Waveshare13K &screen, const std::vector<uint8_t> *old)
{
    bool partial = false;
    if (draw_once(screen, old, partial) == PanelUpdate::DRAWN)
    {
        return partial ? Drawn::PARTIAL : Drawn::FULL;
    }
    printf("Screen %d didn't draw its image, trying again with a full update\n", screen_id);
    sleep_ms(PANEL_RETRY_DELAY_MS);
    if (draw_once(screen, nullptr, partial) == PanelUpdate::DRAWN)
    {
        return Drawn::FULL;
    }
    printf("Screen %d didn't draw its image again: what it shows is unknown\n", screen_id);
    return Drawn::FAILED;
}

// Downloads one screen's image and draws it if it changed, partially from
// `old` if there is one (see draw), setting `drawn` to how it was drawn.
// On transient HTTP failures we just log and bail out; the caller retries
// later.
static FetchImageResult refresh_screen(int screen_id, Waveshare13K &screen, std::string &etag, bool redraw,
                                       const std::vector<uint8_t> *old, Drawn &drawn)
{
    long_watchdog_update();

    printf("Refreshing screen %d%s\n", screen_id, redraw ? " (redraw)" : "");
    const auto ret = fetch_image(screen_id, etag, redraw);

    if (ret == FetchImageResult::NEW_IMAGE)
    {
        printf(redraw ? "Redrawing screen %d\n" : "New image for screen %d\n", screen_id);
        drawn = draw(screen_id, screen, old);
    }
    else if (ret == FetchImageResult::NO_CHANGE)
    {
        printf("No change for screen %d\n", screen_id);
    }
    else
    {
        printf("Refreshing screen %d failed (ret=%d), will retry\n", screen_id, (int)ret);
    }

    return ret;
}

namespace
{

// The three panels, what they show, and what the server wants them to show
struct Screens
{
    std::array<Waveshare13K *, SCREEN_COUNT> panels{};
    // The etag of the image on each panel (saved in flash)
    ScreenEtags shown;
    // The etag the server's last state message asked for
    ScreenEtags wanted;
    // For a panel that failed to draw an image (what it shows is unknown, so
    // `shown` is ""), the start of that image's etag (see gave_up_on): it
    // isn't tried again until the server wants another image for it, or a
    // redraw. Saved in flash with `shown`
    ScreenEtags gave_up;
    // The screens to download and draw again though they show what the server
    // wants: it asked for a redraw ("redraw"), and a full refresh clears ghosting
    std::array<bool, SCREEN_COUNT> redraw{};
    // When the server asked for the redraw still under way, if one is
    std::optional<uint64_t> redraw_since_ms;
    // Whether the server lets the board update panels partially (the
    // "partial" option of its state message), and what they show, packed for
    // that. A redraw is always a full update, to clear any ghosting
    bool partial_refresh = false;
    ShownImages images;
    // When to retry after a failed download
    uint64_t retry_at_ms = 0;
    // Since when downloads have kept failing, if they have
    std::optional<uint64_t> failing_since_ms;
};

// The panels, the socket to the server, and what the server last offered
struct Board
{
    Board(uint32_t jitter_seed, uint64_t now) : policy(jitter_seed, now)
    {
    }

    Screens screens;
    BoardLink link;
    ConnectionPolicy policy;
    std::string offered_version;
};

} // namespace

static void service(Board &board);

// Whether the server wants a new image on screen `i`: one its panel doesn't
// show, and didn't fail to draw (see Screens::gave_up)
static bool wants_new_image(const Screens &screens, std::size_t i)
{
    return screens.shown.at(i) != screens.wanted.at(i) && !is_gave_up(screens.gave_up.at(i), screens.wanted.at(i));
}

// Whether a screen needs downloading and drawing
static bool needs_drawing(const Screens &screens, std::size_t i)
{
    return screens.redraw.at(i) || wants_new_image(screens, i);
}

// Whether every panel shows what the server wants, or failed to draw it
static bool settled(const Screens &screens)
{
    for (std::size_t i = 0; i < SCREEN_COUNT; i++)
    {
        if (wants_new_image(screens, i))
        {
            return false;
        }
    }
    return true;
}

static bool any_needs_drawing(const Screens &screens)
{
    for (std::size_t i = 0; i < SCREEN_COUNT; i++)
    {
        if (needs_drawing(screens, i))
        {
            return true;
        }
    }
    return false;
}

// Whether a partial refresh of screen `i` is out of the question: a redraw,
// its fifth update in a row, or what it shows isn't kept
static bool needs_full(const Screens &screens, std::size_t i)
{
    return screens.redraw.at(i) || screens.images.for_partial(i) == nullptr;
}

namespace
{

// A round of updates, as it started: what the server wanted then, and whether
// its updates are partial ones. Full and partial updates aren't mixed in a
// round, so the panels a change updates flash together: one that needs a
// full update makes them all full (Michael's choice, 2026-11-30). Each panel
// keeps its own count of partial updates, and the panels the round doesn't
// change stay as they are.
struct Round
{
    ScreenEtags wanted;
    bool partial = false;
};

} // namespace

static Round start_round(const Screens &screens)
{
    Round round{screens.wanted, screens.partial_refresh};
    for (std::size_t i = 0; i < SCREEN_COUNT; i++)
    {
        if (needs_drawing(screens, i) && needs_full(screens, i))
        {
            round.partial = false;
        }
    }
    return round;
}

// Whether the round draws screen `i`. A state message serviced mid-round is a
// change of its own: the screens it changes wait for the next round, so they
// update together, all fully or all partially. So does a screen that needs a
// full update while the round's are partial (a redraw asked for meanwhile, or
// partial refresh turned off).
static bool in_round(const Screens &screens, const Round &round, std::size_t i)
{
    return needs_drawing(screens, i) && screens.wanted.at(i) == round.wanted.at(i) &&
           (!round.partial || !needs_full(screens, i));
}

// After a round of downloads: when to try the failed ones again, and whether
// downloads keep failing. Only a screen that still wants a new image counts
// as failing (a state message serviced meanwhile may have made it unwanted,
// whatever the other screens want); a redraw that keeps failing is given up
// instead, as the panels already show the right images (or, for a panel
// given up on, wait for its lines to change).
static void note_failures(Screens &screens, const std::array<bool, SCREEN_COUNT> &failed)
{
    const auto now = now_ms();
    bool still_failing = false;
    bool any_failed = false;
    for (std::size_t i = 0; i < SCREEN_COUNT; i++)
    {
        still_failing = still_failing || (failed.at(i) && wants_new_image(screens, i));
        any_failed = any_failed || (failed.at(i) && needs_drawing(screens, i));
    }
    if (any_failed)
    {
        screens.retry_at_ms = now + FETCH_RETRY_MS;
    }
    if (!still_failing)
    {
        screens.failing_since_ms.reset();
    }
    else if (!screens.failing_since_ms)
    {
        screens.failing_since_ms = now;
    }

    const auto redrawing = [&screens] {
        return std::find(screens.redraw.begin(), screens.redraw.end(), true) != screens.redraw.end();
    };
    if (redrawing() && screens.redraw_since_ms && now - *screens.redraw_since_ms >= REDRAW_GIVE_UP_MS)
    {
        printf("Redraw kept failing for >3 minutes, giving up until the server asks again\n");
        screens.redraw.fill(false);
    }
    if (!redrawing())
    {
        screens.redraw_since_ms.reset();
    }
}

// Keeps the image just drawn on screen `i` for its next partial update
static void remember_drawn(ShownImages &images, std::size_t i, bool partial)
{
    images.drawn(i, image_buffer.data(), image_buffer.size(), partial);
    const auto *kept = images.for_partial(i);
    if (kept != nullptr)
    {
        printf("Screen %d's image kept for partial refresh (%u bytes packed, %u in all)\n", static_cast<int>(i + 1),
               static_cast<unsigned>(kept->size()), static_cast<unsigned>(images.packed_bytes()));
    }
    else
    {
        printf("Screen %d's next update is a full one\n", static_cast<int>(i + 1));
    }
}

namespace
{

// What a round of updates (update_screens) did
struct RoundResults
{
    // The screens whose download failed
    std::array<bool, SCREEN_COUNT> failed{};
    // Whether any screen was shown anew, or got an answer at all (a new
    // image or a 304)
    bool updated = false;
    bool answered = false;
};

} // namespace

// Downloads and draws screen `i` in `round`, noting how that went in `results`
static void update_screen(Screens &screens, const Round &round, std::size_t i, RoundResults &results)
{
    std::string etag = screens.shown.at(i);
    const bool redraw = screens.redraw.at(i);
    const auto *old = round.partial ? screens.images.for_partial(i) : nullptr;
    auto drawn = Drawn::FULL;
    const auto ret = refresh_screen(static_cast<int>(i + 1), *screens.panels.at(i), etag, redraw, old, drawn);
    if (ret == FetchImageResult::ERROR)
    {
        results.failed.at(i) = true;
        return;
    }
    if (ret == FetchImageResult::NEW_IMAGE && drawn == Drawn::FAILED)
    {
        // An update cut short may have left the panel showing neither image,
        // so what it shows is unknown, as if never drawn: its next update is
        // a full one, whatever the server asks for. It isn't tried again
        // until the server wants another image for it (its lines change) or
        // a redraw, not on a reconnect, a firmware upload or a reboot, as a
        // panel that doesn't respond (or whose BUSY can't be read) would
        // otherwise be tried, and perhaps flash, during a service (Michael's
        // choices, 2026-11-29 and 2026-12-06: once at once, then wait for the
        // next change). Not a failing download either, which a reboot might
        // fix. Nor does it make other panels' updates full ones: it's only in
        // a round its own change starts.
        screens.images.forget(i);
        // An image without a usable ETag leaves `etag` as it was (see
        // fetch_image), and only a redraw gets the image the panel shows, so
        // an unchanged one otherwise means it had none: what the panel showed
        // before isn't the image given up on
        const bool has_etag = redraw || etag != screens.shown.at(i);
        const auto gave_up = has_etag ? gave_up_on(etag) : std::string();
        // A panel that failed the same way before has nothing new to save
        if (!screens.shown.at(i).empty() || screens.gave_up.at(i) != gave_up)
        {
            screens.shown.at(i).clear();
            screens.gave_up.at(i) = gave_up;
            results.updated = true;
        }
        // The server's answer is current (as for a drawn image, below): the
        // lines may have changed since the state message the round started
        // from. An image without a usable ETag can't be told apart from the
        // next, so that one waits for any state message instead
        screens.wanted.at(i) = gave_up.empty() ? std::string() : etag;
        screens.redraw.at(i) = false;
        results.answered = true;
        return;
    }
    if (ret == FetchImageResult::NEW_IMAGE && screens.partial_refresh)
    {
        remember_drawn(screens.images, i, drawn == Drawn::PARTIAL);
    }
    if (ret == FetchImageResult::NEW_IMAGE && !screens.gave_up.at(i).empty())
    {
        screens.gave_up.at(i).clear();
        results.updated = true;
    }
    // A redraw of the same image has nothing new to save
    if (etag != screens.shown.at(i))
    {
        screens.shown.at(i) = etag;
        results.updated = true;
    }
    screens.redraw.at(i) = false;
    results.answered = true;
    // The server's answer is current: a 304 means the state message was older
    // than the image, and an image without a usable ETag mustn't be downloaded
    // again and again
    screens.wanted.at(i) = screens.shown.at(i);
}

// Downloads and draws every screen that doesn't show what the server wants,
// or that it asked to redraw, keeping the socket serviced in between. Returns
// true if any download got an answer (a new image or a 304), so the server
// should hear what's shown.
static bool update_screens(Board &board)
{
    auto &screens = board.screens;
    const auto round = start_round(screens);
    RoundResults results;

    for (std::size_t i = 0; i < SCREEN_COUNT; i++)
    {
        if (!in_round(screens, round, i))
        {
            continue;
        }
        update_screen(screens, round, i, results);
        // A download and a redraw take seconds: keep pinging meanwhile
        service(board);
    }

    // How close TLS came to running out of memory, downloading beside the socket
    tls_log_memory();

    note_failures(screens, results.failed);

    if (results.updated)
    {
        // What's saved for each screen: its etag, or the one given up on
        const ScreenEtags saved = {saved_etag(screens.shown[0], screens.gave_up[0]),
                                   saved_etag(screens.shown[1], screens.gave_up[1]),
                                   saved_etag(screens.shown[2], screens.gave_up[2])};
        printf("One or more screens updated, saving state...\n");
        printf("- Screen 1 Etag: %s\n", saved[0].c_str());
        printf("- Screen 2 Etag: %s\n", saved[1].c_str());
        printf("- Screen 3 Etag: %s\n", saved[2].c_str());

        SavedState new_state(flash_saved_state, saved[0], saved[1], saved[2]);
        new_state.save();

        printf("State saved to flash, %d total writes.\n", new_state.write_count);
    }

    return results.answered;
}

// Carries out what the connection policy asks for
static void act(ConnectionPolicy &policy, BoardLink &link, uint64_t now)
{
    switch (policy.poll(now))
    {
    case ConnectionPolicy::Action::CONNECT: {
        printf("WS: connecting...\n");
        const auto path = build_request_path("/ws", current_device_status()) + "&proto=1";
        if (!link.client().connect(server_host(), SERVER_PORT, path, server_tls_allocator(), board_secret_hex()))
        {
            policy.on_closed(now);
        }
        break;
    }
    case ConnectionPolicy::Action::SEND_PING:
        link.client().send_text(PING_MESSAGE);
        break;
    case ConnectionPolicy::Action::ABORT:
        printf("WS: socket is dead, dropping it\n");
        link.client().abort();
        policy.on_closed(now);
        printf("WS: retrying in %llums\n", policy.retry_at() - now);
        break;
    case ConnectionPolicy::Action::REBOOT:
        printf("No live socket for >3 minutes, rebooting to recover\n");
        ota_before_offline_reboot();
        reset_pico();
        break;
    case ConnectionPolicy::Action::NONE:
        break;
    }
}

// Takes what arrived on the socket, then does what the connection policy asks
static void service(Board &board)
{
    const auto now = now_ms();
    auto &screens = board.screens;
    auto &policy = board.policy;

    const auto events = board.link.take_events();
    if (events.state)
    {
        if (policy.state() == ConnectionPolicy::State::CONNECTING)
        {
            printf("WS: live\n");
            policy.on_live(now);
        }
        screens.wanted = events.state->etags;
        screens.retry_at_ms = now;
        if (events.state->partial_refresh != screens.partial_refresh)
        {
            printf("Partial refresh turned %s\n", events.state->partial_refresh ? "on" : "off");
            screens.partial_refresh = events.state->partial_refresh;
            // Its next updates are all full ones: their memory is free again
            screens.images.forget();
        }
        board.offered_version = events.state->firmware_version;

        // Let the server know what the panels show, if they're current. Then
        // no new image needs downloading, so no download is failing either (a
        // redraw's failures don't count)
        if (settled(screens))
        {
            screens.failing_since_ms.reset();
            board.link.client().send_text(format_shown_message(screens.shown));
        }
    }
    if (events.redraw)
    {
        printf("Server asked for every screen to be redrawn\n");
        screens.redraw.fill(true);
        screens.redraw_since_ms = now;
        screens.retry_at_ms = now;
    }
    if (events.pong)
    {
        policy.on_pong();
    }
    if (events.closed)
    {
        policy.on_closed(now);
        printf("WS: socket closed, retrying in %llums\n", policy.retry_at() - now);
    }

    act(policy, board.link, now);
}

// Shown by `picotool info`
bi_decl(bi_program_version_string(FIRMWARE_VERSION));

int main()
{
    stdio_init_all();

    long_watchdog_enable(60 /* seconds */);

    unique_board_id = get_unique_board_id();
    console_handle_boot();

    sleep_ms(3000);

    printf("eHymnboard starting...\n");
    printf("Pico SDK version: %s\n", PICO_SDK_VERSION_STRING);
    printf("Device ID: %s\n", unique_board_id.c_str());
#ifdef EHYMNBOARD_TEST_ROOT_CA
    printf("WARNING: test build, trusts the emulator's test CA: don't run it on a board\n");
#endif

    // Before anything talks to the server or takes a console command
    config_load();
    config_seed(build_networks());

    if (!flash_saved_state->is_valid())
    {
        printf("Flash saved state is invalid, resetting...\n");
        SavedState new_state;
        new_state.save();
    }
    else if (flash_saved_state->is_wrong_version())
    {
        printf("Flash saved state is wrong version (flash=%d, current=%d), resetting...\n", flash_saved_state->version,
               STATE_VERSION);
        auto new_state = flash_saved_state->reset();
        new_state.save();
    }

    printf("Saved state version=%d, write count=%d\n", flash_saved_state->version, flash_saved_state->write_count);

    if (rebooted_from_console())
    {
        printf("Rebooted from the console\n");
    }
    else if (watchdog_caused_reboot())
    {
        printf("Rebooted due to watchdog timeout!\n");
    }

    ota_handle_boot();

    setup_wifi();

    report_device_booted();

    SPI spi(spi0, SPI_1MHZ,
            2, // SCK pin
            3, // MOSI pin
            4  // MISO pin
    );

    Waveshare13K screen1(spi,
                         1, // Screen ID
                         9, // Power pin
                         5, // Chip Select pin
                         6, // Data/Command pin
                         7, // Reset pin
                         8  // Busy pin
    );

    Waveshare13K screen2(spi,
                         2,  // Screen ID
                         14, // Power pin
                         10, // Chip Select pin
                         11, // Data/Command pin
                         12, // Reset pin
                         13  // Busy pin
    );

    Waveshare13K screen3(spi,
                         3,  // Screen ID
                         26, // Power pin
                         19, // Chip Select pin
                         20, // Data/Command pin
                         21, // Reset pin
                         22  // Busy pin
    );

    // The server pushes the board's state over a WebSocket; images still come
    // over HTTPS requests (fetch_image), only when one changes
    Board board(jitter_seed_for(unique_board_id), now_ms());
    auto &screens = board.screens;
    screens.panels = {&screen1, &screen2, &screen3};
    const ScreenEtags saved = flash_saved_state->etags();
    for (std::size_t i = 0; i < SCREEN_COUNT; i++)
    {
        load_saved_etag(saved.at(i), screens.shown.at(i), screens.gave_up.at(i));
    }
    screens.wanted = screens.shown;

    printf("Screen 1 Etag: %s\n", saved[0].c_str());
    printf("Screen 2 Etag: %s\n", saved[1].c_str());
    printf("Screen 3 Etag: %s\n", saved[2].c_str());

    while (true)
    {
        long_watchdog_update();
        service(board);

        const auto now = now_ms();
        const bool live = board.policy.state() == ConnectionPolicy::State::LIVE;
        if (live && any_needs_drawing(screens) && now >= screens.retry_at_ms && update_screens(board))
        {
            board.link.client().send_text(format_shown_message(screens.shown));
        }

        // A board that can't download its images, however long its socket
        // stays up, may have run out of something only a reboot gives back
        if (screens.failing_since_ms && now_ms() - *screens.failing_since_ms >= DOWNLOADS_FAILING_REBOOT_MS)
        {
            printf("Image downloads failing for >3 minutes, rebooting to recover\n");
            reset_pico();
        }

        ota_loop(board.policy.state() == ConnectionPolicy::State::LIVE, board.offered_version);

        console_sleep_ms(LOOP_MS);
    }
}
