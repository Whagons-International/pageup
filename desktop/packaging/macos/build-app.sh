#!/bin/sh
set -eu

# Build a macOS Whagons Drive.app bundle (and optional .dmg) from desktop/.
# Run on macOS (Apple Silicon or Intel) with Rust 1.100.1 installed.

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="${1:-$ROOT/dist/macos}"
VERSION="${VERSION:-0.2.0}"
SERVER_URL="${WHAGONS_DRIVE_SERVER:-https://drive.whagons.com/cubby}"

cd "$ROOT"
cargo build --release -p cubby --bin whagons-drive

APP="$OUT/Whagons Drive.app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

cp "$ROOT/target/release/whagons-drive" "$APP/Contents/MacOS/whagons-drive"
chmod +x "$APP/Contents/MacOS/whagons-drive"

cat > "$APP/Contents/Resources/config.toml" <<EOF
server_url = "$SERVER_URL"
app_name = "Whagons Drive"
EOF

cat > "$APP/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>Whagons Drive</string>
  <key>CFBundleExecutable</key>
  <string>whagons-drive</string>
  <key>CFBundleIdentifier</key>
  <string>com.whagons.drive</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Whagons Drive</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>$VERSION</string>
  <key>CFBundleVersion</key>
  <string>$VERSION</string>
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
EOF

echo "Built $APP"
if command -v hdiutil >/dev/null 2>&1; then
  ARCH_TAG="$(uname -m)"
  if [ "$ARCH_TAG" = "x86_64" ]; then ARCH_TAG="x64"; fi
  DMG="$OUT/whagons-drive-macos-$ARCH_TAG.dmg"
  rm -f "$DMG"
  hdiutil create -volname "Whagons Drive" -srcfolder "$APP" -ov -format UDZO "$DMG"
  echo "Built $DMG"
fi
