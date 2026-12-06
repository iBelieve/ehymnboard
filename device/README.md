# eHymnBoard Device Firmware

### Pico SDK

See documentation at https://datasheets.raspberrypi.com/pico/raspberry-pi-pico-c-sdk.pdf

Make sure you install the Raspberry Pi Pico SDK.

### WiFi Configuration

Copy `secrets.example.h` to `secrets.h` and replace the example config with one or more WiFi SSID and passphrase entries. A board joins these only while it has no networks of its own (see [Board config](#board-config)). A build configured with `-DEHYMNBOARD_BUILD_NETWORKS=OFF` leaves them out, and joins only the networks in each board's config.

### Board config

Each board keeps its own settings in flash (`src/device_config.h`, in the sector at `0x1FE000`), so one firmware image can serve every board: up to four WiFi networks, the server's host name (the build's `EHYMNBOARD_SERVER_HOST` if none) and the board's secret. Updates and `SavedState` writes leave the sector alone, and writing it never touches the panels. A board with networks in its config joins only those; one with none joins the build's.

At boot, a board with no networks in its config takes the build's (`secrets.h`), so firmware built without them later keeps them: all of them, or none if there are more than four or it won't keep one (it logs that, and joins the build's as before). A board with no secret makes one from the RP2040's random numbers (`config_seed()`). It sends its secret on its socket's upgrade, as `Authorization: Bearer <64 hex digits>`, only over TLS, and never logs it. The server takes a secret a board made only while an admin lets the board enroll (see [web/README.md](../web/README.md#boards-and-their-secrets)); "Set up a board" writes one the server made instead. A board whose config is lost (every record torn) starts again from the build's networks and a new secret, which the server refuses until an admin lets it enroll again. A board whose config is a later firmware's (one it rolled back from) leaves it as it is.

They're set over USB serial (`src/config_console.h`): usually from the admin's "Set up a board" page, which also gives the board its secret (see [web/README.md](../web/README.md#boards-and-their-secrets)), or one command per line from a serial terminal (turn on its local echo: the board doesn't echo):

```text
wifi add "St. Paul's WiFi" "the passphrase"   adds a network, or changes its passphrase
wifi remove "St. Paul's WiFi"                 removes one (never the last)
server hymnboard.example.org                  the server, from the next boot
server default                                the build's server, from the next boot
secret <64 hex digits>                        the board's secret
show                                          the board and its config, as JSON
reboot
```

Each command gets one line back, `#ok` or `#err` and why, in among the board's log. `show` never gives back a passphrase or the secret, and the log never prints one. The board takes commands while it's joining WiFi too, and a network added then is tried at its next scan, so a board that can't get online can be set up without a reboot. It won't `reboot` new firmware that's still on trial, since that would use up one of its trial boots.

The sector holds four 1 KB records, written in turn into erased slots, each numbered and with its own CRC, and the newest whole one wins: a power cut while one is written leaves the one before. The sector is erased only when no erased slot is left after the newest record, so about every fourth save; a cut during that erase can leave no whole record, and the board then falls back to the build's settings. An edit that changes nothing isn't written. Later firmware may add fields to the record, but must keep these where they are, so a board rolled back to this firmware keeps its settings.

### Signing

A board installs only OTA images signed with the release key, an ECDSA P-256 key pair. Its public half is `certs/ota-signing.pub.pem`, in the repository and built into the firmware. The private half signs releases and stays with whoever releases (Michael). Don't replace the public key with one of your own: a board flashed with it would refuse every release. The pair was made once, with OpenSSL:

```sh
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out ota-signing.key
openssl pkey -in ota-signing.key -pubout -out certs/ota-signing.pub.pem
```

Copy `secrets.example.cmake` to `secrets.cmake` and set `EHYMNBOARD_OTA_SIGNING_KEY` to the private key's path; without it a build makes the UF2s but no OTA images. Keep the private key out of the repository, and don't lose it: boards take updates signed with no other key, so a new pair means a USB visit to every board.

Each image ends in a 256-byte trailer (`src/signed_image.h`) naming the slot it was linked for, its version and its release number (the commit's timestamp), signed over the whole image. A board refuses an image that isn't signed with the release key, is for the other slot, isn't the version the server offered, or is an older release than the firmware it's running, so the server can't roll it back. It doesn't download a version it refused again for six hours, unless the server offers another, so a refused release costs a few downloads a day rather than one every few minutes. An image it doesn't install (refused, unchecked, or cut off) has the start of its slot erased, as the bootloader checks only a CRC and would start it if the firmware in the other slot went bad. (A check that couldn't finish, as when mbedTLS runs out of memory, isn't a refusal: it's tried again in five minutes.)

Boards from before signing (a0e76ad) install only images AES-encrypted with the key they were built with, `PFB_AES_KEY` in `secrets.cmake`. So the build also seals its signed images with that key into a bridge bundle, `ehymnboard_ota_bridge_bundle.bin`, which moves those boards to firmware that checks signatures. Keep `PFB_AES_KEY` as the boards in the field were built with.

Signed images aren't encrypted, and anyone can download what the server serves. So while a build compiles `src/secrets.h`'s WiFi passphrases in (`EHYMNBOARD_BUILD_NETWORKS`, on by default), a real build makes only the sealed bridge bundle, not the plain `ehymnboard_ota_bundle.bin` (nor keeps the signed images it seals); a build with it off makes both. Release a build without the networks only to boards whose config holds theirs: one with none couldn't get online, so it would never commit the update and would go back to its old firmware after its trial boots.

The server serves one bundle to every board, and the two kinds don't mix: firmware that checks signatures refuses the bridge's sealed images, and firmware from before signing fails the plain ones' SHA-256 check and downloads them again every five minutes. So keep the bridge bundle on the server until the Hymn Boards page shows every board on it, then release the plain bundle.

The release number orders builds by their commit's time, so a board flashed over USB with a build of a later commit than the server's release refuses that release (and says so in its log) until a later one comes out.

### Releases

Publishing a GitHub release runs `.github/workflows/release.yml`, which builds the firmware from the release's commit and attaches it to the release: `ehymnboard_ota_bundle.bin` (both slots' signed images, to upload to the server), `ehymnboard.uf2` and `ehymnboard_bootloader.uf2` (to flash a new board over USB), `firmware_version.txt` and `SHA256SUMS`. It releases only a commit on master that CI passed (`All green`; it waits for CI if it's still running), and only while the boards' roots verify the live server (`check-tls-roots.yml`). Keep the repository's immutable releases setting off: the files are attached after the release is published.

A release is public, so it holds no secret. It's a release build (`-DEHYMNBOARD_RELEASE=ON`), which CMake refuses with the build's WiFi networks (`EHYMNBOARD_BUILD_NETWORKS`) or the test CA in it; it uses no AES key and makes no bridge bundle. The build job has no key: it builds the two slots' binaries unsigned, and a job of its own signs them (`cmake/ota_image.py release`, which refuses a directory without the marker a release build leaves, `ehymnboard_release_build.txt`), with only Python and pycryptodome running while the key is on disk. `tools/check_release.py` then checks the files before they're attached: both images signed with the release key for their slot, of the same version and release, and every file free of the strings it's told to look for (the test CA's name, for one). CI's `release-build` job does all this on every change, signed with a key made for the run, and checks that `src/secrets.h`'s passphrases aren't in the release although the file is there. Release a build without networks only to boards whose config holds theirs (see [Signing](#signing)).

The release key's private half is the `OTA_SIGNING_KEY` secret of the repository's `release` environment, whose required reviewer approves each run before it can sign. To set it up, once:

1. Make the key pair (see [Signing](#signing)) and commit `certs/ota-signing.pub.pem`.
2. In the repository's Settings, Environments, make an environment named `release`, with yourself as a required reviewer.
3. Add the secret `OTA_SIGNING_KEY` to it: the private key's PEM file, whole.

To send a release to the boards, an admin opens the admin's Hymn Boards page, which lists the newest ten releases under Releases, and clicks Install… then Install on every board on one. The server downloads its bundle and version from GitHub and checks both images' signatures with the release key's public half (the Worker's `OTA_PUBLIC_KEY`, see [web/README.md](../web/README.md#firmware-releases)) before it offers it, as an upload would be offered; it refuses a release that isn't signed for both slots, whose images aren't of its version or of one release, or whose trailers a board would refuse. It also refuses a release older than the one offered now, as the boards would (none goes back to an older release). The page shows which release the boards are offered ("Offered to the boards"); the Firmware column shows which run it. The boards install it as below, keeping their panels.

Boards from before signing can't install a release: keep the bridge bundle offered until every board runs it (see [Releasing an update](#releasing-an-update)). While the boards are offered firmware that isn't signed, as the bridge's isn't, the page warns of this before it installs a release. The server can't read the release number of the bridge's sealed images, nor of whatever the boards ran before an unsigned upload, so then it can't refuse an older release: a board on the bridge refuses any release from a commit older than the bridge's own, so build the bridge from the commit of the first release you'll install, or an older one.

A build of your own, signed on your computer, still uploads as before (see [Releasing an update](#releasing-an-update)).

### Compiling

Clone with submodules (or run `git submodule update --init`), then install the Python dependencies (the build uses `pycryptodome` to sign the OTA images):

```sh
uv sync
```

Then create the build directory:

```sh
cmake -G Ninja -B build
```

Then cd into the build directory and run:

```sh
ninja
```

To flash the Pico over USB, hold BOOTSEL while plugging it in, then load the
bootloader and the firmware (the bootloader's UF2 also clears the boot
record, so the bootloader starts the firmware just loaded into slot A):

```sh
picotool load ehymnboard_bootloader.uf2
picotool load -x ehymnboard.uf2
```

### OTA Updates

Boards update themselves over the air through an A/B bootloader of this
project's own (`src/bootloader_main.cpp`; the RP2040 has no built-in A/B boot
support and can't remap flash). The firmware runs in place from either of two
slots, so it's built twice, linked once for each. Flash is laid out as:

| Region                                  | Offset     | Size    |
| --------------------------------------- | ---------- | ------- |
| boot2 and the stub that starts the rest | `0x0`      | 4 KB    |
| A/B bootloader (≤ 12 KB), marker at end | `0x1000`   | 28 KB   |
| Boot record, two copies                 | `0x8000`   | 8 KB    |
| Slot A                                  | `0xA000`   | 1000 KB |
| Slot B                                  | `0x104000` | 1000 KB |
| Board config                            | `0x1FE000` | 4 KB    |
| `SavedState`                            | `0x1FF000` | 4 KB    |

Whenever the server pushes a new version, and hourly besides, a board asks the server (`/firmware/latest`) whether it should run a different firmware version. If so, it downloads the image for the slot it isn't running from (`/firmware/image?slot=b`, say) straight into that slot, checks its signature and that it was built for that slot (see [Signing](#signing)), writes a new boot record putting it on trial, and reboots. The bootloader starts it with the watchdog armed. Once the new firmware's socket is live and it can make an ordinary request, it commits itself. Until then each boot uses up one of its 3 trial boots; after the last, the bootloader starts the old firmware again, which is still in the other slot. Nothing is ever copied between slots, so a rollback is instant. A version that reached the server and still failed is never tried again; one that never reached the server is tried once more, as its trial boots may all have fallen in an outage.

The boot record (`src/boot_control.h`) says which slot runs, whether it's on trial, and each slot's image size and CRC-32. It's written to whichever of its two sectors doesn't hold the newest copy, with a sequence number and a CRC, so a power cut while writing it leaves the previous one in force. The record also holds the firmware's notes on its updates (`src/update_notes.h`): the version being tried, whether it reached the server, the version rejected and the version granted its retry. The bootloader carries them over untouched, and each step of an update (install, reaching the server, commit, handling a rollback) is one record write, so a power cut never leaves the notes and the record disagreeing. `SavedState` isn't written by an update at all. What each failure does:

| What fails                                              | What happens                                                                                                             |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Power cut or failed download while writing the slot     | The other slot is untouched and still active; the board downloads the update again                                       |
| Power cut while any boot record is written              | The previous record stands: the update is installed again, or the trial goes on                                          |
| Power cut or reboot during a trial boot                 | It counts as one of the 3 trial boots, so a good update survives one or two                                              |
| New firmware crashes, hangs or never gets its socket up | Watchdog or the 3 minute reboot, 3 times, then the old firmware, which tries it once more if it never reached the server |
| New firmware's socket works but its requests don't      | It gives up its trial at once: the old firmware on the next boot                                                         |
| A slot's image doesn't match its CRC                    | The bootloader starts the other slot                                                                                     |
| An image for the wrong slot, wrong key or corrupted     | Refused before installing                                                                                                |
| The old firmware can't get online after a rollback      | The network was probably down for the new one too: after 3 minutes it forgets the rollback and the update is tried again |

The bootloader itself is never rewritten by an update, so nothing an update does can stop the board booting. It's kept to the first 12 KB (three sectors) of its 28 KB, so that a second copy as large can fit in the next three sectors, clear of it and of the marker's sector, if it's ever updated over the air.

#### Moving off pico_fota_bootloader

Boards from before the A/B bootloader run [pico_fota_bootloader](https://github.com/JZimnol/pico_fota_bootloader), which kept its application in slot A and its download slot where slot B is. They move over the air, with no USB: they download slot A's image as before (no `slot` in the request) and pico_fota_bootloader swaps it in. Once that firmware is healthy, instead of committing to pico_fota_bootloader it replaces it (`src/bootloader_install.h`): it rewrites flash's first sector with the stub, erases the boot record sectors, writes the bootloader and then its marker. A power cut after the first sector is rewritten restarts the firmware in slot A, which finishes the job; a power cut while that one sector is rewritten (about 50 ms, once per board) leaves the board needing USB. If the new firmware fails before it's healthy, pico_fota_bootloader rolls it back as before. pico_fota_bootloader's own slot swap took about 30 seconds during which a power cut could leave the board unbootable; that's gone after the move.

The firmware version is the short commit hash (plus `-dirty` and a timestamp for uncommitted changes), so commit before building a release.

#### One-time setup (per board, over USB)

A new board needs the bootloader before it can take OTA updates. Hold BOOTSEL while plugging it in, then erase the flash (so nothing left over looks like firmware) and load the bootloader and the firmware:

```sh
picotool erase
picotool load build/ehymnboard_bootloader.uf2
picotool load -x build/ehymnboard.uf2
```

The first boot starts with fresh saved state, so the screens redraw once.

### When the panels change

Only when someone changes the lines in the admin: the board draws a screen
only when the server's `state` names an image it isn't showing. Nothing else
redraws a panel, partially or fully: not a reconnect, a reboot or an OTA
update (the board keeps what it shows in flash), and not a change of the
`partial` option. The two exceptions are the nightly `redraw` between 3 and
5 AM (below) and the first boot on fresh flash. During a service the boards
must sit still, so keep it that way.

### Talking to the server

The board keeps a WebSocket open to the server (`wss://hymnboard.sonrise.io/ws`,
over TLS on port 443 like everything else it fetches; see "TLS" below) and the
server pushes it what to show; it doesn't poll. Images still come from `GET /images/N`, only
when one changes, and with `packed=1`, which has the server send them packed
as runs of pixels (see below) rather than as 81,600 raw bytes. The client is our own, on lwIP's raw TCP API
(`src/ws_client.cpp`), over host-tested framing and handshake code
(`ws_frame`, `ws_handshake`) that passes the Autobahn test suite (see
[emulator/autobahn/README.md](emulator/autobahn/README.md)).

The messages are short text (`src/board_messages.h`):

| From   | Message                                               | Meaning                                                                                                                                                                       |
| ------ | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| server | `state 1 <etag1> <etag2> <etag3> <version> [partial]` | What each screen should show and the firmware to run (`-` for none), and whether to update the panels with a partial refresh (see below). Sent on connect and on every change |
| board  | `ping`                                                | Every 30 s. The server answers `pong` without waking the Durable Object                                                                                                       |
| board  | `shown <etag1> <etag2> <etag3>`                       | What the panels show now (`-` for a screen never drawn)                                                                                                                       |
| server | `redraw`                                              | Nightly: download every screen again (`GET /images/N` with `&redraw=1`) and redraw it with a full refresh                                                                     |

The nightly redraw is for the panels: Waveshare's manual says to refresh them
at least once every 24 hours, or old images can stick, and a full refresh
clears any ghosting. The server sends it between 3 AM and 5 AM where the board is (in
Chicago if Cloudflare can't place it; see `web/README.md`), so nobody sees the panels flash.

### Partial refresh

With the state's `partial` option (a Flagship flag on the server, per board;
see `web/README.md`), the board updates a panel with the panel's partial
waveform, which changes only the pixels that differ and doesn't flash,
instead of a full refresh. The waveform (`PARTIAL_LUT` in `src/waveshare.cpp`)
and the register writes are Waveshare's own, from their 13.3" (K) driver.
The controller compares the new image (BW RAM) with the old one (RED RAM),
but the board cuts the panel's power after every update, which loses both,
so the board keeps what each panel shows, packed as runs of pixels
(`src/shown_images.cpp`). That's the form the server sends images in
(`packed=1`, `web/src/shared/pixel-runs.ts`), so the board checks that each
download unpacks to exactly a screen before any panel sees it, unpacks it
straight into the panel's RAM, and keeps a copy as it came: it never holds an
81,600-byte image. A screen of hymn numbers packs to a few KB and the busiest
text found to under 28 KB; the admin refuses lines whose screen would pack
to more than 32 KB (only contrived ones, like stacks of accents), the most
the board takes for a download. It keeps up to 32 KB of images in all, each
in a buffer allocated once at boot (a block that big allocated later could
find the heap too fragmented, and running out of memory panics). Together
they take 64 KB, where the 81,600-byte image buffer and up to 20 KB of packed
images they replaced took up to 100 KB. An image that doesn't fit is let go
and that panel's next update is a full one. So is the first update after a boot
or after the server turns the option on, every fifth update (to clear any
ghosting), and the nightly `redraw`, which also starts that count again. Each
panel keeps its own count, but full and partial updates aren't mixed in one
round of updates: if one of the panels a change of the lines updates needs a
full update, they all get one and flash together. Panels the change doesn't
update stay as they are. A change that arrives while the board is drawing
another waits for it to finish, so its own panels go together too. Older
firmware ignores the option.

### Updating the panels together

When the lines change on more than one screen, the panels change together,
once every new image is downloaded, rather than one after another between
the downloads. Each panel's controller holds its own image meanwhile: after each download the board powers that
panel on and writes the image to its RAM (and the old one, for a partial
update) without starting the update. Once the downloads are done it starts
every loaded panel's update, one straight after another, waits for all their
BUSY pins to go low, and switches each off as it finishes. A partial update
loads Waveshare's waveform only then, after the images rather than before
them as in Waveshare's driver, because that step turns on the controller's
analog circuits, which shouldn't stay on while the board downloads the other
images. Every panel's waveform is loaded before any update starts: loading
one keeps its panel busy for a moment, which would otherwise keep the board
from seeing at once an update that ended too soon to have drawn. A screen
whose download fails doesn't hold up the others: they're drawn, and it's
retried 15 seconds later.

The panels share only the SPI clock and data lines (each has its own chip
select, data/command, reset, BUSY and power pin), so loading one while
another updates is fine, and all three run off the Pico W's 3V3 pin, which
Raspberry Pi says to keep under 300 mA. Waveshare rates a refresh at 66 mW,
about 20 mA a panel.

The board checks that a panel really drew: the controller raises BUSY a
moment after the update's command, and a panel that isn't connected never
does, so the board waits up to 100 ms for BUSY to go high before waiting for it to
go low. After BUSY goes low it waits 20 ms more before the next command or cutting
the panel's power, as Waveshare's drivers do. A panel that didn't draw (BUSY never went high, or went low far too
soon) is downloaded and drawn again at once with a full update, in the next
round (all full updates, which holds only that panel unless the lines changed
again meanwhile). If that fails too, what the panel shows is unknown (it may
show neither image): the board reports that screen as never drawn (`-` in
`shown`), so its next update is a full one, and doesn't try again until the
server wants another image for that screen (its lines change) or asks for the
nightly redraw. It saves the screen as given up on that image (`!` and the
start of its ETag, where the ETag goes), so a reconnect, a firmware upload or
a reboot doesn't try it again either, and the other screens' changes don't
include it, so they still update partially. Trying again on a timer could make
a panel whose BUSY can't be read flash, cut short, over and over during a
service. A panel whose BUSY stays high (a stuck controller: more than 1 s
after a reset or the partial waveform's power-on, or 30 s into an update)
counts as one that didn't draw too, and is switched off; the others draw as
usual. The board used to reboot for it, which left it rebooting every round.

The upgrade request carries the same query string as every other request
(`device_id`, `saved_state_writes`, `watchdog_caused_reboot`,
`firmware_version`) plus `proto=1`. The server only takes known board IDs
(403 otherwise) and keeps one socket per board, closing an older one with code 4000.
It closes a socket that stopped pinging with 4001, and one from before a server
deploy with 4002.

When the socket fails (no `pong` within 10 s, no `state` within 30 s of
connecting, or the server closes it), the board retries after 1 s, doubling to
at most 60 s, each with ±50% jitter. After 3 minutes without a live socket it
reboots, which also rolls back a new firmware that never got one (see below).
It still checks `GET /firmware/latest` at boot and hourly (5 minutes after a
check that failed), so a server whose socket is broken can ship a fix.

A failed image download is retried 15 s later; downloads that keep failing for
3 minutes reboot the board, even with the socket up. Between screens the board
keeps servicing its socket, so a slow update doesn't stop its pings.

lwIP and its callbacks run in a low-priority interrupt, and both they and the
main loop allocate, so `malloc_lock.cpp` turns interrupts off while newlib's
malloc or free runs.

#### Releasing an update

Install a GitHub release from the Hymn Boards page (see [Releases](#releases)). Or take the OTA bundle from a GitHub release, or build with the signing key (see [Signing](#signing)), then upload the OTA
bundle (both slots' signed images, `ehymnboard_ota_bundle.bin`, or the bridge
bundle, `ehymnboard_ota_bridge_bundle.bin`, while boards from before signing
are in the field) and its version, with an admin's API key (from
your Profile page in the admin, as an admin):

```sh
curl -H "X-Api-Key: $HYMNBOARD_API_KEY" \
  -F image=@build/ehymnboard_ota_bundle.bin \
  -F version="$(cat build/firmware_version.txt)" \
  https://hymnboard.sonrise.io/firmware
```

Every board running a different version installs it, unless its own build is of a later commit (see [Signing](#signing)): the server pushes the new version to each connected board at once. The server sends each board the image for its other slot, and slot A's to a board on pico_fota_bootloader. A single image (`ehymnboard_fota_image_encrypted.bin`, slot A's) still uploads, for a build from before the A/B bootloader; only boards on pico_fota_bootloader get it, as boards on the A/B bootloader mustn't run such firmware. A new firmware commits itself on the first `state` message it gets over its socket. Before committing it also checks that it can make an ordinary request (`/firmware/latest`): if that fails five times, half a minute apart, it gives up its trial and reboots to be rolled back. The Hymn Boards page shows each board's firmware version and any rollback.

Notes:

- The image is signed (see [Signing](#signing)), so a corrupted, tampered or downgraded image fails the board's check. It isn't encrypted, and anyone can download it (`/firmware/image` takes no login).
- Don't change the flash layout (`boot_control.h` and the `EHB_*` variables in `CMakeLists.txt`) or the stub without a plan for moving every board over the air, as for pico_fota_bootloader.
- The emulator runs the whole flow on an emulated board, bootloader included (see [emulator/README.md](emulator/README.md)): `ota.test.ts` (install, commit, trial boots, rollback, the one retry, retry after an outage), `ota-rejects.test.ts` (unsigned, badly signed, wrong-slot, wrong-version, older, cut off or stalled images), `power-cuts.test.ts` (a power cut during each boot record write, and while a rollback is noted) and `migration.test.ts` (moving off pico_fota_bootloader, with a power cut during each of its flash writes). The host tests check the bootloader's decisions (`test/test_boot_control.cpp`) and the firmware's update notes (`test/test_update_notes.cpp`) through random updates with power cuts anywhere.

### TLS

Everything the board fetches, and its WebSocket, goes over TLS 1.2 to
`hymnboard.sonrise.io:443` (`EHYMNBOARD_SERVER_HOST` in `CMakeLists.txt`, or
the [board config](#board-config)'s server),
through lwIP's `altcp_tls` on mbedTLS (`src/tls.cpp`, configured in
`src/mbedtls_config.h`). The board checks the server's certificate chain and
its name; it doesn't check dates, since it has no clock it could trust before
the handshake. It offers only ECDHE key exchange with AES-128-GCM or
ChaCha20-Poly1305, on P-256 or P-384, with ECDSA or RSA certificates, which
Cloudflare's edge and Let's Encrypt both serve. Later requests resume the
first handshake's session, so a download skips the certificate check.

It trusts only the root CAs in `certs/roots.pem`: every CA Cloudflare issues
edge certificates from, Let's Encrypt among them, which also lets the server
move off Cloudflare to its own Let's Encrypt certificate without an OTA update
first, as long as Let's Encrypt's chains end at ISRG Root X1 or X2. The roots
stay in flash and are parsed only for the handshake that needs one. A server
whose certificate came from any other CA cuts the boards off until they're
flashed over USB, so `.github/workflows/check-tls-roots.yml` checks every day
that the live chains still verify against that file with the board's TLS
settings; it checks only the live server, so check a new one the same way
before moving to it. To add a root, append it with a `# Name:` line and
release firmware before the server switches.

A full handshake beside the open socket peaks at about 45 KB of the 105 KB
of heap left beside the 64 KB of image buffers (the board logs `TLS: heap …` after each round of downloads). lwIP's
TCP window holds a whole 16 KB TLS record, which mbedTLS needs before it can
decrypt any of it.

The [emulator](emulator/README.md) ends TLS at its virtual router with
certificates from a test CA (`certs/test/`, made by `make-test-certs.sh`).
Firmware trusts that CA only when built with `-DEHYMNBOARD_TEST_ROOT_CA=ON`,
which CI uses. A test build signs its OTA images with the test key in
`certs/test/` and seals its bridge images with the example `PFB_AES_KEY` (it
refuses any other), so real boards refuse them; but don't flash one over USB
either (CI's `ehymnboard.uf2` artifacts are test builds): a certificate for
the server's name under the test CA, and its private key, are in the
repository. A test build says so on its serial output at boot.

```sh
cmake -G Ninja -B build -DEHYMNBOARD_TEST_ROOT_CA=ON   # for the emulator only
```

### Tests

The hardware-independent parts of the firmware (HTTP header parsing, request
paths, saved state, WebSocket framing and handshake, the board messages, the
connection's retry and ping policy, the bootloader's boot record, and the board
config and its console commands) are unit and property tested on your
computer, no Pico needed. Builds with the host compiler under AddressSanitizer and
UndefinedBehaviorSanitizer:

```sh
cmake -S test -B build-test -G Ninja
ninja -C build-test
ctest --test-dir build-test
```

### Monitoring Output

You can monitor the serial output from the Pico using the included monitor script. It depends on `pyserial`, installable via pip. It will automatically detect the right serial device on macOS. Modify as needed for other platforms.

```sh
./monitor.py
```
