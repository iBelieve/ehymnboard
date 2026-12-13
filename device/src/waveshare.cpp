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

#include "waveshare.h"

#include "shown_images.h"

// Waveshare's waveform for partial updates of this panel, from their
// epd13in3k drivers (github.com/waveshareteam/e-Paper, Lut_Partial): 105
// bytes for the LUT register (0x32), then the gate (0x03), source (0x04) and
// VCOM (0x2C) voltages it was made for. The OTP's own waveforms are for full
// updates only.
static constexpr std::array<uint8_t, 105> PARTIAL_LUT = {
    0x15, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x2A, 0x88, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x15, 0x44, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x01, 0x01,
    0x00, 0x0A, 0x00, 0x05, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x01, 0x22, 0x22, 0x22, 0x22, 0x22,
};
static constexpr uint8_t PARTIAL_GATE_VOLTAGE = 0x17;
static constexpr std::array<uint8_t, 3> PARTIAL_SOURCE_VOLTAGES = {0x41, 0xA8, 0x32};
static constexpr uint8_t PARTIAL_VCOM = 0x18;

// The controller raises BUSY a moment after a command that keeps it busy, so
// BUSY read straight after one can still be low: it's read only after these.
// Waveshare's epd13in3k Arduino driver waits 20 ms after the reset pulse;
// the SSD1677 takes 10 ms over a software reset (GxEPD2, for the same glass,
// waits that long instead of reading BUSY)
static constexpr uint32_t RESET_SETTLE_MS = 20;
static constexpr uint32_t SWRESET_MS = 10;
// And after BUSY goes low, all three of Waveshare's drivers wait 20 ms more
static constexpr uint32_t IDLE_SETTLE_MS = 20;
// A display update keeps BUSY high for seconds (a full one) or about half a
// second (a partial one). If it isn't high within this long of the master
// activation, the panel didn't start the update: it missed a command, or
// isn't connected (then BUSY just reads low)
static constexpr uint32_t BUSY_RISE_TIMEOUT_MS = 100;
// Far shorter than either update takes (about 4 s and 0.6 s at room
// temperature): BUSY going low sooner means the panel didn't draw
static constexpr uint32_t FULL_UPDATE_MIN_MS = 500;
static constexpr uint32_t PARTIAL_UPDATE_MIN_MS = 100;
// How long BUSY may stay high before the panel counts as stuck: a reset or
// the partial waveform's power-on takes milliseconds, a full update about 4 s
// (longer in the cold). A stuck panel counts as one that didn't draw
// (NO_RESPONSE); the board doesn't reboot for it. Panels updating together
// time out together, well inside the long watchdog, which is fed before.
static constexpr uint32_t RESET_TIMEOUT_MS = 1000;
static constexpr uint32_t UPDATE_TIMEOUT_MS = 30000;
// Display update control (0x22) for a full update, and for a partial one with
// the waveform loadPartialWaveform loads: clock and analog on, display mode 2,
// then analog and clock off (Waveshare's 0xCF)
static constexpr uint8_t FULL_UPDATE = 0xF7;
static constexpr uint8_t PARTIAL_UPDATE = 0xCF;

static uint32_t now_ms()
{
    return to_ms_since_boot(get_absolute_time());
}

bool Waveshare13K::init()
{
    printf("[%d] -> Initializing display...\n", id);
    power.set(HIGH);

    if (!hardwareReset() || !softwareReset())
    {
        return false;
    }

    // Undocumented command
    sendCommand(0x0C);
    sendData(0xAE);
    sendData(0xC7);
    sendData(0xC3);
    sendData(0xC0);
    sendData(0x80);

    // Driver output control
    sendCommand(0x01);
    sendData(0xA7);
    sendData(0x02);
    sendData(0x00);

    // Data entry mode setting
    sendCommand(0x11);
    sendData(0x03);

    // Set RAM X address start/end position
    sendCommand(0x44);
    sendData(0x00);
    sendData(0x00);
    sendData(0xBF);
    sendData(0x03);

    // Set RAM Y address start/end position
    sendCommand(0x45);
    sendData(0x00);
    sendData(0x00);
    sendData(0xA7);
    sendData(0x02);

    // Border waveform control
    sendCommand(0x3C);
    sendData(0x05);

    // Set temperature sensor control to internal sensor
    sendCommand(0x18);
    sendData(0x80);

    setRamCounters();
    return true;
}

void Waveshare13K::setRamCounters()
{
    // Set RAM X address counter
    sendCommand(0x4E);
    sendData(0x00);
    sendData(0x00);

    // Set RAM Y address counter
    sendCommand(0x4F);
    sendData(0x00);
    sendData(0x00);
}

void Waveshare13K::shutdown()
{
    printf("[%d] -> Shutting down display...\n", id);
    reset.set(LOW);
    dc.set(LOW);
    power.set(LOW);
}

void Waveshare13K::loadFull(const std::array<uint8_t, 81600> &buffer)
{
    printf("[%d] -> Loading image...\n", id);
    partial = false;
    sendCommand(0x24);
    sendData(buffer.data(), buffer.size());
}

// As Waveshare's EPD_13IN3K_Init_Part does after a full init
bool Waveshare13K::loadPartialWaveform()
{
    // Border waveform: leave the border as it is
    sendCommand(0x3C);
    sendData(0x80);

    sendCommand(0x32);
    sendData(PARTIAL_LUT.data(), PARTIAL_LUT.size());
    sendCommand(0x03);
    sendData(PARTIAL_GATE_VOLTAGE);
    sendCommand(0x04);
    sendData(PARTIAL_SOURCE_VOLTAGES.data(), PARTIAL_SOURCE_VOLTAGES.size());
    sendCommand(0x2C);
    sendData(PARTIAL_VCOM);

    // Write register for display option: as Waveshare's (RAM ping-pong for
    // display mode 2, which doesn't matter here: both images are written)
    sendCommand(0x37);
    static constexpr std::array<uint8_t, 10> DISPLAY_OPTION = {0x00, 0x00, 0x00, 0x00, 0x00,
                                                               0x40, 0x00, 0x00, 0x00, 0x00};
    sendData(DISPLAY_OPTION.data(), DISPLAY_OPTION.size());

    // Enable the clock and analog circuits. That keeps BUSY high for a moment
    // (GxEPD2 allows 100 ms): wait for it to go high first, as BUSY read
    // straight after the command can still be low. If it's too quick to
    // catch, there's nothing left to wait for.
    sendCommand(0x22);
    sendData(0xC0);
    sendCommand(0x20);
    waitForBusy();
    return waitUntilIdle(RESET_TIMEOUT_MS);
}

bool Waveshare13K::loadPartial(const std::vector<uint8_t> &old_packed, const std::array<uint8_t, 81600> &buffer)
{
    printf("[%d] -> Loading image (partial)...\n", id);
    // The old image goes in the "red" RAM, which display mode 2 compares
    // the new one in the black and white RAM with. Checked first, so a bad
    // one sends nothing
    if (!unpack_pixel_runs(old_packed, buffer.size(), [](const uint8_t *, std::size_t) {}))
    {
        printf("[%d] -> The panel's old image doesn't unpack\n", id);
        return false;
    }
    partial = true;
    sendCommand(0x26);
    unpack_pixel_runs(old_packed, buffer.size(),
                      [this](const uint8_t *chunk, std::size_t length) { sendData(chunk, length); });
    setRamCounters();
    sendCommand(0x24);
    sendData(buffer.data(), buffer.size());
    return true;
}

bool Waveshare13K::prepareUpdate()
{
    // The partial waveform is loaded only now, not before the images as in
    // Waveshare's driver (EPD_13IN3K_Init_Part, then EPD_13IN3K_Display_Part):
    // it turns the clock and analog circuits on, which shouldn't stay on
    // while the board downloads the other panels' images. The RAM doesn't
    // depend on it.
    return !partial || loadPartialWaveform();
}

bool Waveshare13K::startUpdate(const std::function<void()> &meanwhile)
{
    printf("[%d] -> Turning on display%s...\n", id, partial ? " (partial)" : "");
    // Display Update Control
    sendCommand(0x22);
    sendData(partial ? PARTIAL_UPDATE : FULL_UPDATE);
    // Activate Display Update Sequence
    sendCommand(0x20);
    if (!waitForBusy(meanwhile))
    {
        printf("[%d] --> BUSY never went high: the panel didn't start the update\n", id);
        return false;
    }
    update_started_ms = now_ms();
    return true;
}

bool Waveshare13K::updating()
{
    return busy.isHigh();
}

bool Waveshare13K::stuck() const
{
    if (now_ms() - update_started_ms < UPDATE_TIMEOUT_MS)
    {
        return false;
    }
    printf("[%d] --> BUSY stayed high for %u ms: the panel is stuck\n", id, static_cast<unsigned>(UPDATE_TIMEOUT_MS));
    return true;
}

bool Waveshare13K::settled() const
{
    return now_ms() - update_ended_ms >= IDLE_SETTLE_MS;
}

// BUSY going low again far too soon means the panel didn't draw. Otherwise
// the board would cut the panel's power at once, cutting the update short,
// and think it had drawn.
PanelUpdate Waveshare13K::updateEnded()
{
    update_ended_ms = now_ms();
    const auto took = update_ended_ms - update_started_ms;
    printf("[%d] --> The update took %u ms\n", id, static_cast<unsigned>(took));
    if (took < (partial ? PARTIAL_UPDATE_MIN_MS : FULL_UPDATE_MIN_MS))
    {
        printf("[%d] --> Too quick to have drawn anything\n", id);
        return PanelUpdate::NO_RESPONSE;
    }
    return PanelUpdate::DRAWN;
}

void Waveshare13K::sendCommand(uint8_t command)
{
    cs.set(LOW);
    dc.set(LOW);
    spi.write(command);
    cs.set(HIGH);
}

void Waveshare13K::sendData(uint8_t data)
{
    cs.set(LOW);
    dc.set(HIGH);
    spi.write(data);
    cs.set(HIGH);
}

void Waveshare13K::sendData(const uint8_t *data, size_t len)
{
    cs.set(LOW);
    dc.set(HIGH);
    spi.write(data, len);
    cs.set(HIGH);
}

// Waits for BUSY to go low, then a moment more, as all three of Waveshare's
// epd13in3k drivers do (ReadBusy), before the next command or cutting the
// panel's power. False if BUSY stayed high for `timeout_ms`.
bool Waveshare13K::waitUntilIdle(uint32_t timeout_ms)
{
    if (!waitWhileBusy(timeout_ms))
    {
        return false;
    }
    sleep_ms(IDLE_SETTLE_MS);
    return true;
}

// Waits up to `timeout_ms` for BUSY to go low. False if it didn't: the
// panel's controller is stuck
bool Waveshare13K::waitWhileBusy(uint32_t timeout_ms)
{
    printf("[%d] --> Waiting for display to go idle...\n", id);
    const auto start = now_ms();
    while (busy.isHigh())
    {
        if (now_ms() - start >= timeout_ms)
        {
            printf("[%d] --> BUSY stayed high for %u ms: the panel is stuck\n", id, static_cast<unsigned>(timeout_ms));
            return false;
        }
        sleep_ms(30);
    }
    return true;
}

// Waits up to BUSY_RISE_TIMEOUT_MS for BUSY to go high after a command that
// keeps the panel busy, calling `meanwhile` (if any) between looks. False if
// it didn't.
bool Waveshare13K::waitForBusy(const std::function<void()> &meanwhile)
{
    const auto commanded = now_ms();
    while (!busy.isHigh())
    {
        if (now_ms() - commanded >= BUSY_RISE_TIMEOUT_MS)
        {
            return false;
        }
        if (meanwhile)
        {
            meanwhile();
        }
        sleep_ms(1);
    }
    return true;
}

bool Waveshare13K::hardwareReset()
{
    reset.set(HIGH);
    sleep_ms(20);
    reset.set(LOW);
    sleep_ms(2);
    reset.set(HIGH);
    sleep_ms(RESET_SETTLE_MS);
    return waitUntilIdle(RESET_TIMEOUT_MS);
}

bool Waveshare13K::softwareReset()
{
    sendCommand(0x12);
    sleep_ms(SWRESET_MS);
    return waitUntilIdle(RESET_TIMEOUT_MS);
}
