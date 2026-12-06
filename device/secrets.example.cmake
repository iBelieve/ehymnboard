# Copy to secrets.cmake (gitignored) and replace the key.
#
# AES key that boards from before signed images decrypt updates with: up to
# 32 characters from [0-9a-zA-Z]. Only the bridge bundle (the move to signed
# images) is sealed with it, so keep the key the boards in the field were
# built with: they can't install an image sealed with any other.
set(PFB_AES_KEY "CHANGEME")

# The release key's private half, a PEM file, to sign this build's OTA images
# with (see README.md, "Signing"). Without it a build makes no OTA images.
# Test builds (-DEHYMNBOARD_TEST_ROOT_CA=ON) use certs/test's key instead.
# set(EHYMNBOARD_OTA_SIGNING_KEY "/path/to/ota-signing.key")
