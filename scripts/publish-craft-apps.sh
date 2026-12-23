#!/bin/sh
set -eu

# Upload self-hosted ArtCraft WASM bundles (wordcraft, gridcraft, deckcraft, pdfcraft)
# to the Whagons Pageup R2 bucket so drive.whagons.com serves them at /_craft/<app>/.
#
# Usage: scripts/publish-craft-apps.sh <craft-dir>
# Example: scripts/publish-craft-apps.sh /mnt/data/work/craft-patched

SRC="${1:?usage: scripts/publish-craft-apps.sh <craft-dir>}"
BUCKET="${PAGEUP_R2_BUCKET:-whagons-pageup}"

count=0
for app in wordcraft gridcraft deckcraft pdfcraft; do
  dir="$SRC/$app"
  if [ ! -f "$dir/index.html" ]; then
    continue
  fi
  echo "Publishing ArtCraft app: $app"
  find "$dir" -type f | sort | while IFS= read -r file; do
    rel="${file#"$dir"/}"
    key="craft/$app/$rel"
    (cd worker && npx wrangler r2 object put "$BUCKET/$key" --file "$file" --remote)
  done
  count=$((count + 1))
done

if [ "$count" -eq 0 ]; then
  echo "No ArtCraft apps (with index.html) found under $SRC" >&2
  exit 1
fi
echo "Published $count ArtCraft app(s) to r2://$BUCKET/craft/."
