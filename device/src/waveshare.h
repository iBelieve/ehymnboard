/*
 * eHymnBoard device firmware
 * Copyright (C) 2025  Michael Spencer <sonrisesoftware@gmail.com>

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

#include <stdio.h>

#include <array>
#include <cstddef>
#include <cstdint>
#include <functional>

#include "gpio.h"
#include "pico/stdlib.h"
#include "shown_images.h"
#include "spi.h"
#include "utils.h"

// How a panel update went
enum class PanelUpdate : uint8_t
{
    // The panel ran the update
    DRAWN,
    // The panel never started the update, or ended it far too soon to have
    // drawn anything (it isn't connected, or it missed a command)
    NO_RESPONSE,
};

class Waveshare13K
{
  public:
    /**
     * @param pin_power Power pin (output). HIGH to power on.
     * @param power Power pin (output). HIGH to power on.
     * @param cs Chip Select pin (output). LOW to select the device.
     * @param dc Data/Command pin (output). HIGH for data, LOW for command.
     * @param reset Reset pin (output). LOW to reset.
     * @param busy Busy pin (input). HIGH when device is busy.
     */
    Waveshare13K(SPI &spi, int id, uint pin_power, uint pin_cs, uint pin_dc, uint pin_reset, uint pin_busy)
        : spi(spi), id(id), power(pin_power, LOW), cs(pin_cs, HIGH), dc(pin_dc, LOW), reset(pin_reset, HIGH),
          busy(pin_busy)
    {
    }

    // Powers the panel on and sets it up. False if its BUSY stays high after
    // the reset (its controller is stuck): then shutdown(), as after an update.
    bool init();
    void shutdown();

    // Loads `packed` (see shown_images.h), which must be a screen's image
    // (is_packed_image), into the panel's RAM for a full update, which
    // startUpdate() then runs. Call init() first.
    void loadFull(PackedImage packed);

    /**
     * Loads `packed` (as for loadFull) into the panel's RAM for a partial
     * update from `old_packed`, which must be what the panel shows: only the
     * pixels that differ are driven, in about a second and without flashing.
     * False, having sent nothing, if `old_packed` isn't an image; then the
     * caller loads a full update instead. Call init() first.
     */
    bool loadPartial(PackedImage old_packed, PackedImage packed);

    // Gets the panel ready to run the update loaded (loadFull or
    // loadPartial): for a partial one, loads its waveform, which keeps the
    // panel busy for a moment. Call it before startUpdate(). False if the
    // panel stayed busy (its controller is stuck): then shutdown().
    bool prepareUpdate();

    // Starts the update loaded and prepared, and returns once the panel is
    // busy with it, calling `meanwhile` while it waits (up to 100 ms), so
    // the caller can keep watching panels already updating. False if it never
    // got busy: it didn't start the update (it isn't connected, or it missed
    // a command).
    bool startUpdate(const std::function<void()> &meanwhile);

    // Whether the panel is still busy with the update startUpdate() started
    bool updating();

    // Whether the update startUpdate() started has kept the panel busy for so
    // long that its controller is stuck: then shutdown(); it didn't draw
    bool stuck() const;

    // How the update startUpdate() started went, once it's over (updating()
    // is false): DRAWN, or NO_RESPONSE if it ended far too soon to have drawn
    // anything
    PanelUpdate updateEnded();

    // Whether the panel has had its moment after the update ended
    // (updateEnded), as Waveshare's drivers wait 20 ms after BUSY goes low
    // before the next command or cutting the panel's power
    bool settled() const;

  private:
    void setRamCounters();
    void sendPacked(PackedImage packed);
    bool loadPartialWaveform();

    void sendCommand(uint8_t command);
    void sendData(uint8_t data);
    void sendData(const uint8_t *data, size_t len);

    bool waitUntilIdle(uint32_t timeout_ms);
    bool waitWhileBusy(uint32_t timeout_ms);
    bool waitForBusy(const std::function<void()> &meanwhile = {});

    bool hardwareReset();
    bool softwareReset();

    SPI &spi;
    const int id;
    OutputPin power;
    OutputPin cs;
    OutputPin dc;
    OutputPin reset;
    InputPin busy;
    // The update loaded, and when it started
    bool partial = false;
    uint32_t update_started_ms = 0;
    uint32_t update_ended_ms = 0;
};
