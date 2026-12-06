# Copy to secrets.cmake (gitignored), if you sign builds on this computer.
#
# The release key's private half, a PEM file, to sign this build's OTA images
# with (see README.md, "Signing"). Without it a build makes no OTA images.
# Test builds (-DEHYMNBOARD_TEST_ROOT_CA=ON) use certs/test's key instead.
# set(EHYMNBOARD_OTA_SIGNING_KEY "/path/to/ota-signing.key")
