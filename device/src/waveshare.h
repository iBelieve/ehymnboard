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
#include <cstdint>
#include <vector>

#include "gpio.h"
#include "pico/stdlib.h"
#include "spi.h"
#include "utils.h"

// How a panel update went
enum class PanelUpdate : uint8_t
{
    // The panel ran the update
    DRAWN,
    // displayPartial only: the old image doesn't unpack, so nothing was sent
    NO_OLD_IMAGE,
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

    // A full update to `buffer`: DRAWN, or NO_RESPONSE. Call init() first.
    PanelUpdate display(const std::array<uint8_t, 81600> &buffer);

    /**
     * A partial update to `buffer` from `old_packed` (see shown_images.h),
     * which must be what the panel shows: only the pixels that differ are
     * driven, in about a second and without flashing. NO_OLD_IMAGE, having
     * drawn nothing, if `old_packed` isn't an image; then the caller does a
     * full update. Call init() first, as for display().
     */
    PanelUpdate displayPartial(const std::vector<uint8_t> &old_packed, const std::array<uint8_t, 81600> &buffer);

  private:
    void setRamCounters();
    bool loadPartialWaveform();
    PanelUpdate turnOnDisplay(uint8_t update_control, uint32_t min_busy_ms);

    void sendCommand(uint8_t command);
    void sendData(uint8_t data);
    void sendData(const uint8_t *data, size_t len);

    bool waitUntilIdle(uint32_t timeout_ms);
    bool waitWhileBusy(uint32_t timeout_ms);
    bool waitForBusy();
    PanelUpdate waitForUpdate(uint32_t min_busy_ms);

    bool hardwareReset();
    bool softwareReset();

    SPI &spi;
    const int id;
    OutputPin power;
    OutputPin cs;
    OutputPin dc;
    OutputPin reset;
    InputPin busy;
};
