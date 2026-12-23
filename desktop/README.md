# Whagons Drive Desktop (Cubby fork)

Cross-platform desktop file explorer and two-way local folder sync for **Whagons Drive** (`https://drive.whagons.com`), forked from Cubby and extended for macOS, Linux, and Windows.

## Architecture

```
whagons-drive (macOS / Linux / Windows)
  ├── GUI explorer + Local Folders sidebar (GPUI Fast + GPUI Kit)
  ├── Two-way local folder sync engine (3-way Base/Local/Remote + notify FS watcher)
  └── HTTPS + PKCE session ──▶ https://drive.whagons.com/cubby/* (Cloudflare Worker + D1 + R2)
```

- **Sign-in** reuses Whagons Drive's browser authentication (Google or Passkey on `https://drive.whagons.com/cubby/auth/login`), using a PKCE loopback handoff code to issue revocable desktop sessions stored in D1.
- **Local folder sync** mirrors any Drive root (e.g. `my-drive`) or subfolder into a real local folder on macOS Finder, Linux file managers, or Windows Explorer:
  - Watches local filesystem changes in real time (`notify`: FSEvents on macOS, inotify on Linux, ReadDirectoryChangesW on Windows) and polls the Worker's single-request `GET /cubby/api/tree` endpoint.
  - Detects local renames (by SHA-256) and calls `/api/move` so Drive item IDs, public share links, and subdomains stay intact.
  - Detects remote renames (by item ID / ETag) and moves files locally without re-downloading.
  - Never overwrites conflicting edits: preserves the local copy as `<name> (conflict YYYY-MM-DD HH-MM-SS)<ext>`.
  - Filters OS and temp junk (`.DS_Store`, `._*`, `Thumbs.db`, `desktop.ini`, `~$*`, `*.part`, `*.tmp`, `.git`).

## Build & Run

Requires Rust `1.100.1` (pinned in `rust-toolchain.toml`).

```sh
cd desktop
cargo test --workspace
cargo run -p cubby --bin whagons-drive
```

## CLI & Background Sync

```sh
# Sign in via browser (works on headless machines too)
whagons-drive --sign-in

# Link a local folder (defaults to My Drive)
whagons-drive --add-folder ~/WhagonsDrive

# Link only a specific Drive subfolder
whagons-drive --add-folder ~/Projects --root my-drive --remote-path Projects

# Run one full sync pass
whagons-drive --sync-once

# Run continuous headless sync
whagons-drive --sync

# Auto-start background sync at login (macOS LaunchAgent / Linux systemd --user / Windows Startup)
whagons-drive --install-service
whagons-drive --service-status
whagons-drive --uninstall-service
```

Use `--profile <name>` (or `WHAGONS_DRIVE_PROFILE=<name>`) to keep separate accounts or servers isolated.

## Packaging

- **macOS**: `./packaging/macos/build-app.sh` → `Whagons Drive.app` + `.dmg`
- **Windows**: `.\packaging\windows\build-zip.ps1` → `WhagonsDrive-<ver>-windows-x86_64.zip`
- **Linux**: `./packaging/linux/install.sh` → `~/.local/bin/whagons-drive` + `.desktop` entry
- **Automated builds**: `.github/workflows/desktop-release.yml` builds native macOS (arm64/x86_64), Linux (x86_64), and Windows (x86_64) artifacts.
