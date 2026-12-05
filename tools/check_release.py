"""Checks a firmware release's files before they're published.

Run from device/ (for pycryptodome), on the directory a release build wrote:

    uv run python ../tools/check_release.py build --public-key certs/ota-signing.pub.pem

It checks that the OTA bundle (ehymnboard_ota_bundle.bin) holds slot A's image
then slot B's, each signed with the public key's private half for its slot
(device/src/signed_image.h's trailer), both of the version in
firmware_version.txt and of one release; that the UF2s are there; and that no
file holds any of the `--forbid` strings, such as a WiFi passphrase: a
release is public. Exits 1, naming every problem, if any check fails.
"""

import argparse
import struct
import sys
from pathlib import Path

from Crypto.Hash import SHA256
from Crypto.PublicKey import ECC
from Crypto.Signature import DSS

BUNDLE = "ehymnboard_ota_bundle.bin"
UF2S = ("ehymnboard.uf2", "ehymnboard_bootloader.uf2")
VERSION = "firmware_version.txt"

# As in device/cmake/ota_image.py
BUNDLE_MAGIC = b"EHBOTA2\0"
SIGNED_MAGIC = b"EHBSIG1\0"
PAGE = 256
TRAILER = 256
SIGNATURE = 64
VERSION_BYTES = 48
FIELDS = struct.Struct("<B3xII")
SLOTS = ("a", "b")

UF2_BLOCK = 512
UF2_HEADER = struct.Struct("<IIIIIIII")
UF2_MAGIC = (0x0A324655, 0x9E5D5157)
UF2_MAGIC_END = 0x0AB16F30
UF2_MAX_PAYLOAD = 476


def images(bundle: bytes) -> list[bytes]:
    """The bundle's images, A first."""
    if len(bundle) < len(BUNDLE_MAGIC) + 8 or not bundle.startswith(BUNDLE_MAGIC):
        raise ValueError("isn't an OTA bundle")
    a, b = struct.unpack_from("<II", bundle, len(BUNDLE_MAGIC))
    start = len(BUNDLE_MAGIC) + 8
    if start + a + b != len(bundle):
        raise ValueError("its lengths don't add up to its size")
    return [bundle[start : start + a], bundle[start + a :]]


def signed_fields(image: bytes, key: ECC.EccKey) -> tuple[int, int, str]:
    """A signed image's slot, release and version, if its signature holds."""
    if len(image) < TRAILER + PAGE or len(image) % PAGE:
        raise ValueError("isn't whole pages with a trailer")
    fields = image[-TRAILER:-SIGNATURE]
    if not fields.startswith(SIGNED_MAGIC):
        raise ValueError("has no signed image's trailer")
    slot, release, length = FIELDS.unpack_from(fields, len(SIGNED_MAGIC))
    if not 0 < length <= len(image) - TRAILER < length + PAGE:
        raise ValueError(f"says it's {length} bytes, in {len(image) - TRAILER}")
    version = fields[len(SIGNED_MAGIC) + FIELDS.size :][:VERSION_BYTES]
    verifier = DSS.new(key, "fips-186-3", encoding="binary")
    try:
        verifier.verify(SHA256.new(image[:-SIGNATURE]), image[-SIGNATURE:])
    except ValueError:
        raise ValueError("isn't signed with the release key") from None
    return slot, release, version.rstrip(b"\0").decode()


def uf2_payload(uf2: bytes) -> bytes:
    """What a UF2 writes to flash, in address order (a string split across
    blocks is whole here)."""
    if not uf2 or len(uf2) % UF2_BLOCK:
        raise ValueError("isn't whole UF2 blocks")
    blocks = []
    for at in range(0, len(uf2), UF2_BLOCK):
        header = UF2_HEADER.unpack_from(uf2, at)
        (end,) = struct.unpack_from("<I", uf2, at + UF2_BLOCK - 4)
        address, size = header[3], header[4]
        if header[:2] != UF2_MAGIC or end != UF2_MAGIC_END or size > UF2_MAX_PAYLOAD:
            raise ValueError(f"block {at // UF2_BLOCK} isn't a UF2 block")
        blocks.append((address, uf2[at + 32 : at + 32 + size]))
    return b"".join(data for _, data in sorted(blocks))


def bundle_problems(directory: Path, key: ECC.EccKey) -> list[str]:
    version = (directory / VERSION).read_text().strip()
    try:
        found = [
            signed_fields(image, key)
            for image in images((directory / BUNDLE).read_bytes())
        ]
    except ValueError as error:
        return [f"{BUNDLE}: {error}"]
    slot_names = dict(enumerate(SLOTS))
    problems = [
        f"{BUNDLE}: slot {name}'s image is for slot {slot_names.get(slot, slot)}"
        for name, (slot, _, _) in zip(SLOTS, found, strict=True)
        if slot != SLOTS.index(name)
    ]
    problems += [
        f"{BUNDLE}: slot {name}'s image is version {v}, not {version}"
        for name, (_, _, v) in zip(SLOTS, found, strict=True)
        if v != version
    ]
    if found[0][1] != found[1][1]:
        problems.append(
            f"{BUNDLE}: its images are releases {found[0][1]} and {found[1][1]}"
        )
    return problems


def contents(path: Path) -> list[bytes]:
    """The file, and for a UF2 what it writes too."""
    data = path.read_bytes()
    return [data, uf2_payload(data)] if path.suffix == ".uf2" else [data]


def problems(directory: Path, key: ECC.EccKey, forbidden: list[str]) -> list[str]:
    files = [BUNDLE, *UF2S, VERSION]
    missing = [name for name in files if not (directory / name).is_file()]
    if missing:
        return [f"{name}: missing" for name in missing]
    found = bundle_problems(directory, key)
    for name in files:
        try:
            data = contents(directory / name)
        except ValueError as error:
            found.append(f"{name}: {error}")
            continue
        found += [
            f"{name}: holds forbidden string {n}"
            for n, secret in enumerate(forbidden, 1)
            if any(secret.encode() in blob for blob in data)
        ]
    return found


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("directory", type=Path)
    parser.add_argument("--public-key", required=True, type=Path)
    parser.add_argument(
        "--forbid", action="append", default=[], help="a string no file may hold"
    )
    args = parser.parse_args(argv)
    key = ECC.import_key(args.public_key.read_text())
    found = problems(args.directory, key, args.forbid)
    for problem in found:
        print(f"::error::{problem}")
    if not found:
        print(f"{args.directory}: a release, signed for both slots, none forbidden")
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main())
