#!/bin/sh
set -eu

# Upload built Whagons Drive Desktop installers to the Whagons Pageup R2 bucket
# so drive.whagons.com shows live one-click download buttons for macOS, Windows, and Linux.
#
# Usage: scripts/publish-desktop-downloads.sh <dir-containing-installers>
# Expected filenames:
#   whagons-drive-macos-arm64.dmg
#   whagons-drive-macos-x64.dmg
#   whagons-drive-windows-x64.zip
#   whagons-drive-linux-x64.tar.gz

SRC="${1:?usage: scripts/publish-desktop-downloads.sh <artifacts-dir>}"
BUCKET="${PAGEUP_R2_BUCKET:-whagons-pageup}"

uploaded=0
for name in \
  whagons-drive-macos-arm64.dmg \
  whagons-drive-macos-x64.dmg \
  whagons-drive-windows-x64.zip \
  whagons-drive-linux-x64.tar.gz
do
  file="$(find "$SRC" -type f -name "$name" | head -n 1 || true)"
  if [ -n "$file" ]; then
    echo "Uploading $file -> r2://$BUCKET/desktop/$name"
    (cd worker && npx wrangler r2 object put "$BUCKET/desktop/$name" --file "$file" --remote --content-type "application/octet-stream")
    uploaded=$((uploaded + 1))
  fi
done

if [ "$uploaded" -eq 0 ]; then
  echo "No matching desktop installer archives found under $SRC" >&2
  exit 1
fi
echo "Uploaded $uploaded desktop installer(s) to $BUCKET/desktop/."
