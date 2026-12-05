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
#
# Boards from before signing take only AES-encrypted images, with the key
# they were built with (PFB_AES_KEY, in secrets.cmake; the name is from
# pico_fota_bootloader): for them the build also seals the signed images into
# a bridge bundle, ehymnboard_ota_bridge_bundle.bin.
include(${CMAKE_CURRENT_LIST_DIR}/secrets.cmake OPTIONAL)

# A release, as .github/workflows/release.yml builds one (README.md,
# "Releases"): with neither WiFi networks nor the test CA compiled in, and
# no bridge bundle, so it holds no secret and anyone may download it. It
# needs no AES key, and uses none it's given. Checked below, once the other
# options are known.
option(EHYMNBOARD_RELEASE "A release build, for any board (see README.md, \"Releases\")" OFF)
if (NOT PFB_AES_KEY AND NOT EHYMNBOARD_RELEASE)
    message(FATAL_ERROR "PFB_AES_KEY is not set: copy secrets.example.cmake to secrets.cmake and set a key")
elseif (PFB_AES_KEY STREQUAL "CHANGEME" AND NOT EHYMNBOARD_RELEASE)
    message(WARNING "PFB_AES_KEY is the example key: don't install this build on a board")
endif()
if (PFB_AES_KEY AND NOT EHYMNBOARD_RELEASE AND (NOT PFB_AES_KEY MATCHES "^[0-9a-zA-Z]+$" OR PFB_AES_KEY MATCHES "^................................."))
    message(FATAL_ERROR "PFB_AES_KEY must be at most 32 letters and digits")
endif()
# Padded to 32 characters with 'x', as pico_fota_bootloader does
if (PFB_AES_KEY AND NOT EHYMNBOARD_RELEASE)
    string(LENGTH ${PFB_AES_KEY} aes_key_length)
    math(EXPR aes_key_padding "32 - ${aes_key_length}")
    string(REPEAT "x" ${aes_key_padding} aes_key_xs)
    set(EHYMNBOARD_OTA_AES_KEY "${PFB_AES_KEY}${aes_key_xs}")
endif()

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

# WiFi networks compiled in (src/secrets.h), which a board joins while its
# config has none. Boards in the field from before the board config know no
# others, so a build for them needs these; but signed images aren't
# encrypted, so a real build with them makes only the sealed bridge bundle.
option(EHYMNBOARD_BUILD_NETWORKS "Compile in src/secrets.h's WiFi networks" ON)
if (EHYMNBOARD_BUILD_NETWORKS AND NOT EXISTS ${CMAKE_CURRENT_LIST_DIR}/src/secrets.h)
    message(FATAL_ERROR "No src/secrets.h: copy src/secrets.example.h and add the networks, or configure "
        "with -DEHYMNBOARD_BUILD_NETWORKS=OFF for a build that joins only the networks in each board's config")
endif()
# Whether the build keeps its signed images, and bundles them: not a real
# build with the networks' passphrases compiled in, as signed images aren't
# encrypted and anyone can download what the server serves. It keeps only
# their sealed copies, the bridge's.
if (EHYMNBOARD_TEST_ROOT_CA OR NOT EHYMNBOARD_BUILD_NETWORKS)
    set(EHYMNBOARD_PLAIN_OTA_IMAGES ON)
else()
    set(EHYMNBOARD_PLAIN_OTA_IMAGES OFF)
endif()

if (EHYMNBOARD_RELEASE AND (EHYMNBOARD_TEST_ROOT_CA OR EHYMNBOARD_BUILD_NETWORKS))
    message(FATAL_ERROR "A release (EHYMNBOARD_RELEASE) has neither the test CA nor the build's networks in "
        "it: configure with -DEHYMNBOARD_TEST_ROOT_CA=OFF -DEHYMNBOARD_BUILD_NETWORKS=OFF")
endif()

# The image scripts' signing and sealing need pycryptodome, a uv dev dependency: use
# the uv environment (`uv sync`) when there is one
if (NOT Python_EXECUTABLE AND EXISTS ${CMAKE_CURRENT_LIST_DIR}/.venv/bin/python)
    set(Python_EXECUTABLE ${CMAKE_CURRENT_LIST_DIR}/.venv/bin/python)
endif()
find_package(Python COMPONENTS Interpreter REQUIRED)
set(OTA_IMAGE_SCRIPT ${CMAKE_CURRENT_LIST_DIR}/cmake/ota_image.py)

# pico_fota_bootloader, which boards ran before the A/B bootloader. Only its
# bootloader is built, for the emulator's test of moving a board off it; once
# every board is on the A/B bootloader, it can go.
set(PFB_WITH_IMAGE_ENCRYPTION ON)
set(PFB_WITH_SHA256_HASHING ON)
set(PFB_RESERVED_FILESYSTEM_SIZE_KB 8)
add_subdirectory(lib/pico_fota_bootloader)
set_target_properties(pico_fota_bootloader_lib PROPERTIES EXCLUDE_FROM_ALL ON)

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
# and the bridge image's second; see cmake/ota_image.py)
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
# a real board, so it trusts only the test OTA signing key, and seals its
# bridge images with the example AES key: real boards refuse both. CI builds
# this way.
option(EHYMNBOARD_TEST_ROOT_CA "Also trust the emulator's test root CA (tests only)" OFF)
set(TLS_ROOT_FILES ${CMAKE_CURRENT_LIST_DIR}/certs/roots.pem)
if (EHYMNBOARD_TEST_ROOT_CA)
    if (NOT PFB_AES_KEY STREQUAL "CHANGEME")
        message(FATAL_ERROR "EHYMNBOARD_TEST_ROOT_CA is for test builds, which need the example OTA key "
            "(PFB_AES_KEY CHANGEME): a board must never trust the test CA")
    endif()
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
    if (EHYMNBOARD_BUILD_NETWORKS)
        target_compile_definitions(${target} PRIVATE EHYMNBOARD_BUILD_NETWORKS=1)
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

# The OTA images of a build, for `slot` (a or b): its binary (${target}.bin),
# that signed (${target}_ota_image.bin), and that sealed for boards from
# before signing (${target}_ota_bridge_image.bin, not in a release). Only the
# binary without a signing key: release.yml signs a release's elsewhere
# (cmake/ota_image.py `release`). The signed one is kept only with
# EHYMNBOARD_PLAIN_OTA_IMAGES.
function(ehymnboard_ota_image target slot)
    set(plain ${CMAKE_CURRENT_BINARY_DIR}/${target}.bin)
    if (NOT EHYMNBOARD_OTA_SIGNING_KEY)
        add_custom_command(TARGET ${target} POST_BUILD
            COMMAND ${CMAKE_OBJCOPY} -O binary $<TARGET_FILE:${target}> ${plain})
        return()
    endif()
    set(signed ${CMAKE_CURRENT_BINARY_DIR}/${target}_ota_image.bin)
    set(bridge ${CMAKE_CURRENT_BINARY_DIR}/${target}_ota_bridge_image.bin)
    if (EHYMNBOARD_OTA_AES_KEY)
        set(seal COMMAND ${Python_EXECUTABLE} -I ${OTA_IMAGE_SCRIPT} seal --key ${EHYMNBOARD_OTA_AES_KEY} ${signed}
            ${bridge})
    else()
        set(seal)
        set(bridge)
    endif()
    set(byproducts ${signed} ${bridge})
    set(discard_signed)
    if (NOT EHYMNBOARD_PLAIN_OTA_IMAGES)
        set(byproducts ${bridge})
        set(discard_signed COMMAND ${CMAKE_COMMAND} -E remove -f ${signed})
    endif()
    add_custom_command(TARGET ${target} POST_BUILD
        COMMAND ${CMAKE_OBJCOPY} -O binary $<TARGET_FILE:${target}> ${plain}
        COMMAND ${Python_EXECUTABLE} -I ${OTA_IMAGE_SCRIPT} sign --key ${EHYMNBOARD_OTA_SIGNING_KEY}
            --public-key ${OTA_PUBLIC_KEY} --slot ${slot}
            --release-file ${CMAKE_CURRENT_BINARY_DIR}/firmware_release.txt
            --version-file ${CMAKE_CURRENT_BINARY_DIR}/firmware_version.txt ${plain} ${signed}
        ${seal}
        ${discard_signed}
        BYPRODUCTS ${byproducts}
        COMMENT "Making ${target}'s OTA images")
endfunction()

set(FIRMWARE_SOURCES
        src/main.cpp
        src/board_link.cpp
        src/board_messages.cpp
        src/boot_control.cpp
        src/boot_flash.cpp
        src/bootloader_images.S
        src/bootloader_install.cpp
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
# The firmware carries the A/B bootloader, to install it on boards still on
# pico_fota_bootloader (src/bootloader_install.h)
set_source_files_properties(src/bootloader_images.S PROPERTIES
    COMPILE_DEFINITIONS "EHB_STUB_BIN=\"${BOOT_STUB_BIN}\";EHB_BOOTLOADER_BIN=\"${BOOTLOADER_BIN}\""
    OBJECT_DEPENDS "${BOOT_STUB_BIN};${BOOTLOADER_BIN}")

# The firmware, once for each slot: ehymnboard runs from slot A (and is what
# boards on pico_fota_bootloader install), ehymnboard_b from slot B. Each
# compiles the same sources; only the link differs.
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
    add_dependencies(${target} ehymnboard_boot_stub ehymnboard_bootloader)
    add_dependencies(${target} ehymnboard_ota_public_key)
    target_link_libraries(${target} hardware_spi hardware_flash hardware_watchdog)
    ehymnboard_link_at(${target} ${origin} ${EHB_SLOT_LENGTH})
    ehymnboard_ota_image(${target} ${slot})
endforeach()
pico_add_extra_outputs(ehymnboard)

# The files to upload to the server: both slots' OTA images, from which the
# server gives each board the one for the slot it installs into. The bridge
# bundle, for boards from before signing, is uploaded once, to move them to
# firmware that checks signatures.
#
# Signed images aren't encrypted, and anyone can download what the server
# serves, so a real build with WiFi passphrases compiled in
# (EHYMNBOARD_BUILD_NETWORKS) makes only the bridge bundle, whose images are
# sealed.
if (EHYMNBOARD_OTA_AES_KEY)
    set(OTA_BUNDLE_KINDS ota_bridge)
else()
    # Nor leave an earlier configuration's to be uploaded by mistake
    file(REMOVE ${CMAKE_CURRENT_BINARY_DIR}/ehymnboard_ota_bridge_bundle.bin
        ${CMAKE_CURRENT_BINARY_DIR}/ehymnboard_ota_bridge_image.bin
        ${CMAKE_CURRENT_BINARY_DIR}/ehymnboard_b_ota_bridge_image.bin)
endif()
if (EHYMNBOARD_PLAIN_OTA_IMAGES)
    list(APPEND OTA_BUNDLE_KINDS ota)
else()
    # Nor leave any from an earlier configuration to be uploaded by mistake
    file(REMOVE ${CMAKE_CURRENT_BINARY_DIR}/ehymnboard_ota_bundle.bin
        ${CMAKE_CURRENT_BINARY_DIR}/ehymnboard_ota_image.bin ${CMAKE_CURRENT_BINARY_DIR}/ehymnboard_b_ota_image.bin)
    if (EHYMNBOARD_OTA_SIGNING_KEY)
        message(WARNING "src/secrets.h's WiFi passphrases are compiled in, so the build makes only the "
            "sealed bridge bundle, not ehymnboard_ota_bundle.bin: signed images aren't encrypted")
    endif()
endif()
if (EHYMNBOARD_OTA_SIGNING_KEY)
    foreach(kind ${OTA_BUNDLE_KINDS})
        set(out ${CMAKE_CURRENT_BINARY_DIR}/ehymnboard_${kind}_bundle.bin)
        add_custom_command(OUTPUT ${out}
            COMMAND ${Python_EXECUTABLE} -I ${OTA_IMAGE_SCRIPT} bundle
                ${CMAKE_CURRENT_BINARY_DIR}/ehymnboard_${kind}_image.bin
                ${CMAKE_CURRENT_BINARY_DIR}/ehymnboard_b_${kind}_image.bin ${out}
            DEPENDS ehymnboard ehymnboard_b ${OTA_IMAGE_SCRIPT}
            COMMENT "Bundling the ${kind} images")
        list(APPEND OTA_BUNDLES ${out})
    endforeach()
    add_custom_target(ehymnboard_ota_bundle ALL DEPENDS ${OTA_BUNDLES})
else()
    # Signed elsewhere, if at all: don't leave an earlier configuration's
    # bundles or images, which this one can't remake
    file(REMOVE ${CMAKE_CURRENT_BINARY_DIR}/ehymnboard_ota_bundle.bin
        ${CMAKE_CURRENT_BINARY_DIR}/ehymnboard_ota_image.bin ${CMAKE_CURRENT_BINARY_DIR}/ehymnboard_b_ota_image.bin
        ${CMAKE_CURRENT_BINARY_DIR}/ehymnboard_ota_bridge_bundle.bin
        ${CMAKE_CURRENT_BINARY_DIR}/ehymnboard_ota_bridge_image.bin
        ${CMAKE_CURRENT_BINARY_DIR}/ehymnboard_b_ota_bridge_image.bin)
endif()

# Marks a release build's directory once both slots' binaries are built:
# cmake/ota_image.py `release` signs only a directory with this in it, as
# any other build's binaries may hold WiFi passphrases. Every configure
# removes it, so a directory reconfigured as a release has it only once its
# binaries are the release's.
set(RELEASE_BUILD_MARKER ${CMAKE_CURRENT_BINARY_DIR}/ehymnboard_release_build.txt)
file(REMOVE ${RELEASE_BUILD_MARKER})
if (EHYMNBOARD_RELEASE)
    set(release_build_text ${CMAKE_CURRENT_BINARY_DIR}/generated/release_build.txt)
    file(WRITE ${release_build_text} "A release build (EHYMNBOARD_RELEASE): no WiFi networks or test CA in it\n")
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
