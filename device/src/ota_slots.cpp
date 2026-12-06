/*
 * eHymnBoard device firmware
 * Copyright (C) 2026  Michael Spencer <sonrisesoftware@gmail.com>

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

#include "ota_slots.h"

#include <algorithm>
#include <array>
#include <cstdio>
#include <cstring>

#include "boot_flash.h"
#include "bootloader_install.h"
#include "firmware_version.h"
#include "flash_write.h"
#include "hardware/flash.h"
#include "hardware/watchdog.h"
#include "long_watchdog.h"
#include "mbedtls/ecdsa.h"
#include "mbedtls/sha256.h"
#include "ota_public_key.h"
#include "signed_image.h"
#include "update_notes.h"

static constexpr size_t SHA256_SIZE = 32;
static constexpr size_t P256_NUMBER_SIZE = 32;

// From the linker script: where this firmware's image starts and ends
// NOLINTBEGIN(bugprone-reserved-identifier,cert-dcl37-c,cert-dcl51-cpp): the linker script's names
extern "C" char __flash_binary_start[];
extern "C" char __flash_binary_end[];
// NOLINTEND(bugprone-reserved-identifier,cert-dcl37-c,cert-dcl51-cpp)

// The update slot is erased up to here (an offset in the slot)
static size_t erased_to = 0;

uint8_t running_slot()
{
    // NOLINTNEXTLINE(performance-no-int-to-ptr): comparing addresses
    return reinterpret_cast<const uint8_t *>(__flash_binary_start) == boot::flash_at(boot::SLOT_OFFSETS[boot::SLOT_B])
               ? boot::SLOT_B
               : boot::SLOT_A;
}

const char *slot_name(uint8_t slot)
{
    return slot == boot::SLOT_B ? "b" : "a";
}

uint8_t update_slot()
{
    return boot::other_slot(running_slot());
}

size_t slot_capacity()
{
    return boot::SLOT_SIZE;
}

static boot::Image running_image()
{
    const auto size = static_cast<uint32_t>(reinterpret_cast<uintptr_t>(__flash_binary_end) -
                                            reinterpret_cast<uintptr_t>(__flash_binary_start));
    return {size, boot::slot_crc(running_slot(), size)};
}

bool can_install_updates()
{
    return running_bootloader() == BootloaderKind::A_B;
}

bool after_firmware_update()
{
    switch (running_bootloader())
    {
    case BootloaderKind::OLD:
        return old_bootloader::after_firmware_update();
    case BootloaderKind::A_B:
        return boot::on_trial(boot::read_records().newest, running_slot());
    case BootloaderKind::STUB_ONLY:
        break;
    }
    return false;
}

static bool save_record(const boot::Records &records, const boot::Record &record)
{
    const auto page = boot::record_page(boot::next(records, record));
    const uint32_t offset = boot::RECORD_OFFSETS[records.write_sector];
    if (!flash_write_safely([&page, offset]() { boot::erase_and_program(offset, page); }))
    {
        printf("OTA: couldn't save the boot record\n");
        return false;
    }
    return true;
}

void commit_running_firmware(const std::string &version)
{
    if (running_bootloader() != BootloaderKind::A_B)
    {
        // Replacing pico_fota_bootloader commits this firmware with it. Only
        // if that fails is pico_fota_bootloader told: rewriting its flash info
        // sector is a moment a power cut leaves it nothing to start.
        if (running_slot() != boot::SLOT_A || !install_bootloader())
        {
            if (running_bootloader() == BootloaderKind::OLD)
            {
                old_bootloader::commit();
            }
            return;
        }
    }

    const auto records = boot::read_records();
    // A CRC of the whole image: once
    const auto image = running_image();
    const bool was_committed = !boot::committed(records.newest, running_slot(), image);
    const auto record = update_notes::committed(records.newest, running_slot(), image, version);
    if (record && save_record(records, *record) && !was_committed)
    {
        printf("OTA: committed the firmware in slot %s\n", running_slot() == boot::SLOT_A ? "A" : "B");
    }
}

std::string rejected_version()
{
    if (!can_install_updates())
    {
        return {};
    }
    return update_notes::read(boot::read_records().newest).rejected;
}

std::optional<RollbackSeen> handle_rollback()
{
    if (!can_install_updates())
    {
        return std::nullopt;
    }
    const auto records = boot::read_records();
    const auto rollback = update_notes::rollback(records.newest, running_slot());
    if (!rollback)
    {
        return std::nullopt;
    }
    save_record(records, rollback->record);
    return RollbackSeen{rollback->version, rollback->rejected};
}

// Saves what `change` makes of the newest record, if anything
template <typename Change> static bool change_record(Change change)
{
    if (!can_install_updates())
    {
        return false;
    }
    const auto records = boot::read_records();
    const auto record = change(records.newest);
    return record && save_record(records, *record);
}

void note_reached_server()
{
    change_record([](const auto &newest) { return update_notes::reached_server(newest, running_slot()); });
}

void abandon_update()
{
    change_record([](const auto &newest) { return update_notes::abandoned(newest, running_slot()); });
}

bool forget_rejection(const std::string &version)
{
    return change_record([&version](const auto &newest) { return update_notes::rejection_forgotten(newest, version); });
}

void begin_update()
{
    erased_to = 0;
}

bool write_update(const uint8_t *data, size_t offset, size_t length)
{
    if (offset % boot::PAGE_SIZE != 0 || length % boot::PAGE_SIZE != 0 || offset + length > slot_capacity())
    {
        return false;
    }

    const uint32_t slot = boot::SLOT_OFFSETS[update_slot()];
    const size_t erase_from = erased_to;
    // Whole sectors, as far as this write reaches
    const size_t reach = (offset + length + boot::SECTOR_SIZE - 1) / boot::SECTOR_SIZE * boot::SECTOR_SIZE;
    const size_t erase_to = std::max(erased_to, reach);
    const bool written = flash_write_safely([=]() {
        if (erase_to > erase_from)
        {
            flash_range_erase(slot + erase_from, erase_to - erase_from);
        }
        flash_range_program(slot + offset, data, length);
    });
    if (!written)
    {
        return false;
    }
    erased_to = erase_to;
    return memcmp(boot::flash_at(slot + offset), data, length) == 0;
}

// Checks that `signature` is the release key's of the `length` bytes at
// `data`: 0 if it is, MBEDTLS_ERR_ECP_VERIFY_FAILED if it isn't, or another
// mbedTLS error if checking failed
static int check_signature(const uint8_t *data, size_t length, const signed_image::Signature &signature)
{
    std::array<unsigned char, SHA256_SIZE> digest{};
    if (const int error = mbedtls_sha256(data, length, digest.data(), 0); error != 0)
    {
        return error;
    }
    mbedtls_ecp_group group;
    mbedtls_ecp_point key;
    mbedtls_mpi r;
    mbedtls_mpi s;
    mbedtls_ecp_group_init(&group);
    mbedtls_ecp_point_init(&key);
    mbedtls_mpi_init(&r);
    mbedtls_mpi_init(&s);
    int error = mbedtls_ecp_group_load(&group, MBEDTLS_ECP_DP_SECP256R1);
    if (error == 0)
    {
        error = mbedtls_ecp_point_read_binary(&group, &key, OTA_PUBLIC_KEY, sizeof(OTA_PUBLIC_KEY));
    }
    if (error == 0)
    {
        error = mbedtls_mpi_read_binary(&r, signature.data(), P256_NUMBER_SIZE);
    }
    if (error == 0)
    {
        error = mbedtls_mpi_read_binary(&s, signature.data() + P256_NUMBER_SIZE, P256_NUMBER_SIZE);
    }
    if (error == 0)
    {
        error = mbedtls_ecdsa_verify(&group, digest.data(), digest.size(), &key, &r, &s);
    }
    mbedtls_mpi_free(&s);
    mbedtls_mpi_free(&r);
    mbedtls_ecp_point_free(&key);
    mbedtls_ecp_group_free(&group);
    return error;
}

UpdateCheck check_update(size_t size, const std::string &version)
{
    if (size < signed_image::TRAILER_BYTES || size % boot::PAGE_SIZE != 0 || size > erased_to)
    {
        return {"it isn't whole pages with a trailer", {}};
    }
    const uint8_t *image = boot::flash_at(boot::SLOT_OFFSETS[update_slot()]);
    const auto trailer = signed_image::decode(image + size - signed_image::TRAILER_BYTES);
    if (!trailer)
    {
        return {"it isn't signed", {}};
    }
    if (const auto why = signed_image::check(*trailer, size, {update_slot(), version, FIRMWARE_RELEASE}); !why.empty())
    {
        return {why, {}};
    }
    long_watchdog_update();
    const int error = check_signature(image, size - signed_image::SIGNED_FROM_END, trailer->signature);
    if (error == MBEDTLS_ERR_ECP_VERIFY_FAILED)
    {
        return {"its signature isn't the release key's", {}};
    }
    if (error != 0)
    {
        std::array<char, 32> failure{};
        (void)snprintf(failure.data(), failure.size(), "mbedTLS error -0x%04x", static_cast<unsigned>(-error));
        return {{}, failure.data()};
    }
    return {};
}

bool update_runs_in_its_slot()
{
    const uint8_t slot = update_slot();
    return boot::plausible_vectors(slot, boot::flash_at(boot::SLOT_OFFSETS[slot]));
}

void discard_update()
{
    if (erased_to == 0)
    {
        // Nothing written: the slot holds what it did
        return;
    }
    // Its vector table: without one, nothing written there can run
    const uint32_t slot = boot::SLOT_OFFSETS[update_slot()];
    if (!flash_write_safely([slot]() { flash_range_erase(slot, boot::SECTOR_SIZE); }))
    {
        printf("OTA: couldn't erase the update slot\n");
    }
    erased_to = 0;
}

void install_update(size_t size, const std::string &version)
{
    const uint8_t slot = update_slot();
    const auto records = boot::read_records();
    const boot::Image image = {static_cast<uint32_t>(size), boot::slot_crc(slot, static_cast<uint32_t>(size))};
    save_record(records, update_notes::installing(records.newest, slot, image, version));

    // Reboots into the bootloader, which starts the new firmware on trial
    watchdog_enable(1, true);
    while (true)
    {
        tight_loop_contents();
    }
}
