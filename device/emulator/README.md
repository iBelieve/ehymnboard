# Firmware emulator

Runs the real firmware in [rp2040js](https://github.com/wokwi/rp2040js) on an
emulated eHymnBoard: a Pico W with a fake CYW43439 WiFi chip, a scripted
access point with its own LAN (DHCP, DNS, TCP), a mock hymn board server,
three e-paper panels modeled on their SSD1677 controller, and flash that
survives reboots. The unmodified pico-sdk WiFi driver, lwIP and the firmware's
HTTP client all run as they would on a real board, so tests can exercise WiFi
and server failures that are hard to set up on hardware. Everything runs
locally and no Wokwi account is needed.

## Run the scenario tests

Build the firmware with `-DEHYMNBOARD_TEST_ROOT_CA=ON`, so it trusts the
emulator's TLS server, then:

```sh
cd device/emulator
pnpm install
pnpm test                                   # uses ../build/ehymnboard.uf2
FIRMWARE_UF2=/path/to/ehymnboard.uf2 pnpm test
EMULATOR_VERBOSE=1 pnpm test                # print serial output and events
EMULATOR_SHARD=2/4 pnpm test                # the second quarter of the tests
```

CI splits the tests across jobs with `$EMULATOR_SHARD`: each file's tests go
round the shards in turn, so every shard gets about as much of each file. A
test file imports `test` from `test/helpers.ts` (not from `node:test`) to be
split.

`$FIRMWARE_UF2` must sit in its build directory: the A/B bootloader's UF2
(`ehymnboard_bootloader.uf2`), `firmware_version.txt`, both slots' OTA images
(`ehymnboard_ota_image.bin` and `ehymnboard_b_ota_image.bin`) and their
bundle (`ehymnboard_ota_bundle.bin`) are read from beside it, and the ELFs of
the firmware, of its slot B build (`ehymnboard_b.elf`) and of the A/B
bootloader (`ehymnboard_bootloader.elf`), for the fast paths.

An emulated board starts with WiFi networks in its config, as if set up over
USB: `DEFAULT_CONFIG` (`src/device-config.ts`), whose `SSID_1` is the fake
AP's. Its `config` option gives it others, or none (`null`), as on a board
fresh from the factory.

The emulator is TypeScript that Node runs directly (type stripping, so no
build step and only erasable syntax). Its own checks, all run in CI:

```sh
pnpm run typecheck      # tsc 7
pnpm run lint           # oxlint, type-aware rules via tsrs
# Prettier runs from the repository root: pnpm run format:check
```

CI runs the tests against the firmware the `firmware` job builds (the
`emulator` jobs in `.github/workflows/ci.yml`, one per shard). The whole suite
takes minutes even with the fast paths, though sleeps jump straight to the
next timer alarm, so simulated time runs far faster than real time.

| Test file               | Covers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `happy-path.test.ts`    | Join, healthcheck, the WebSocket goes live, all three screens drawn intact, five quiet minutes of pings and no polling, a pushed image redraws only its screen within half a second                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `socket.test.ts`        | The WebSocket: reconnecting after a close (catching up on a change), backoff and jitter, a dead socket (no pong, no state), a replaced socket, a reset, a refused board rebooting after 3 minutes, a failed image retried while the socket stays up, downloads failing for 3 minutes rebooting, an image without an ETag drawn once, pings between slow downloads, two long state messages in a row, a redraw asked for mid-round done on every screen                                                                                                                                                                                                                                                                                                                                                                                      |
| `pio-bus.test.ts`       | The same first loop over the real PIO/DMA gSPI driver instead of the fast path                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `wifi.test.ts`          | Unknown networks skipped, wrong password retried, no known network                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `server-errors.test.ts` | A connection closed mid-image, a wrong-size image, a reset connection, an unknown host                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `panels.test.ts`        | Each screen gets exactly Waveshare's documented full-update sequence with no controller faults, all three downloaded before any updates and then updating together; a panel stuck busy (as it's reset, or in its update, beside the others drawing) counts as one that didn't draw, switched off without a reboot, while the other screens still update; BUSY going high late isn't taken for the end of an update; a panel that misses an update is drawn again at once, and one that doesn't respond is reported as never drawn and tried again only when its own lines change (not on another screen's change, a reconnect or a reboot, nor when the image it got was newer than the state message, and an image without an ETag doesn't make it give up on the one it showed), its redraw failing to download being no reason to reboot |
| `epaper.test.ts`        | The panel model on its own: RAM window and address counters, gate lines, BUSY, deep sleep, partial updates (display mode 2) and fault detection                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `partial.test.ts`       | Partial refresh with the state's `partial` option: full updates until the board knows what a panel shows, then partial ones from the image it keeps, every fifth and the nightly redraw full, full and partial never mixed in one round, a panel that failed to draw not making the others full, the screens a change updates partially updating together once all are downloaded, nothing redrawn when the option turns on or off, heap headroom with busy screens near the budget                                                                                                                                                                                                                                                                                                                                                         |
| `tls.test.ts`           | TLS to the server by name (SNI) with ECDHE, sessions resumed for downloads, an RSA certificate, a certificate for another name or from an untrusted CA refused (and recovered from), a handshake that never finishes, heap headroom                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `recovery.test.ts`      | WiFi lost for good, the 3 minute reboot without a socket, rejoin with ETags kept in flash                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `backend.test.ts`       | Requests and the WebSocket forwarded to a real server: its answers shown, 304s, Host kept, framing passed through as sent, a refused connection                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `ota.test.ts`           | OTA updates through the A/B bootloader: installed into the other slot, committed once live, kept through a power cut, the next one back into slot A; rolled back after the trial boots, tried once more if it never reached the server, then skipped; tried again after a rollback when its trial fell in an outage, or when the old firmware can't get online either; rolled back at once when it can't make requests; a power cut during a trial boot; pushed over the socket; a failed check retried within 5 minutes; hourly checks; power cut mid-download; the bundle to upload is the build's two signed images                                                                                                                                                                                                                      |
| `ota-rejects.test.ts`   | OTA images refused or given up on (changed after signing, another key, unsigned, for or built for the other slot, another version, an older release, bad size, cut off, stalled, replaced) leave the board on its firmware, working; a refused image has the start of its slot erased                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `power-cuts.test.ts`    | A power cut during each boot record write of an update (the installer's, the bootloader's trial boot, the commit) leaves the board working, and on the update; a power cut while a rollback is noted neither redraws the panels nor rejects the next update                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `config.test.ts`        | The board's own config, set over USB: a fresh board joins a network set over USB without a reboot and keeps it, networks added, changed and removed, the server set over USB, its secret (made at boot if none) sent on its socket, bad commands refused, flash written only for changes, a power cut while saving keeps the last config, new firmware on trial not rebooted                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

## Run the firmware interactively

```sh
node src/run.ts ../build/ehymnboard.uf2 --seconds 60   # simulated seconds
```

`--trace` logs every gSPI transaction and ioctl.

## Writing a test

`src/emulator.ts` puts the pieces together. `new Emulator({ firmware })` (or
`boot()` from `test/helpers.ts`) gives you:

- `waitForSerial(text, ms, fromIndex)` runs until the firmware prints `text`
  (a string or RegExp) and returns the index after it; `waitFor(what, cond, ms)`
  runs until a condition holds. Both throw with the serial tail on timeout.
- `server` is the `MockServer`: `setImage(screen, version)` changes an image
  (and pushes the new state to the board's socket), and
  `override = (req) => response` answers a request yourself. `sockets` lists
  the board's WebSockets (`received` messages, `close(code)`, `drop()`);
  `upgradeStatus`, `answerPings` and `sendStateOnOpen` break the socket in
  different ways. A response
  is `{ status, headers, body }`, plus `stall`, `reset` or `truncateAt` to
  break the connection.
- `net.requests` lists every HTTP request with its status, `displays` every
  panel refresh with the image now on it, `reboots` the watchdog resets.
- `board.panels[i]` is each screen's controller: `transcript` (every command,
  its data, and power and reset events), `faults` (rules from the panel manual
  the firmware broke), `stuckBusy` to make one hang (`stuckInUpdate` only once a display update starts), `missUpdates` to make it
  miss that many display updates (BUSY stays low, nothing is drawn),
  `unresponsive` to make it act as if it weren't connected, and `busyRiseMs`
  for how long BUSY takes to go high after a command.
- `server.firmware = { version, images: [a, b] }` offers an OTA update, as the
  real server does after an upload, serving each slot's image for `?slot=`
  (`server.setFirmware()` also pushes it). `OtaBuild` (`src/ota-image.ts`)
  takes the binaries out of the build's signed images for both slots and
  signs them again with the test key (`device/certs/test/`) under another
  version: `imagesFor(nextVersion("ota2"))`, or `bundleFor()` for an upload;
  `imageFor()` takes other trailer fields too.
- `board.cutPowerDuring(n, filter)` cuts the power part way through the nth
  flash erase or program `filter` picks, and powers the board back on.
- `backend: "http://host:port"` (an option) sends the board's requests to a
  real server instead of `server`, byte for byte, and passes its answers back
  unchanged; the full-stack tests in [`e2e/`](../../e2e/README.md) use it.
  Drive such a board with the async `runFor`, `untilSerial` and `until`
  (`run`, `waitForSerial` and `waitFor` with the same arguments), which stop
  the simulated clock while the server answers; the synchronous methods
  throw if a request is waiting.
- `tlsCert` (an option, or `net.tlsCert`) makes the TLS server show one test
  certificate whatever name the board asks for: `server-rsa`, `wrong-host`
  (another name) or `untrusted` (a CA the board doesn't trust).
  `net.tlsStall` accepts TLS connections but never answers their handshake.
  Each request in `net.requests` has `tls`: the name the board asked for
  (SNI), whether it resumed a session, and the cipher.
- `powerCycle()` unplugs the board and plugs it back in. `dropLink()` takes the AP away. `aps` (an option) lists the networks in
  range, each `{ ssid, password?, bssid?, rssi?, channel? }`.

## How it works

The emulator's source is in `src/` and its tests are in `test/`.

- `fake-cyw43.ts` models the WiFi chip at the gSPI level: the bus and
  backplane registers the driver polls, the firmware download (discarded),
  ioctls and iovars over SDPCM, async events for scans and joins (including
  wrong-password and missing-network failures), and Ethernet frames once
  joined. It raises GPIO 24 as the host-wake interrupt while it has packets
  queued. It can be driven bit by bit from the PIO pins (GPIO 23, 24, 25, 29)
  or a transfer at a time.
- `epaper.ts` models the Waveshare 13.3" e-Paper HAT (K): its SSD1677
  command set with parameter counts, the RAM window and address counters (X in
  pixels, 8 per byte), data entry modes, gate lines, hardware and software
  reset, deep sleep, and BUSY for the manual's typical 4 s full update. The
  controller is busy from the command on, but BUSY only goes high half a
  millisecond later, so firmware that reads it straight after the command
  and cuts the power cuts the update short (a fault, with nothing drawn). What a
  screen shows is its RAM as addressed, so a wrong window or entry mode shows
  up as a wrong image. Sources: the panel's user manual (Rev 1.0, sections 6,
  7.2 and 10.2) and Waveshare's epd13in3k drivers.
- `board.ts` builds the RP2040, wires the panels' power, reset, chip select,
  data/command and busy pins and SPI0, keeps a flash image
  (bootrom erase and program calls are answered directly, as rp2040js has no
  QSPI flash model), and rebuilds the chip from that flash on a watchdog
  reset. The firmware is built to run from the A/B bootloader's slots, so the
  bootloader's UF2 from the same build (`ehymnboard_bootloader.uf2`) is
  flashed first (or another, with `bootloader:`), and OTA updates go through
  it just as on a board. When the firmware's `.elf` sits next to its `.uf2`, calls to
  `cyw43_spi_transfer()` are answered directly (a fast path); otherwise, or
  with `pioBus: true`, PIO is stepped in lockstep with the CPU.
- `fast-paths.ts` answers the functions most of the emulated time went to in
  JavaScript, found by name in the ELFs beside the firmware's UF2: mbedTLS's
  big-number multiply-accumulate and subtract, SHA-256 and ChaCha20 blocks,
  the boot records' CRC-32, and the Pico SDK's `sleep_ms()`, `sleep_until()`
  and `busy_wait_until()`, which move the clock on to the next alarm (taking
  interrupts as they come) instead of setting an alarm and waiting for it.
  Each does what the C does to the same memory and charges the cycles the
  emulated code was measured to take, so simulated time runs as it did. A
  fast path only takes a call whose code in flash is its ELF's, so other
  code at the same address (another build in a slot) is emulated.
  They make the suite several times faster; `fastPaths: false` turns them all
  off.
- `virtual-net.ts` is the LAN behind the AP: the router at 10.0.0.1 answers
  ARP, DHCP and DNS and serves HTTP on port 80 from a small TCP stack, and
  HTTPS on port 443, where it ends the board's TLS as Cloudflare's edge does.
  `tls-server.ts` is that TLS server: Node's own (OpenSSL), run in a worker
  thread (`tls-worker.ts`) that the emulator waits on, so the simulated clock
  doesn't see it. Its certificates come from a test CA (`../certs/test/`),
  which the firmware trusts only when built with
  `-DEHYMNBOARD_TEST_ROOT_CA=ON`.
  `backend.ts` forwards that HTTP to a real server when `backend` is set.
- `bootrom-b1.bin` is the RP2040 B1 bootrom (BSD-3-Clause, from
  raspberrypi/pico-bootrom via the rp2040js demo).

## Limits

- The panel model shows the black and white RAM, or for a partial update
  (display mode 2) the pixels where it differs from the red RAM, and only
  checks that a waveform was written to the LUT register first: it doesn't
  model the waveforms themselves, temperature or 4-level grey; its reset busy
  times aren't in the manual and are guesses.
- Timing is approximate: instruction cycles are counted, but bus and flash
  timing are not modeled, so this won't catch timing races. The fast paths
  charge their cycles all at once, at the end of the call, so an interrupt
  during one comes when it returns.
- The fast paths' functions aren't emulated, so a fault in them (or their
  stack use) wouldn't show here: they are mbedTLS's and the Pico SDK's,
  tested upstream, and the CRC, which the host tests check.
- The unique board ID reads as zeros, and nothing types at the USB serial
  console.
- rp2040js workarounds live in `board.ts`: its PIO timer, its watchdog
  re-firing forever at expiry, USB CDC answering every poll at once, and USB
  CDC enumerating only once (the firmware re-enumerates after the bootloader).
- Networks are open or WPA2-PSK only: no WPA3 and no roaming between APs.
