# Whagons Drive

[Open Whagons Drive](https://drive.whagons.com) to store and sync files, collaborate on documents, organize projects in folders, and manage [published sites](https://drive.whagons.com/#sites). The browser saves uploads privately until you share them with teammates or publish a link. The `pageup` CLI publishes unlisted links that anyone with the URL can open.

The Whagons Cloudflare Worker serves the library and public links on separate origins. It uses a private R2 bucket for bytes and D1 for accounts, the catalog and access controls. The former personal service is offline. Paste an old URL into Drive search to find the imported item and copy its Whagons link.

## Use the drive

- Sign in with your approved Google account. Choose **Save a passkey** for future sign-ins or manage passkeys from the account menu.
- **Sites** opens as a gallery. Click a thumbnail for a larger static preview. Switch to list view for compact thumbnails. Drive remembers this choice separately for Sites. Previews block scripts and external resources.
- Drop files or a folder into the drive, or choose **Upload**. HTML opens as a page by default. Choose **Store as ordinary files** to keep the original HTML as a download. Choose **Multi-page site** for a ZIP of HTML files with a root `index.html`.
- Press **/** to search across folders by title, name, UUID, alias or Pageup URL. Select **Sites**, **Shared links** or **Starred** to narrow the library. List and grid views, sorting and type filters work inside folders.
- Drag items into a folder or select several files and choose **Move**. Renaming changes the display name in the library. Moving and renaming leave published URLs intact.
- Choose **Sharing & links** to enable or disable a public link. For a shared page or site, choose **Set subdomain** and pick an available address, such as `demo.pageup.whagons.com`. Making an item private turns off both public addresses. Sharing again enables the original UUID link.
- In **My drive**, select loose files and choose **Organize** to get suggestions from Jev. The first confirmation sends cleaned file and folder labels and media types. The second lets you change or skip destinations before moving anything. Each batch handles up to 30 files. Files already in folders stay put.
- Choose **Appearance** for light mode, dark mode or the system setting. Whagons Drive remembers your choice in this browser.
- Trash disables sharing. Restoring keeps the item private. Only empty folders can be trashed. Trash is retained and counts toward storage. CLI file deletion still removes the underlying file.

## PR artifacts

For GitHub reviews, prefer native [Pull Request Artifacts](https://github.com/github/gh-pr-artifact). Existing links to Pageup screenshots and recordings stay available with their original sharing settings.

If your sidebar has **PR artifacts**, open it to browse or search archived evidence. The archive stays out of My drive, Recent, Shared links and ordinary searches. Pasting a file URL or UUID still finds it. Use **Move to…** to return an item to your regular folders. Archived files still count toward storage.

In those accounts, new CLI file uploads with names such as `before.png`, `after-list.png` or `before-walk.webm` go directly to the archive. Browser uploads remain where you put them. Replacing a file preserves its current location.

## Publish from a terminal

```console
$ pageup-whagons report.html
https://pageup.whagons.com/019c...

$ pageup-whagons ./experiment
https://pageup.whagons.com/019d.../

$ pageup-whagons file screenshot.png build.log
https://pageup.whagons.com/f/019e.../screenshot.png
https://pageup.whagons.com/f/019e.../build.log
```

The signed CLI keeps a revocable device key. Sign in at the drive origin and confirm the code to connect a device. Browser sessions and upload credentials are separate. The CLI never needs your Google token or passkey.

## Install

Install on macOS or Linux.

```sh
curl -fsSL https://pageup.whagons.com/install.sh | sh
```

Install with Windows PowerShell.

```powershell
irm https://pageup.whagons.com/install.ps1 | iex
```

Link the device to your approved account.

```sh
pageup-whagons auth login
pageup-whagons doctor
```

Use `pageup-whagons auth login --no-open` on a headless machine. Open the printed verification address elsewhere, enter the short device code, confirm the machine, and leave the remote command running until approval completes. Disabling an account in D1 blocks its sessions, passkeys and linked device keys on subsequent requests.

Every Pageup CLI binary also contains the complete `$pages` agent skill. Install it into the detected Codex or `~/.agents` skill directory.

```sh
pageup-whagons skill install
```

Use `pageup-whagons skill show` to inspect the embedded instructions, `--harness project` to install under `./.agents/skills`, or `--target DIR` for another agent harness. Existing skill files are preserved unless `--force` is supplied.

The bootstrap administrator can still pair a machine manually.

```sh
PAGEUP_CONFIG=~/.config/pageup-whagons-admin.json pageup-whagons init --endpoint https://pageup.whagons.com --name "Pageup admin"
```

The command prints a public key and an approval command. Run that approval command on a computer which already has an admin credential, then verify the new computer.

```sh
pageup-whagons doctor
pageup-whagons example.html
```

This manual flow is not needed for normal team onboarding. It never moves a private key between computers. Use `pageup-whagons keys list` and `pageup-whagons keys revoke KEY_ID` from the bootstrap admin identity to audit or revoke devices.

## Existing CLI installations

The updated `pageup` and `pageup-whagons` executables use the same service. Existing device keys stay on their original machines. If you previously used a personal profile, update the CLI to use that key on Whagons. The two profile names identify saved local credentials. Both now publish to Whagons. A separate custom endpoint stays separate.

```sh
pageup profile default whagons
pageup doctor
pageup --profile personal doctor
```

The Whagons executable uses its own application config directory. Plain `pageup` uses its saved default or original config. Use `pageup profile default auto` to clear the saved preference. An explicit `--profile` goes before the command. Keep device key files private. The CLI accepts both old and new links as identifiers for updates and deletions. It sends signed requests to Whagons.

## CLI

```text
pageup-whagons file.html                     upload a file; print its URL
pageup-whagons ./site                        upload an HTML-only directory
pageup-whagons -                             upload HTML from stdin
pageup-whagons --json file.html              return id, URL, and revision state as JSON
pageup-whagons --open file.html              upload and open in the default browser
pageup-whagons update URL file.html          update HTML without changing the URL
pageup-whagons update URL ./site             update or convert to a multi-page site
pageup-whagons update UUID -                 update by id with HTML from stdin
pageup-whagons photo.png                     share a non-HTML file; print its URL
pageup-whagons file a.pdf b.log              share several files, one URL per line
pageup-whagons file --name out.log -         share stdin under a file name
pageup-whagons update FILE_URL new.pdf       replace a file without changing its URL
pageup-whagons update --name v2.pdf URL f    replace and rename a file
pageup-whagons delete FILE_URL               delete a shared file
pageup-whagons auth login                    authorize this device with Google
pageup-whagons doctor                        test connectivity and authentication
pageup-whagons whoami                        show the active key
pageup-whagons public-key                    print this device's public key
pageup-whagons skill show                    print the embedded Pages skill
pageup-whagons skill install                 install Pages into an agent harness
pageup-whagons keys add --name NAME PUBKEY   authorize another device
pageup-whagons keys list                     list authorized devices
pageup-whagons keys revoke KEY_ID            revoke a device
```

## Files, pages and links

The browser accepts ordinary files up to 5 GiB and uploads large files in parallel 8 MiB parts. The signed CLI supports up to 100 MiB per file. For an HTML site, pass a directory to the CLI or upload a ZIP through **Multi-page site**. Include `index.html` at the root. Keep CSS and JavaScript inline and use URLs for assets. Sites support up to 100 HTML files totaling 5 MiB uncompressed.

Shared files live at `/f/<uuid>/<name>`. A stale name redirects to the canonical file name. Pageup supports media seeking and forced downloads with `?download`. HTML and SVG stored as ordinary files download as attachments. Shared files permit cross-origin reads. A site with `docs/index.html` serves it at the relative path `docs/`.

Every signed CLI request includes the method, path, timestamp, nonce and body digest. Device keys belong to the person who approved the device. The creator key and devices on the owning account can update their items. The administrator can manage shared items and device keys. Public access requires an active shared item. Uploading a new revision preserves sharing, organization and the ID.

## Development

Use Go 1.26+, Python 3.11+, a current Node.js LTS and Chromium. The Worker tests use local D1 and R2, synthetic users and an isolated identity provider. The browser test runs the Google button flow with a simulated provider and a virtual authenticator. Set `CHROMIUM_PATH` for an installed browser and `PAGEUP_SCREENSHOTS` for optional screenshots.

```sh
make build
make check
python3 -m unittest discover -s scripts -p 'test_*.py'
cd worker
npm ci
npm run check
npm test
CHROMIUM_PATH=/usr/bin/chromium npm run test:browser
```

The standalone Go server supports local legacy fixtures and offline indexing. Deploy the Worker for Drive. See [operations and migration](docs/drive-rollout.md) and [Whagons and Lite passkey findings](docs/whagons-passkeys.md).
