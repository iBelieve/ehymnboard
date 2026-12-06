# Generated Cmake Pico project file

cmake_minimum_required(VERSION 3.13)

set(CMAKE_C_STANDARD 11)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)

# Initialise pico_sdk from installed location
# (note this can come from environment, CMake cache etc)

# == DO NOT EDIT THE FOLLOWING LINES for the Raspberry Pi Pico VS Code Extension to work ==
if(WIN32)
    set(USERHOME $ENV{USERPROFILE})
else()
    set(USERHOME $ENV{HOME})
endif()
set(sdkVersion 2.3.1)
set(toolchainVersion 15_2_Rel1)
set(picotoolVersion 2.3.1)
set(picoVscode ${USERHOME}/.pico-sdk/cmake/pico-vscode.cmake)
if (EXISTS ${picoVscode})
    include(${picoVscode})
endif()
# ====================================================================================
set(PICO_BOARD pico_w CACHE STRING "Board type")

# Pull in Raspberry Pi Pico SDK (must be before project)
include(pico_sdk_import.cmake)

project(ehymnboard C CXX ASM)

# Initialise the Raspberry Pi Pico SDK
pico_sdk_init()

# Over-the-air updates: the firmware runs in place from slot A or slot B of
# flash, linked once for each, and the A/B bootloader (src/bootloader_main.cpp)
# starts one of them, putting new firmware on trial and going back to the
# other slot if it doesn't commit. See src/boot_control.h for the flash
# layout and README.md ("OTA updates").
#
# OTA images are signed (cmake/ota_image.py `sign`, src/signed_image.h): a
# board installs only those signed with the release key, whose public half
# (certs/ota-signing.pub.pem) it's built with. A build signs its own images if
# it has the private key: EHYMNBOARD_OTA_SIGNING_KEY, a PEM file's path, in
# secrets.cmake or -D. Test builds (EHYMNBOARD_TEST_ROOT_CA) use the test key
# in certs/test instead, so no real board takes their images.
include(${CMAKE_CURRENT_LIST_DIR}/secrets.cmake OPTIONAL)

# A release, as .github/workflows/release.yml builds one (README.md,
# "Releases"): without the test CA, so anyone may download it and any board
# may install it. Checked below, once the other options are known.
option(EHYMNBOARD_RELEASE "A release build, for any board (see README.md, \"Releases\")" OFF)

if (EHYMNBOARD_TEST_ROOT_CA)
    set(OTA_PUBLIC_KEY ${CMAKE_CURRENT_LIST_DIR}/certs/test/ota-signing.pub.pem)
    set(EHYMNBOARD_OTA_SIGNING_KEY ${CMAKE_CURRENT_LIST_DIR}/certs/test/ota-signing.key)
else()
    set(OTA_PUBLIC_KEY ${CMAKE_CURRENT_LIST_DIR}/certs/ota-signing.pub.pem)
    if (NOT EXISTS ${OTA_PUBLIC_KEY})
        message(FATAL_ERROR "No ${OTA_PUBLIC_KEY}: the release key's public half, which boards check "
            "updates with (see README.md, \"Signing\")")
    endif()
    # A release's binaries are signed elsewhere (cmake/ota_image.py `release`)
    if (NOT EHYMNBOARD_OTA_SIGNING_KEY AND NOT EHYMNBOARD_RELEASE)
        message(WARNING "No EHYMNBOARD_OTA_SIGNING_KEY: the build makes no OTA images, only the UF2s")
    endif()
endif()
if (EHYMNBOARD_OTA_SIGNING_KEY)
    # Relative to this directory, where README.md has it made
    get_filename_component(EHYMNBOARD_OTA_SIGNING_KEY ${EHYMNBOARD_OTA_SIGNING_KEY} ABSOLUTE
        BASE_DIR ${CMAKE_CURRENT_LIST_DIR})
    if (NOT EXISTS ${EHYMNBOARD_OTA_SIGNING_KEY})
        message(FATAL_ERROR "EHYMNBOARD_OTA_SIGNING_KEY: no ${EHYMNBOARD_OTA_SIGNING_KEY}")
    endif()
endif()

if (EHYMNBOARD_RELEASE AND EHYMNBOARD_TEST_ROOT_CA)
    message(FATAL_ERROR "A release (EHYMNBOARD_RELEASE) doesn't trust the test CA: configure with "
        "-DEHYMNBOARD_TEST_ROOT_CA=OFF")
endif()

# The image scripts' signing needs pycryptodome, a uv dev dependency: use
# the uv environment (`uv sync`) when there is one
if (NOT Python_EXECUTABLE AND EXISTS ${CMAKE_CURRENT_LIST_DIR}/.venv/bin/python)
    set(Python_EXECUTABLE ${CMAKE_CURRENT_LIST_DIR}/.venv/bin/python)
endif()
find_package(Python COMPONENTS Interpreter REQUIRED)
set(OTA_IMAGE_SCRIPT ${CMAKE_CURRENT_LIST_DIR}/cmake/ota_image.py)

# Links `target` to run from flash at `origin` (an address), with at most
# `length` bytes of image
function(ehymnboard_link_at target origin length)
    set(EHB_FLASH_ORIGIN ${origin})
    set(EHB_FLASH_LENGTH ${length})
    set(script ${CMAKE_CURRENT_BINARY_DIR}/${target}.ld)
    configure_file(${CMAKE_CURRENT_LIST_DIR}/cmake/run_in_place.ld.in ${script} @ONLY)
    pico_set_linker_script(${target} ${script})
endfunction()

# Flash layout, as in src/boot_control.h: the bootloader in the first three
# sectors of its area (BOOTLOADER_MAX_SIZE, leaving room for a second copy
# later), and the two slots (each less the signed image's 256-byte trailer,
# and room for a second that images sealed for pico_fota_bootloader had; see
# cmake/ota_image.py)
set(EHB_BOOTLOADER_ORIGIN 0x10001000)
set(EHB_BOOTLOADER_LENGTH 0x3000)
set(EHB_SLOT_A_ORIGIN 0x1000A000)
set(EHB_SLOT_B_ORIGIN 0x10104000)
set(EHB_SLOT_LENGTH 0xF9E00)

# CI passes -DWERROR=ON; warnings are treated as errors there, so fix any
# warnings before pushing
option(WERROR "Treat compiler warnings as errors" OFF)

# --- The A/B bootloader -------------------------------------------------------

# Flash's first sector: boot2 and the stub that starts the bootloader (or
# slot A, while there's no complete bootloader)
add_executable(ehymnboard_boot_stub src/boot_stub.S $<TARGET_OBJECTS:bs2_default_library>)
target_link_options(ehymnboard_boot_stub PRIVATE -nostartfiles -nostdlib
    "LINKER:--script=${CMAKE_CURRENT_LIST_DIR}/cmake/boot_stub.ld")
set_target_properties(ehymnboard_boot_stub PROPERTIES LINK_DEPENDS ${CMAKE_CURRENT_LIST_DIR}/cmake/boot_stub.ld)
set(BOOT_STUB_BIN ${CMAKE_CURRENT_BINARY_DIR}/ehymnboard_boot_stub.bin)
add_custom_command(TARGET ehymnboard_boot_stub POST_BUILD
    COMMAND ${CMAKE_OBJCOPY} -O binary $<TARGET_FILE:ehymnboard_boot_stub> ${BOOT_STUB_BIN}
    BYPRODUCTS ${BOOT_STUB_BIN})

add_executable(ehymnboard_bootloader
        src/bootloader_main.cpp
        src/boot_control.cpp
        src/boot_flash.cpp
)
target_compile_options(ehymnboard_bootloader PRIVATE -Os -Wall -Wextra)
if (WERROR)
    target_compile_options(ehymnboard_bootloader PRIVATE -Werror)
endif()
target_link_libraries(ehymnboard_bootloader
        pico_stdlib
        hardware_flash
        hardware_watchdog
        hardware_resets)
pico_enable_stdio_uart(ehymnboard_bootloader 0)
pico_enable_stdio_usb(ehymnboard_bootloader 0)
ehymnboard_link_at(ehymnboard_bootloader ${EHB_BOOTLOADER_ORIGIN} ${EHB_BOOTLOADER_LENGTH})
set(BOOTLOADER_BIN ${CMAKE_CURRENT_BINARY_DIR}/ehymnboard_bootloader.bin)
add_custom_command(TARGET ehymnboard_bootloader POST_BUILD
    COMMAND ${CMAKE_OBJCOPY} -O binary $<TARGET_FILE:ehymnboard_bootloader> ${BOOTLOADER_BIN}
    BYPRODUCTS ${BOOTLOADER_BIN})

# Both parts as one UF2 (with the marker that tells the stub the bootloader
# is complete), for installing over USB and for the emulator
set(BOOTLOADER_UF2 ${CMAKE_CURRENT_BINARY_DIR}/ehymnboard_bootloader.uf2)
add_custom_command(OUTPUT ${BOOTLOADER_UF2}
    COMMAND ${Python_EXECUTABLE} -I ${OTA_IMAGE_SCRIPT} bootloader-uf2 ${BOOT_STUB_BIN} ${BOOTLOADER_BIN}
        ${BOOTLOADER_UF2}
    DEPENDS ehymnboard_boot_stub ehymnboard_bootloader ${OTA_IMAGE_SCRIPT}
    COMMENT "Making the A/B bootloader's UF2")
add_custom_target(ehymnboard_bootloader_uf2 ALL DEPENDS ${BOOTLOADER_UF2})

# TLS: every request and the socket go to https:// and wss:// on this host,
# checked against the root CAs in certs/roots.pem (see src/tls.h)
set(EHYMNBOARD_SERVER_HOST "hymnboard.sonrise.io" CACHE STRING
    "The server's host name, for https:// and wss://")
# For the emulator's tests: also trust certs/test/root.pem, under which this
# repository has a certificate for the server's name together with its private
# key (certs/test/server.key). A build that trusts it must never reach
# a real board, so it trusts only the test OTA signing key and signs its
# images with that: real boards refuse them. CI builds this way.
option(EHYMNBOARD_TEST_ROOT_CA "Also trust the emulator's test root CA (tests only)" OFF)
set(TLS_ROOT_FILES ${CMAKE_CURRENT_LIST_DIR}/certs/roots.pem)
if (EHYMNBOARD_TEST_ROOT_CA)
    message(WARNING "EHYMNBOARD_TEST_ROOT_CA: this build trusts the test CA; don't install it on a board")
    list(APPEND TLS_ROOT_FILES ${CMAKE_CURRENT_LIST_DIR}/certs/test/root.pem)
endif()
set(TLS_ROOTS_HEADER ${CMAKE_CURRENT_BINARY_DIR}/generated/tls_roots.h)
add_custom_command(
    OUTPUT ${TLS_ROOTS_HEADER}
    COMMAND ${Python_EXECUTABLE} -I ${CMAKE_CURRENT_LIST_DIR}/cmake/embed_roots.py ${TLS_ROOTS_HEADER}
        ${TLS_ROOT_FILES}
    DEPENDS ${CMAKE_CURRENT_LIST_DIR}/cmake/embed_roots.py ${TLS_ROOT_FILES}
    COMMENT "Embedding the TLS root CAs"
)
add_custom_target(ehymnboard_tls_roots DEPENDS ${TLS_ROOTS_HEADER})

# With altcp on (for TLS), pico_lwip_http also builds lwIP's proxy-connect
# code, which -Wextra warns about. It's not ours, and nothing here uses it.
set_source_files_properties(${PICO_LWIP_PATH}/src/apps/http/altcp_proxyconnect.c
    PROPERTIES COMPILE_OPTIONS -Wno-missing-field-initializers)

# What both firmware images need for TLS
function(ehymnboard_use_tls target)
    add_dependencies(${target} ehymnboard_tls_roots)
    target_compile_definitions(${target} PRIVATE EHYMNBOARD_SERVER_HOST="${EHYMNBOARD_SERVER_HOST}")
    target_link_libraries(${target} pico_lwip_mbedtls pico_mbedtls)
    if (EHYMNBOARD_TEST_ROOT_CA)
        target_compile_definitions(${target} PRIVATE EHYMNBOARD_TEST_ROOT_CA=1)
    endif()
endfunction()

# --- The firmware -------------------------------------------------------------

# Regenerate the firmware version on every build (the image and its reported
# version must always match). Also written to firmware_version.txt for
# uploading alongside the OTA bundle.
add_custom_target(ehymnboard_firmware_version
    COMMAND ${CMAKE_COMMAND}
        -DSOURCE_DIR=${CMAKE_CURRENT_LIST_DIR}
        -DOUTPUT_HEADER=${CMAKE_CURRENT_BINARY_DIR}/generated/firmware_version.h
        -DOUTPUT_TEXT=${CMAKE_CURRENT_BINARY_DIR}/firmware_version.txt
        -DOUTPUT_RELEASE=${CMAKE_CURRENT_BINARY_DIR}/firmware_release.txt
        -P ${CMAKE_CURRENT_LIST_DIR}/cmake/firmware_version.cmake
    BYPRODUCTS
        ${CMAKE_CURRENT_BINARY_DIR}/generated/firmware_version.h
        ${CMAKE_CURRENT_BINARY_DIR}/firmware_version.txt
        ${CMAKE_CURRENT_BINARY_DIR}/firmware_release.txt
    COMMENT "Generating firmware version"
)
file(MAKE_DIRECTORY ${CMAKE_CURRENT_BINARY_DIR}/generated)

# The public key the firmware checks OTA images with
set(OTA_PUBLIC_KEY_HEADER ${CMAKE_CURRENT_BINARY_DIR}/generated/ota_public_key.h)
add_custom_command(
    OUTPUT ${OTA_PUBLIC_KEY_HEADER}
    COMMAND ${Python_EXECUTABLE} -I ${OTA_IMAGE_SCRIPT} public-key ${OTA_PUBLIC_KEY} ${OTA_PUBLIC_KEY_HEADER}
    DEPENDS ${OTA_IMAGE_SCRIPT} ${OTA_PUBLIC_KEY}
    COMMENT "Embedding the OTA public key"
)
add_custom_target(ehymnboard_ota_public_key DEPENDS ${OTA_PUBLIC_KEY_HEADER})

# What every firmware build has: USB stdio, the warnings, the generated
# headers, TLS and the libraries the shared sources use
function(ehymnboard_firmware_common target)
    add_dependencies(${target} ehymnboard_firmware_version)
    ehymnboard_use_tls(${target})
    pico_enable_stdio_uart(${target} 0)
    pico_enable_stdio_usb(${target} 1)
    target_compile_options(${target} PRIVATE -Wall -Wextra)
    if (WERROR)
        target_compile_options(${target} PRIVATE -Werror)
    endif()
    target_include_directories(${target} PRIVATE
            ${CMAKE_CURRENT_LIST_DIR}/src
            ${CMAKE_CURRENT_BINARY_DIR}/generated
    )
    target_link_libraries(${target}
            pico_stdlib
            pico_cyw43_arch_lwip_threadsafe_background
            pico_lwip_http
            pico_unique_id
    )
endfunction()

# The OTA images of a build, for `slot` (a or b): its binary (${target}.bin)
# and that signed (${target}_ota_image.bin). Only the binary without a
# signing key: release.yml signs a release's elsewhere (cmake/ota_image.py
# `release`).
function(ehymnboard_ota_image target slot)
    set(plain ${CMAKE_CURRENT_BINARY_DIR}/${target}.bin)
    if (NOT EHYMNBOARD_OTA_SIGNING_KEY)
        add_custom_command(TARGET ${target} POST_BUILD
            COMMAND ${CMAKE_OBJCOPY} -O binary $<TARGET_FILE:${target}> ${plain})
        return()
    endif()
    set(signed ${CMAKE_CURRENT_BINARY_DIR}/${target}_ota_image.bin)
    add_custom_command(TARGET ${target} POST_BUILD
        COMMAND ${CMAKE_OBJCOPY} -O binary $<TARGET_FILE:${target}> ${plain}
        COMMAND ${Python_EXECUTABLE} -I ${OTA_IMAGE_SCRIPT} sign --key ${EHYMNBOARD_OTA_SIGNING_KEY}
            --public-key ${OTA_PUBLIC_KEY} --slot ${slot}
            --release-file ${CMAKE_CURRENT_BINARY_DIR}/firmware_release.txt
            --version-file ${CMAKE_CURRENT_BINARY_DIR}/firmware_version.txt ${plain} ${signed}
        BYPRODUCTS ${signed}
        COMMENT "Making ${target}'s OTA image")
endfunction()

set(FIRMWARE_SOURCES
        src/main.cpp
        src/board_link.cpp
        src/board_messages.cpp
        src/boot_control.cpp
        src/boot_flash.cpp
        src/config_console.cpp
        src/config_store.cpp
        src/console.cpp
        src/device_config.cpp
        src/fetch_image.cpp
        src/flash_write.cpp
        src/healthchecks.cpp
        src/http_headers.cpp
        src/long_watchdog.cpp
        src/malloc_lock.cpp
        src/ota.cpp
        src/ota_slots.cpp
        src/request_path.cpp
        src/saved_state.cpp
        src/shown_images.cpp
        src/signed_image.cpp
        src/state.cpp
        src/tls.cpp
        src/update_notes.cpp
        src/utils.cpp
        src/waveshare.cpp
        src/wifi.cpp
        src/ws_client.cpp
        src/ws_connection.cpp
        src/ws_frame.cpp
        src/ws_handshake.cpp
)
# The firmware, once for each slot: ehymnboard runs from slot A, ehymnboard_b
# from slot B. Each compiles the same sources; only the link differs.
foreach(slot a b)
    if (slot STREQUAL "a")
        set(target ehymnboard)
        set(origin ${EHB_SLOT_A_ORIGIN})
    else()
        set(target ehymnboard_b)
        set(origin ${EHB_SLOT_B_ORIGIN})
    endif()
    add_executable(${target} ${FIRMWARE_SOURCES})
    pico_set_program_name(${target} "ehymnboard")
    ehymnboard_firmware_common(${target})
    add_dependencies(${target} ehymnboard_ota_public_key)
    target_link_libraries(${target} hardware_spi hardware_flash hardware_watchdog)
    ehymnboard_link_at(${target} ${origin} ${EHB_SLOT_LENGTH})
    ehymnboard_ota_image(${target} ${slot})
endforeach()
pico_add_extra_outputs(ehymnboard)

# The file to upload to the server: both slots' OTA images, from which the
# server gives each board the one for the slot it installs into
set(OTA_BUNDLE ${CMAKE_CURRENT_BINARY_DIR}/ehymnboard_ota_bundle.bin)
# Nor leave an earlier configuration's bridge (images sealed for boards on
# pico_fota_bootloader, which no board runs any more) to be uploaded by mistake
file(REMOVE ${CMAKE_CURRENT_BINARY_DIR}/ehymnboard_ota_bridge_bundle.bin
    ${CMAKE_CURRENT_BINARY_DIR}/ehymnboard_ota_bridge_image.bin
    ${CMAKE_CURRENT_BINARY_DIR}/ehymnboard_b_ota_bridge_image.bin)
if (EHYMNBOARD_OTA_SIGNING_KEY)
    add_custom_command(OUTPUT ${OTA_BUNDLE}
        COMMAND ${Python_EXECUTABLE} -I ${OTA_IMAGE_SCRIPT} bundle
            ${CMAKE_CURRENT_BINARY_DIR}/ehymnboard_ota_image.bin
            ${CMAKE_CURRENT_BINARY_DIR}/ehymnboard_b_ota_image.bin ${OTA_BUNDLE}
        DEPENDS ehymnboard ehymnboard_b ${OTA_IMAGE_SCRIPT}
        COMMENT "Bundling the OTA images")
    add_custom_target(ehymnboard_ota_bundle ALL DEPENDS ${OTA_BUNDLE})
else()
    # Signed elsewhere, if at all: don't leave an earlier configuration's
    # bundle or images, which this one can't remake
    file(REMOVE ${OTA_BUNDLE} ${CMAKE_CURRENT_BINARY_DIR}/ehymnboard_ota_image.bin
        ${CMAKE_CURRENT_BINARY_DIR}/ehymnboard_b_ota_image.bin)
endif()

# Marks a release build's directory once both slots' binaries are built:
# cmake/ota_image.py `release` signs only a directory with this in it, as
# any other build's may trust the test CA. Every configure
# removes it, so a directory reconfigured as a release has it only once its
# binaries are the release's.
set(RELEASE_BUILD_MARKER ${CMAKE_CURRENT_BINARY_DIR}/ehymnboard_release_build.txt)
file(REMOVE ${RELEASE_BUILD_MARKER})
if (EHYMNBOARD_RELEASE)
    set(release_build_text ${CMAKE_CURRENT_BINARY_DIR}/generated/release_build.txt)
    file(WRITE ${release_build_text} "A release build (EHYMNBOARD_RELEASE): no test CA in it\n")
    add_custom_command(OUTPUT ${RELEASE_BUILD_MARKER}
        COMMAND ${CMAKE_COMMAND} -E copy ${release_build_text} ${RELEASE_BUILD_MARKER}
        DEPENDS ehymnboard ehymnboard_b ${release_build_text}
        COMMENT "Marking the release build's binaries")
    add_custom_target(ehymnboard_release_build ALL DEPENDS ${RELEASE_BUILD_MARKER})
endif()

# The WebSocket client as the Autobahn test suite's echo client, for the
# emulator to run against the suite's fuzzingserver (see
# emulator/autobahn/README.md). Not for real boards.
add_executable(ehymnboard_autobahn
        src/autobahn_main.cpp
        src/boot_control.cpp
        src/config_console.cpp
        src/config_store.cpp
        src/console.cpp
        src/device_config.cpp
        src/flash_write.cpp
        src/http_headers.cpp
        src/long_watchdog.cpp
        src/malloc_lock.cpp
        src/request_path.cpp
        src/saved_state.cpp
        src/state.cpp
        src/tls.cpp
        src/utils.cpp
        src/wifi.cpp
        src/ws_client.cpp
        src/ws_frame.cpp
        src/ws_handshake.cpp
)
ehymnboard_firmware_common(ehymnboard_autobahn)
# Linked like the real firmware in slot A, so the emulator boots it the same way
ehymnboard_link_at(ehymnboard_autobahn ${EHB_SLOT_A_ORIGIN} ${EHB_SLOT_LENGTH})
pico_add_extra_outputs(ehymnboard_autobahn)
