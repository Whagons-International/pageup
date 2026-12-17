import {
  type Env,
  type Item,
  type Device,
  MAX_FILE,
  MAX_PAGE,
  bytes,
  digest,
  json,
  check,
  fileName,
  sql,
  uuidPattern,
  unescapePath,
  itemURL,
} from "./core";
import { entry, store, title } from "./content";
import { thumbKey, warmThumb } from "./thumbs";
import { manageKeys, pairing, signed } from "./devices";

function result(
  e: Env,
  i: Item,
  created: boolean,
  updated: boolean,
  deleted = false,
) {
  const page = {
    id: i.id.slice(2),
    url: itemURL(e, i),
    created,
    updated,
    revision: i.revision,
  };
  return json(
    i.kind === "file"
      ? {
          ...page,
          name: i.original,
          content_type: i.type,
          size: i.size,
          sha256: i.sha,
          deleted,
        }
      : page,
    created ? 201 : 200,
  );
}
function canUpdate(i: Item, key: Device) {
  return (
    i.owner === key.id ||
    (key.account && key.account === i.account) ||
    (key.role === "admin" && i.shared)
  );
}
export async function cli(
  r: Request,
  e: Env,
  path: string,
  ctx?: ExecutionContext,
) {
  if (path.startsWith("/api/auth/device/")) return pairing(r, e, path);
  const file = path.startsWith("/api/files/"),
    page = path === "/api/pages" || path.startsWith("/api/pages/");
  const method = r.method,
    stream = file && (method === "POST" || method === "PUT");
  const site =
    r.headers.get("Content-Type")?.split(";")[0] ===
    "application/vnd.pageup.site+zip";
  const body = stream
    ? new Uint8Array()
    : await bytes(r, page ? MAX_PAGE + (site ? 1 << 20 : 0) : 65536);
  const sha = stream
    ? r.headers.get("X-Pageup-Content-SHA256") || ""
    : await digest(body);
  check(/^[0-9a-f]{64}$/.test(sha), 401, "A signed checksum is required.");
  const { key, nonce } = await signed(r, e, sha);
  if (!page && !file) return manageKeys(r, e, path, key, body);
  const create = method === "POST",
    parts = path.split("/").slice(3);
  check(
    create || method === "PUT" || (file && method === "DELETE"),
    405,
    "Method not allowed.",
  );
  const id = create ? nonce : parts[0];
  check(
    uuidPattern.test(id) &&
      (!file
        ? parts.length === (create ? 0 : 1)
        : create
          ? parts.length === 1
          : parts.length === 1 || (method === "PUT" && parts.length === 2)),
    400,
    "Invalid item path.",
  );
  const itemID = (file ? "f-" : "p-") + id;
  const old = await sql(
    e,
    "SELECT * FROM items WHERE id=?",
    itemID,
  ).first<Item>();
  if (create && old) {
    check(
      canUpdate(old, key) && old.sha === sha,
      409,
      "Item ID already in use.",
    );
    return result(e, old, false, false);
  }
  if (!create) {
    check(old && !old.trashed && canUpdate(old, key), 404, "Item unavailable.");
    if (method === "DELETE") {
      const deleted = await sql(
        e,
        "DELETE FROM items WHERE id=? AND revision=? AND kind='file'",
        itemID,
        old.revision,
      ).run();
      check(deleted.meta.changes, 409, "Item changed. Refresh and try again.");
      await Promise.all([
        e.BUCKET.delete(old.blob),
        e.BUCKET.delete(thumbKey(old.blob)),
      ]);
      return result(e, old, false, false, true);
    }
  }
  const owner = old?.owner ?? key.id,
    account = old?.account ?? key.account;
  const name = file
    ? unescapePath(
        parts[create ? 0 : 1] ?? encodeURIComponent(old?.original || ""),
      )
    : "";
  if (file) {
    check(fileName(name), 400, "Invalid file name.");
    const size = Number(r.headers.get("Content-Length") || 0);
    check(
      Number.isSafeInteger(size) && size >= 0 && size <= MAX_FILE,
      413,
      "CLI file uploads are limited to 100 MB.",
    );
  } else {
    check(
      site ||
        ["text/html", "application/xhtml+xml"].includes(
          r.headers.get("Content-Type")?.split(";")[0] || "",
        ),
      415,
      "Expected HTML or a site ZIP.",
    );
    check(body.length, 400, "Page cannot be empty.");
  }
  const kind = file ? "file" : site ? "site" : "html";
  const i = entry(
    itemID,
    kind,
    file ? name : title(body, kind, "Untitled page · " + id.slice(-6)),
    account,
    owner,
    "",
    true,
  );
  // Only provisioned libraries receive PR media automatically. Existing
  // revisions retain the location chosen by the user.
  if (create && file && account &&
      /^(?:before|after)\d*(?:[._ -].*)?\.(?:png|jpe?g|webp|gif|mp4|mov|webm)$/i.test(name)) {
    const archive = await sql(e, "SELECT id FROM items WHERE account=? AND kind='folder' AND owner='system:pr-artifacts' AND trashed=0 AND parent=''", account).first<{id:string}>();
    if (archive) i.parent = archive.id;
  }
  i.sha = sha;
  if (
    old &&
    old.sha === sha &&
    old.original === i.original &&
    old.kind === i.kind
  )
    return result(e, old, false, false);
  const saved = await store(
    e,
    i,
    file ? r.body || new Uint8Array() : body,
    old || undefined,
  );
  warmThumb(e, saved, ctx, file ? undefined : body);
  return result(e, saved, create, !create);
}
