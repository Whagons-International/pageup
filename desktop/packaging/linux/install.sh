#!/bin/sh
set -eu

# Install Whagons Drive Desktop to ~/.local on Linux.
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SERVER_URL="${WHAGONS_DRIVE_SERVER:-https://drive.whagons.com/cubby}"

cd "$ROOT"
cargo build --release -p cubby --bin whagons-drive

mkdir -p "$HOME/.local/bin" "$HOME/.local/share/applications" "$HOME/.local/share/icons/hicolor/scalable/apps" "$HOME/.config/whagons-drive"
install -m 755 "$ROOT/target/release/whagons-drive" "$HOME/.local/bin/whagons-drive"
install -m 644 "$ROOT/packaging/linux/cubby.svg" "$HOME/.local/share/icons/hicolor/scalable/apps/whagons-drive.svg"

cat > "$HOME/.local/share/applications/whagons-drive.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Whagons Drive
Comment=Browse Whagons Drive and sync local folders
Exec=$HOME/.local/bin/whagons-drive
Icon=whagons-drive
Categories=Utility;FileTools;Network;
Terminal=false
StartupWMClass=whagons-drive
EOF

if [ ! -f "$HOME/.config/whagons-drive/config.toml" ]; then
  cat > "$HOME/.config/whagons-drive/config.toml" <<EOF
server_url = "$SERVER_URL"
app_name = "Whagons Drive"
EOF
fi

echo "Installed whagons-drive to $HOME/.local/bin/whagons-drive"
echo "Run 'whagons-drive' to open the app, or 'whagons-drive --add-folder ~/WhagonsDrive && whagons-drive --install-service' for background sync."
