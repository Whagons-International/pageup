# Whagons Drive operations

## Production

One Cloudflare Worker (currently deployed under the legacy Worker name `pageup` for zero-downtime custom domain continuity) runs Whagons Drive. Its checked-in configuration lives in [wrangler.jsonc](../worker/wrangler.jsonc). The dashboard origin is `https://drive.whagons.com`. The public origin is `https://pageup.whagons.com`. The public home page opens the dashboard. Unlisted HTML runs on the public origin or on a provisioned site hostname. Private previews restrict scripts and remote requests. The dashboard cookie is host-only.

| Binding | Resource | Contents |
| --- | --- | --- |
| `BUCKET` | Private R2 `whagons-pageup` | Immutable objects under `objects/`, installers and binaries under `cli/` |
| `DB` | D1 `pageup-drive` | Accounts, device public keys, passkeys, short-lived tokens, sharing, folders and object references |
| `ASSETS` | [Web assets](../worker/web) | Dashboard, font, icons and licenses |
| `TYPESAFE_API_KEY` | Worker secret | Optional Jev folder suggestions. The UI hides the action when absent |

Keep R2 public access, workers.dev and preview URLs disabled. Runtime R2 and D1 access uses native bindings. Keep provider credentials out of source, client JavaScript, fixtures and deployment logs. No production process depends on a container, the retired personal hostname or Telegram storage.

## Identity and devices

1. Enable Google authentication on Whagons Firebase and authorize the exact dashboard hostname. Confirm the verified user ID and email through the project administrator.
2. Compute the account ID as the lowercase hexadecimal SHA-256 digest of the UTF-8 string `pageup-account-v1:` followed by the Firebase UID, without a trailing newline. Provision the ID and verified address using a parameterized insert into `accounts(id,email)`. The Worker checks both on Google login. Validate the issuer, audience, provider, recent authentication time and verified address before granting access.
3. For a new device, run `pageup-whagons auth login`. Sign in to Drive, check the code and device name, then approve the public key. Keep private keys on their originating machines. Browser and CLI access have separate credentials.
4. Offer **Save a passkey** after Google sign-in. The relying party is the exact dashboard hostname. Registration and removal require a session less than ten minutes old. Passkeys require user verification. Google remains a recovery method. Browser sessions last up to seven days.
5. To suspend access, set the account's `enabled` to zero. This blocks subsequent authenticated requests from the account and its linked devices. Also expire its tokens, review device keys and existing shared links, and revoke access to those links when appropriate. An unassigned bootstrap key is managed separately.

## Deploy and check

Use [the development checks](../README.md#development) before a release. Apply [schema.sql](../worker/schema.sql) to a fresh D1 database. Review changes to an existing schema separately. Never replay a historical data import into production.

From the `worker` directory, use `npm run deploy` with scoped Cloudflare credentials supplied by the deployment environment. To enable Jev, supply the TypeSafe vault value to `wrangler secret put TYPESAFE_API_KEY` through protected standard input. A suggestion request includes sanitized names and file types, with matching criteria for existing top-level folders. It never includes file contents or account identifiers. The user reviews individual destinations before a separate transaction rechecks ownership, revisions and prior locations. There is no scheduled classification.

The four configured names are `demo`, `guide`, `lab` and `reports` under `pageup.whagons.com`. Each is an exact [Workers custom domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/). To add one, check that the hostname is free, add the full hostname to the Worker routes with `custom_domain: true` and deploy. Verify active TLS and an unassigned 404 response before adding the bare label to D1 `domains(label)`. A shared HTML page or site can claim an available label from **Set subdomain**. Remove a label from the picker and clear its assignments before retiring its route. No runtime DNS key is needed.

Run `scripts/build-worker-cli.sh` from the repository root when the Go client changes. Set `VERSION` for the release. Copy the resulting `bin/cli/` directory to R2 `cli/` and verify every binary and both installers by download.

Before announcing a release, check the public health endpoint, dashboard asset hashes, signed-out library denial and available custom domains. Verify device login and use a disposable file to test publish, replace, download, Range, delete and 404. Run the browser suite for account isolation, upload, organization, sharing, trash, restore and virtual WebAuthn. A physical-device pilot should cover Google → save a passkey → sign out → passkey login → same library. Check the other account on a shared machine.

## Import from two legacy stores

The original service had a Whagons store with chunked files and a personal volume. The following procedure describes a fresh import. Use a protected scratch directory on one filesystem, keep each source immutable and retain original volumes for rollback. Set `umask 077`. Never place a scratch directory or live account mapping in the repository.

1. Inventory each legacy prefix and snapshot `keys.json`, `pages/`, `files/` and every chunk. Verify source manifests. The key store contains device public keys. Exclude local CLI configuration.
2. Resolve the owners of active and retired key IDs. Use private JSON with `team` and `personal` maps from device ID to verified Firebase UID. The special ID `legacy` covers pages without owner metadata. Unmapped items keep their unlisted access and stay outside all libraries. Never infer the owner from a device name.
3. Build the indexer with `make build` and stage on the same filesystem. Set `S` to the protected scratch directory. Use bare hostnames when replacing links, including references inside nested sites.

```sh
scripts/stage-drive.py "$S/team" "$S/personal" "$S/merged" < "$S/uid-map.json"
scripts/export-worker.py "$S/merged" "$S/export" \
  --old pages.gabrielmalek.com --new pageup.whagons.com
```

The indexer verifies file lengths and hashes, rejects conflicting content and preserves existing UUIDs. Imported personal keys receive upload access. The export reconstructs chunked objects, rewrites only resolved Pageup references and generates a manifest. Keep the manifest private.

4. Optionally organize the approved account with Jev. Supply a verified UID on stdin without printing it. Run the organizer inside the TypeSafe vault child. It reads the API credential from the temporary file managed by the vault. The cache supports a repeatable final delta. Review the resulting folders and uncertain items in Archive. To skip this step, use `records.json` as the input to the SQL generator.
5. Provide a protected `accounts.json` map of hashed account IDs to verified addresses. The SQL generator validates the inserts against an in-memory copy of the schema. Protect the generated SQL as account data.

```sh
scripts/organize-drive.py "$S/export/records.json" "$S/export/organized.json" \
  --cache "$S/jev.json" < "$S/approved-uid"
scripts/drive-sql.py "$S/export/organized.json" "$S/accounts.json" > "$S/import.sql"
```

6. Upload only `export/objects/` to R2 `objects/` with immutable writes. Verify every object by downloading it and comparing its contents. Catch late writes from each source and repeat the affected checks. Initialize D1 and import the verified records in parent-first order. Verify all owners, device roles, parent links, checksums and revisions against the manifest.
7. Verify the new service before stopping the old writers. Recheck public addresses, nested pages, file hashes, range requests and both device profiles. Reconcile any last writes before closing the migration. Retire the personal service without pointing its hostname at Whagons. Delete local working copies when verification is complete.

## PR evidence archive

An account can opt in with a single top-level folder whose `owner` is `system:pr-artifacts`. Use a fresh `d-` prefixed UUIDv7, kind `folder`, an approved account ID, display name `PR artifacts` and a UTC update timestamp. Check for an existing marker first. The folder name alone never activates routing. The signed CLI looks up the marker in the uploading account for new before/after image and video files. The UI keeps the whole subtree separate. Renaming the archive leaves the routing intact.

For historical cleanup, review shared media candidates by account, filename and original folder. Update only `parent`, rechecking ownership, sharing, trash status and prior location in the same statement. Verify each public link, size and ETag. Never delete R2 objects during a move.

## Recovery

Keep the original volume and Telegram-backed store offline as migration rollback copies. Avoid directing users to the retired personal hostname. For an application regression, roll back to a compatible Worker version with the same D1 and R2 bindings. For data recovery, preserve current D1 and R2, restore a consistent pair to isolated resources, and reconcile later uploads, revocations and sharing changes before reopening access. A legacy server cannot enforce the Drive sharing controls. Keep production objects inaccessible to it.
