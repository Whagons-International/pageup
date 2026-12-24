import {
  type Env,
  type Account,
  type Item,
  MAX_PAGE,
  all,
  check,
  sql,
  found,
  input,
  bytes,
  digest,
  uuid,
  iso,
  ok,
  json,
  label,
  fileName,
  itemURL,
  visible,
  HttpError,
} from "./core";
import { content, entry, store, storeStream, publish, title } from "./content";
import { thumb, uploadThumb, warmThumb } from "./thumbs";
import { session, sessionCookie, auth, keys, type VerifyGoogle } from "./auth";
import { organize, suggestLimit } from "./organize";
import { connectDevice } from "./devices";
import { cubby } from "./cubby";
import {
  authorizeItem,
  listOutgoingShares,
  listSharedWithMe,
  shareEndpoints,
} from "./shares";
import { craftStatus, craftStatusRoute, serveCraft } from "./craft";
import { officeCreate, officeOpen, officeSave, updateBinary } from "./office";

const maxDriveFile = 5 * 1024 ** 3,
  partBytes = 8 << 20,
  minPartBytes = 5 << 20,
  maxSingleUpload = 16 << 20;
const DESKTOP_ARTIFACTS: Array<{
  platform: "macos-arm64" | "macos-x64" | "windows-x64" | "linux-x64";
  label: string;
  file: string;
}> = [
  {
    platform: "macos-arm64",
    label: "macOS (Apple Silicon)",
    file: "whagons-drive-macos-arm64.dmg",
  },
  {
    platform: "macos-x64",
    label: "macOS (Intel)",
    file: "whagons-drive-macos-x64.dmg",
  },
  {
    platform: "windows-x64",
    label: "Windows (64-bit)",
    file: "whagons-drive-windows-x64.zip",
  },
  {
    platform: "linux-x64",
    label: "Linux (x86_64)",
    file: "whagons-drive-linux-x64.tar.gz",
  },
];

const desktopFilePattern =
  /^whagons-drive-(?:macos-(?:arm64|x64)\.dmg|windows-x64\.zip|linux-x64\.tar\.gz)$/;

async function listDesktopDownloads(e: Env) {
  const listed = await e.BUCKET.list({ prefix: "desktop/" });
  const byKey = new Map(listed.objects.map((o) => [o.key, o]));
  return DESKTOP_ARTIFACTS.flatMap((a) => {
    const obj = byKey.get("desktop/" + a.file);
    if (!obj) return [];
    return [
      {
        platform: a.platform,
        label: a.label,
        file: a.file,
        size: obj.size,
        url: "/downloads/desktop/" + a.file,
      },
    ];
  });
}

async function list(e: Env, u: Account) {
  const [rows, passkeys, domains, archive, outgoing, sharedWithMe, desktopDownloads, craft] =
    await Promise.all([
      all<Item>(
        e,
        `SELECT id,kind,name,original,type,size,updated,revision,parent,color,alias,star,shared,trashed,thumb
        FROM items WHERE account=? ORDER BY updated DESC`,
        u.id,
      ),
      keys(e, u.id),
      all<{ label: string }>(e, "SELECT label FROM domains ORDER BY label"),
      sql(
        e,
        "SELECT id FROM items WHERE account=? AND kind='folder' AND owner='system:pr-artifacts' AND trashed=0 AND parent=''",
        u.id,
      ).first<{ id: string }>(),
      listOutgoingShares(e, u),
      listSharedWithMe(e, u),
      listDesktopDownloads(e),
      craftStatus(e),
    ]);
  const items = rows.map((i) => ({
    ...i,
    star: !!i.star,
    shared: !!i.shared,
    trashed: !!i.trashed,
    thumb: !!i.thumb,
    url: visible(i) ? itemURL(e, i) : undefined,
    sharedWith: outgoing.get(i.id) || [],
  }));
  const sharedItems = sharedWithMe.map((s) => ({
    id: s.item.id,
    kind: s.item.kind,
    name: s.item.name,
    original: s.item.original,
    type: s.item.type,
    size: s.item.size,
    updated: s.item.updated,
    revision: s.item.revision,
    parent: s.viewParent,
    color: s.item.color,
    alias: s.item.alias,
    star: false,
    shared: !!s.item.shared,
    trashed: false,
    thumb: !!s.item.thumb,
    url: visible(s.item) ? itemURL(e, s.item) : undefined,
    sharedWithMe: true,
    sharedRoot: s.sharedRoot,
    accessRole: s.role,
    ownerEmail: s.ownerEmail,
  }));
  return json({
    items,
    sharedItems,
    desktopDownloads,
    craftApps: craft.apps,
    archive: archive?.id,
    email: u.email,
    keys: passkeys,
    domain: e.SITE_DOMAIN,
    domains: domains.map((d) => d.label),
    storage: "Cloudflare R2",
    siteThumbs: Boolean(e.BROWSER),
    suggestLimit: suggestLimit(e),
    maxFile: maxDriveFile,
    maxPage: MAX_PAGE,
    partBytes,
  });
}
function folder(
  e: Env,
  account: string,
  id: string,
  parent: string,
  name: string,
  color: string,
  owner = "",
) {
  return sql(
    e,
    `INSERT INTO items(id,account,owner,kind,parent,name,color,updated) VALUES (?,?,?,'folder',?,?,?,?)`,
    id,
    account,
    owner,
    parent,
    name,
    color,
    iso(),
  );
}
async function folders(r: Request, e: Env, u: Account) {
  const { parent = "", paths } = await input<{
    parent: string;
    paths: string[];
  }>(r, 256 << 10);
  check(
    typeof parent === "string" &&
      Array.isArray(paths) &&
      paths.length &&
      paths.length <= 500,
  );
  const target = await destination(e, u, parent);
  const ids = new Map([["", parent]]),
    queries: D1PreparedStatement[] = [];
  for (const path of paths) {
    check(typeof path === "string" && path.split("/").length <= 32);
    let current = "";
    for (const name of path.split("/")) {
      check(label(name) && fileName(name), 400, "Invalid folder name.");
      const dest = ids.get(current)!;
      current = current ? current + "/" + name : name;
      if (ids.has(current)) continue;
      check(ids.size <= 500, 400, "Upload up to 500 folders at a time.");
      const id = "d-" + uuid();
      ids.set(current, id);
      queries.push(
        folder(
          e,
          target.targetAccount,
          id,
          dest,
          name,
          "blue",
          target.targetAccount === u.id ? "" : target.ownerTag,
        ),
      );
    }
  }
  await e.DB.batch(queries);
  return json(Object.fromEntries(ids), 201);
}
type Edit = {
  action: string;
  ids: string[];
  name?: string;
  alias?: string;
  parent?: string;
  color?: string;
  value?: boolean;
};
async function edit(r: Request, e: Env, u: Account) {
  const {
    action,
    ids,
    name = "",
    alias = "",
    parent = "",
    color = "blue",
    value,
  } = await input<Edit>(r);
  check(
    typeof name === "string" &&
      typeof parent === "string" &&
      typeof alias === "string",
  );
  if (action === "folder" || action === "rename")
    check(label(name), 400, "Choose a name of up to 180 characters.");
  if (action === "folder") {
    const tone = [
      "violet",
      "blue",
      "orange",
      "teal",
      "pink",
      "yellow",
    ].includes(color)
      ? color
      : "blue";
    const target = await destination(e, u, parent);
    await folder(
      e,
      target.targetAccount,
      "d-" + uuid(),
      parent,
      name.trim(),
      tone,
      target.targetAccount === u.id ? "" : target.ownerTag,
    ).run();
    return ok();
  }
  check(
    Array.isArray(ids) &&
      ids.length > 0 &&
      ids.length <= 2000 &&
      ids.every((v) => typeof v === "string") &&
      new Set(ids).size === ids.length,
  );
  if (action === "rename" && ids.length === 1) {
    const { item, role } = await authorizeItem(e, u, ids[0], "editor");
    check(!item.trashed, 409, "Restore this item first.");
    if (role !== "owner") {
      // Non-owners can rename items inside a shared folder they can edit,
      // but cannot rename a shared root item directly shared with them.
      check(
        item.parent !== "",
        403,
        "Only the owner can rename a shared root item.",
      );
      await authorizeItem(e, u, item.parent, "editor");
    }
    const res = await sql(
      e,
      "UPDATE items SET name=? WHERE id=? AND account=? AND trashed=0",
      name.trim(),
      item.id,
      item.account,
    ).run();
    check(res.meta.changes === 1, 409, "Item changed. Refresh your drive.");
    return ok();
  }
  const selection = JSON.stringify(ids);
  const rows = await all<Item>(
    e,
    "SELECT id,kind,trashed,shared,parent,alias FROM items WHERE account=? AND id IN (SELECT value FROM json_each(?))",
    u.id,
    selection,
  );
  check(rows.length === ids.length, 404, "Item unavailable.");
  check(
    action === "restore" || !rows.some((i) => i.trashed),
    409,
    "Restore this item first.",
  );
  const params: unknown[] = [];
  let set = "";
  switch (action) {
    case "star":
      check(typeof value === "boolean");
      set = "star=?";
      params.push(Number(value));
      break;
    case "move":
      set = "parent=?";
      params.push(parent);
      break;
    case "rename":
      check(ids.length === 1);
      set = "name=?";
      params.push(name.trim());
      break;
    case "share":
      check(
        typeof value === "boolean" && !rows.some((i) => i.kind === "folder"),
      );
      set = value ? "shared=1" : "shared=0,alias=''";
      break;
    case "alias": {
      const i = rows[0],
        host = alias.trim().toLowerCase();
      check(
        rows.length === 1 &&
          e.SITE_DOMAIN &&
          i.shared &&
          (i.kind === "html" || i.kind === "site"),
        400,
        "Share the site before assigning an address.",
      );
      if (host)
        check(
          await sql(e, "SELECT label FROM domains WHERE label=?", host).first(),
          400,
          "Choose a configured site address.",
        );
      set = "alias=?";
      params.push(host);
      break;
    }
    case "trash":
      set = "trashed=1,shared=0,alias=''";
      break;
    case "restore":
      set =
        "trashed=0,parent=CASE WHEN parent IN (SELECT id FROM items WHERE account=? AND kind='folder' AND trashed=0) THEN parent ELSE '' END";
      params.push(u.id);
      break;
    default:
      throw new HttpError(400, "Unknown action.");
  }
  const result = await sql(
    e,
    "UPDATE items SET " +
      set +
      " WHERE account=? AND id IN (SELECT value FROM json_each(?))" +
      (action === "restore" ? "" : " AND trashed=0"),
    ...params,
    u.id,
    selection,
  ).run();
  check(
    result.meta.changes === ids.length,
    409,
    "One of the items changed. Refresh your drive.",
  );
  return ok();
}
async function destination(e: Env, u: Account, parent: string) {
  check(typeof parent === "string", 400, "Choose an existing folder.");
  if (!parent) {
    return { targetAccount: u.id, ownerTag: "web:" + u.id };
  }
  const { item } = await authorizeItem(e, u, parent, "editor").catch((err) => {
    if (err instanceof HttpError && err.status === 403) throw err;
    throw new HttpError(409, "Choose an existing folder.");
  });
  check(item.kind === "folder" && !item.trashed, 400, "Choose an existing folder.");
  return {
    targetAccount: item.account,
    ownerTag: item.account === u.id ? "web:" + u.id : "shared:" + u.id,
  };
}
async function upload(
  r: Request,
  e: Env,
  u: Account,
  url: URL,
  ctx?: ExecutionContext,
) {
  const name = url.searchParams.get("name"),
    kind = url.searchParams.get("kind"),
    parent = url.searchParams.get("parent") || "";
  check(
    fileName(name) && (kind === "file" || kind === "site" || kind === "html"),
    400,
    "Choose a file, page or site.",
  );
  const target = await destination(e, u, parent);
  const id = uuid();
  const i = entry(
    (kind === "file" ? "f-" : "p-") + id,
    kind,
    name,
    target.targetAccount,
    target.ownerTag,
    parent,
  );
  if (kind === "file" && r.body) {
    const rawLen = r.headers.get("Content-Length");
    if (rawLen != null && /^\d+$/.test(rawLen.trim())) {
      const len = Number(rawLen);
      check(
        Number.isSafeInteger(len) && len >= 0 && len <= maxSingleUpload,
        413,
        "Upload exceeds the size limit.",
      );
      if (len > 0) {
        const saved = await storeStream(e, i, r.body, len);
        warmThumb(e, saved, ctx);
        return json({ id }, 201);
      }
    }
  }
  const b = await bytes(
    r,
    kind === "file"
      ? maxSingleUpload
      : MAX_PAGE + (kind === "site" ? 1 << 20 : 0),
  );
  if (kind !== "file") {
    check(
      b.length,
      400,
      "Empty page. Use ‘Store as ordinary files’ for blank HTML.",
    );
    i.name = title(b, kind, name);
  }
  i.sha = await digest(b);
  const saved = await store(e, i, b);
  warmThumb(e, saved, ctx, kind === "file" ? undefined : b);
  return json({ id }, 201);
}
type Pending = { item: Item; uploadId: string; partBytes?: number };
async function multipartPut(r: Request, e: Env, url: URL) {
  const sess = sessionCookie(r, e);
  check(sess, 401, "Sign in to view your drive.");
  const id = url.searchParams.get("id");
  const n = Number(url.searchParams.get("part"));
  check(id && Number.isInteger(n) && n > 0 && r.body);
  const now = Date.now();
  const row = await sql(
    e,
    `SELECT t.data, s.account AS sess_account
     FROM tokens s
     JOIN accounts a ON a.id = s.account
     LEFT JOIN tokens t
       ON t.id = ? AND t.kind = 'upload' AND t.account = s.account AND t.expires > ?
     WHERE s.id = ? AND s.kind = 'session' AND s.expires > ? AND a.enabled = 1`,
    id,
    now,
    await digest(sess),
    now,
  ).first<{ data: string | null; sess_account: string }>();
  check(row, 401, "Sign in to view your drive.");
  check(row.data != null, 404, "Not found.");
  const { item, uploadId, partBytes: savedPartBytes }: Pending = JSON.parse(
    row.data,
  );
  const chunkSize = savedPartBytes || partBytes;
  const count = Math.ceil(item.size / chunkSize);
  check(n <= count);
  const expected = Math.min(chunkSize, item.size - (n - 1) * chunkSize);
  check(
    Number(r.headers.get("Content-Length")) === expected,
    400,
    "Incomplete upload part.",
  );
  const m = e.BUCKET.resumeMultipartUpload(item.blob, uploadId);
  return json(await m.uploadPart(n, r.body));
}
async function multipart(
  r: Request,
  e: Env,
  u: Account,
  url: URL,
  ctx?: ExecutionContext,
) {
  const action = url.pathname.slice("/api/parts/".length);
  if (action === "start") {
    const {
      parent = "",
      name,
      size,
      partSize: requestedPartSize,
    } = await input<{
      parent: string;
      name: string;
      size: number;
      partSize?: number;
    }>(r);
    const chunkSize =
      typeof requestedPartSize === "number" &&
      Number.isSafeInteger(requestedPartSize) &&
      requestedPartSize >= minPartBytes &&
      requestedPartSize <= maxSingleUpload
        ? requestedPartSize
        : partBytes;
    check(
      fileName(name) &&
        Number.isSafeInteger(size) &&
        size > minPartBytes &&
        size <= maxDriveFile,
    );
    const target = await destination(e, u, parent);
    const item = entry(
      "f-" + uuid(),
      "file",
      name,
      target.targetAccount,
      target.ownerTag,
      parent,
    );
    item.size = size;
    const m = await e.BUCKET.createMultipartUpload(item.blob, {
      httpMetadata: { contentType: item.type },
    });
    const id = uuid();
    await sql(
      e,
      "INSERT INTO tokens(id,kind,account,data,created,expires) VALUES (?,'upload',?,?,?,?)",
      id,
      u.id,
      JSON.stringify({ item, uploadId: m.uploadId, partBytes: chunkSize }),
      Date.now(),
      Date.now() + 86400000,
    ).run();
    return json({ id, itemId: item.id, partBytes: chunkSize });
  }
  const id = url.searchParams.get("id");
  const row = found(
    await sql(
      e,
      "SELECT data FROM tokens WHERE id=? AND kind='upload' AND account=? AND expires>?",
      id,
      u.id,
      Date.now(),
    ).first<{ data: string }>(),
  );
  const { item, uploadId, partBytes: savedPartBytes }: Pending = JSON.parse(
    row.data,
  );
  const chunkSize = savedPartBytes || partBytes;
  const m = e.BUCKET.resumeMultipartUpload(item.blob, uploadId);
  const count = Math.ceil(item.size / chunkSize);
  if (action === "put") {
    const n = Number(url.searchParams.get("part"));
    check(Number.isInteger(n) && n > 0 && n <= count && r.body);
    const expected = Math.min(chunkSize, item.size - (n - 1) * chunkSize);
    check(
      Number(r.headers.get("Content-Length")) === expected,
      400,
      "Incomplete upload part.",
    );
    return json(await m.uploadPart(n, r.body));
  }
  if (action === "finish") {
    const { parts } = await input<{ parts: R2UploadedPart[] }>(r);
    check(
      Array.isArray(parts) &&
        parts.length === count &&
        parts.every(
          (v, n) => v?.partNumber === n + 1 && typeof v.etag === "string",
        ),
    );
    await destination(e, u, item.parent);
    const obj = await m.complete(parts);
    check(obj.size === item.size, 409, "Incomplete file.");
    item.updated = iso();
    const saved = await publish(e, item);
    warmThumb(e, saved, ctx);
  } else if (action === "abort") await m.abort();
  else throw new HttpError(404, "Not found.");
  await sql(
    e,
    "DELETE FROM tokens WHERE id=? AND kind='upload' AND account=?",
    id,
    u.id,
  ).run();
  return ok();
}

export const policy =
  "default-src 'none'; script-src 'self' https://www.gstatic.com https://apis.google.com; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: https://*.googleusercontent.com; media-src 'self'; connect-src 'self' https://*.googleapis.com; frame-src 'self' https://accounts.google.com https://whagons-5.firebaseapp.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
export async function drive(
  r: Request,
  e: Env,
  url: URL,
  verify: VerifyGoogle,
  ctx?: ExecutionContext,
) {
  const path = url.pathname;
  if (path.startsWith("/cubby/")) return cubby(r, e, url, ctx);
  if (path.startsWith("/_craft/")) return serveCraft(r, e, path);
  if (["GET", "HEAD"].includes(r.method)) {
    if (
      [
        "/",
        "/auth",
        "/drive.js",
        "/studio.js",
        "/drive.css",
        "/theme.js",
        "/logo.svg",
        "/icons.svg",
        "/sans.woff2",
      ].includes(path)
    ) {
      const asset = new URL(
        path === "/" || path === "/auth" ? "/index.html" : path,
        e.DRIVE_URL,
      );
      const res = await e.ASSETS.fetch(
        new Request(asset.toString(), { method: r.method }),
      );
      if (path !== "/" && path !== "/auth") {
        const h = new Headers(res.headers);
        h.set(
          "Cache-Control",
          path === "/sans.woff2" || path === "/logo.svg" || path === "/icons.svg"
            ? "public, max-age=86400"
            : "public, max-age=0, must-revalidate",
        );
        return new Response(res.body, { status: res.status, headers: h });
      }
      return res;
    }
    const u = await session(r, e);
    if (path === "/api/library") return list(e, u);
    if (path === "/api/craft/status") return craftStatusRoute(r, e);
    if (path.startsWith("/api/office/open/")) {
      return officeOpen(e, u, path.slice("/api/office/open/".length));
    }
    if (path.startsWith("/downloads/desktop/")) {
      const file = path.slice("/downloads/desktop/".length);
      check(desktopFilePattern.test(file), 404, "Not found.");
      const asset = found(await e.BUCKET.get("desktop/" + file));
      return new Response(r.method === "GET" ? asset.body : null, {
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(asset.size),
          "Content-Disposition": `attachment; filename="${file}"`,
          "Cache-Control": "private, no-store, no-transform",
        },
      });
    }
    if (path.startsWith("/content/")) {
      const { item: i, role } = await authorizeItem(
        e,
        u,
        path.slice(9),
        "viewer",
      );
      check(!i.trashed, 404, "Not found.");
      const res = await content(r, e, i, true);
      if (role !== "owner") {
        // Never allow long-lived browser caching on shared items so access
        // revocation takes effect immediately.
        const h = new Headers(res.headers);
        h.set("Cache-Control", "private, no-store, no-transform");
        return new Response(res.body, { status: res.status, headers: h });
      }
      return res;
    }
    if (path.startsWith("/thumb/")) {
      const { item: i, role } = await authorizeItem(
        e,
        u,
        path.slice(7),
        "viewer",
      );
      check(!i.trashed, 404, "Not found.");
      const res = await thumb(r, e, i, ctx);
      if (role !== "owner") {
        const h = new Headers(res.headers);
        h.set("Cache-Control", "private, no-store, no-transform");
        return new Response(res.body, { status: res.status, headers: h });
      }
      return res;
    }
  }
  check(
    r.method === "POST" &&
      r.headers.get("Origin") === e.DRIVE_URL &&
      r.headers.get("X-Pageup-Drive") === "1",
    403,
    "Open Whagons Drive on the drive domain.",
  );
  if (path.startsWith("/auth/")) return auth(r, e, path, verify);
  if (path === "/api/parts/put") return multipartPut(r, e, url);
  const u = await session(r, e);
  if (path === "/api/device") return connectDevice(r, e, u);
  if (path.startsWith("/api/shares/")) return shareEndpoints(r, e, u, path);
  if (path === "/api/office/create") {
    return officeCreate(r, e, u, destination, ctx);
  }
  if (path.startsWith("/api/office/save/")) {
    return officeSave(r, e, u, path.slice("/api/office/save/".length), ctx);
  }
  if (path.startsWith("/api/update/")) {
    return updateBinary(r, e, u, path.slice("/api/update/".length), ctx);
  }
  if (path.startsWith("/api/organize/")) return organize(r, e, u, path);
  if (path === "/api/edit") return edit(r, e, u);
  if (path === "/api/folders") return folders(r, e, u);
  if (path === "/api/upload") return upload(r, e, u, url, ctx);
  if (path.startsWith("/api/parts/")) return multipart(r, e, u, url, ctx);
  if (path.startsWith("/api/thumb/")) return uploadThumb(r, e, u, path.slice(11));
  throw new HttpError(404, "Not found.");
}
