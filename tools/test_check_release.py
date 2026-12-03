"""Tests for the release check (run from device/: ``uv run pytest ../tools``)."""

import sys
from pathlib import Path

import check_release
import pytest
from Crypto.PublicKey import ECC

sys.path.insert(0, str(Path(__file__).parent.parent / "device" / "cmake"))
import ota_image

KEY = ECC.generate(curve="P-256")
VERSION = "abc1234-20261203120000"
FIRMWARE = b"\x01" * 1000 + b"firmware" + b"\x02" * 1000


def image(
    slot: int, release: int = 7, version: str = VERSION, key: ECC.EccKey = KEY
) -> bytes:
    return ota_image.sign(FIRMWARE, key, slot, release, version)


def release(directory: Path, a: bytes | None = None, b: bytes | None = None) -> Path:
    bundle = ota_image.bundle(a or image(0), b or image(1))
    (directory / check_release.BUNDLE).write_bytes(bundle)
    for name in check_release.UF2S:
        (directory / name).write_bytes(ota_image.uf2(ota_image.pages(0, FIRMWARE)))
    (directory / check_release.VERSION).write_text(VERSION + "\n")
    return directory


def test_a_release_passes(tmp_path: Path) -> None:
    assert (
        check_release.problems(release(tmp_path), KEY.public_key(), ["not in it"]) == []
    )


@pytest.mark.parametrize(
    ("a", "b", "problem"),
    [
        (image(1), None, "slot a's image is for slot b"),
        (None, image(0), "slot b's image is for slot a"),
        (None, image(1, version="other"), "slot b's image is version other"),
        (None, image(1, release=8), "its images are releases 7 and 8"),
        (
            None,
            image(1, key=ECC.generate(curve="P-256")),
            "isn't signed with the release key",
        ),
        (image(0)[:-1] + b"\0", None, "isn't signed with the release key"),
    ],
)
def test_a_wrong_image_fails(
    tmp_path: Path, a: bytes | None, b: bytes | None, problem: str
) -> None:
    found = check_release.problems(release(tmp_path, a, b), KEY.public_key(), [])
    assert any(problem in p for p in found), found


def test_a_file_with_a_forbidden_string_fails(tmp_path: Path) -> None:
    found = check_release.problems(
        release(tmp_path), KEY.public_key(), ["nope", "firmware"]
    )
    assert "ehymnboard_ota_bundle.bin: holds forbidden string 2" in found
    # Split across two UF2 blocks, and still found
    assert "ehymnboard.uf2: holds forbidden string 2" in found
    assert not any("string 1" in p for p in found)


def test_missing_files_fail(tmp_path: Path) -> None:
    release(tmp_path)
    (tmp_path / "ehymnboard_bootloader.uf2").unlink()
    assert check_release.problems(tmp_path, KEY.public_key(), []) == [
        "ehymnboard_bootloader.uf2: missing"
    ]


@pytest.mark.parametrize(
    ("bundle", "problem"),
    [
        (b"EHBOTA1\0" + bytes(8), "isn't an OTA bundle"),
        (ota_image.bundle(image(0), image(1))[:-1], "lengths don't add up"),
        (ota_image.bundle(b"\xff" * 512, image(1)), "has no signed image's trailer"),
        (
            ota_image.bundle(image(0)[:-100], image(1)),
            "isn't whole pages with a trailer",
        ),
    ],
)
def test_a_broken_bundle_fails(tmp_path: Path, bundle: bytes, problem: str) -> None:
    release(tmp_path)
    (tmp_path / check_release.BUNDLE).write_bytes(bundle)
    found = check_release.problems(tmp_path, KEY.public_key(), [])
    assert len(found) == 1
    assert problem in found[0]


def test_main_reports_and_fails(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    release(tmp_path)
    public = tmp_path / "public.pem"
    public.write_text(KEY.public_key().export_key(format="PEM"))
    assert check_release.main([str(tmp_path), "--public-key", str(public)]) == 0
    assert "signed for both slots" in capsys.readouterr().out
    args = [str(tmp_path), "--public-key", str(public), "--forbid", "firmware"]
    assert check_release.main(args) == 1
    assert (
        "::error::ehymnboard.uf2: holds forbidden string 1" in capsys.readouterr().out
    )
