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
import { content, entry, store, publish, title } from "./content";
import { thumb, uploadThumb, warmThumb } from "./thumbs";
import { session, auth, keys, type VerifyGoogle } from "./auth";
import { organize, suggestLimit } from "./organize";
import { connectDevice } from "./devices";

const maxDriveFile = 5 * 1024 ** 3,
  partBytes = 16 << 20;
async function list(e: Env, u: Account) {
  const [rows, passkeys, domains, archive] = await Promise.all([
    all<Item>(
      e,
      `SELECT id,kind,name,original,type,size,updated,revision,parent,color,alias,star,shared,trashed,thumb
      FROM items WHERE account=? ORDER BY updated DESC`,
      u.id,
    ),
    keys(e, u.id),
    all<{ label: string }>(e, "SELECT label FROM domains ORDER BY label"),
    sql(e, "SELECT id FROM items WHERE account=? AND kind='folder' AND owner='system:pr-artifacts' AND trashed=0 AND parent=''", u.id).first<{id:string}>(),
  ]);
  const items = rows.map((i) => ({
    ...i,
    star: !!i.star,
    shared: !!i.shared,
    trashed: !!i.trashed,
    thumb: !!i.thumb,
    url: visible(i) ? itemURL(e, i) : undefined,
  }));
  return json({
    items,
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
) {
  return sql(
    e,
    `INSERT INTO items(id,account,kind,parent,name,color,updated) VALUES (?,?,'folder',?,?,?,?)`,
    id,
    account,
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
      queries.push(folder(e, u.id, id, dest, name, "blue"));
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
    await folder(e, u.id, "d-" + uuid(), parent, name.trim(), tone).run();
    return ok();
  }
  check(
    Array.isArray(ids) &&
      ids.length > 0 &&
      ids.length <= 2000 &&
      ids.every((v) => typeof v === "string") &&
      new Set(ids).size === ids.length,
  );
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
  check(
    typeof parent === "string" &&
      (!parent ||
        (await sql(
          e,
          "SELECT id FROM items WHERE id=? AND account=? AND kind='folder' AND trashed=0",
          parent,
          u.id,
        ).first())),
    400,
    "Choose an existing folder.",
  );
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
  await destination(e, u, parent);
  const id = uuid();
  const i = entry(
    (kind === "file" ? "f-" : "p-") + id,
    kind,
    name,
    u.id,
    "web:" + u.id,
    parent,
  );
  const b = await bytes(
    r,
    kind === "file" ? partBytes : MAX_PAGE + (kind === "site" ? 1 << 20 : 0),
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
type Pending = { item: Item; uploadId: string };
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
    } = await input<{ parent: string; name: string; size: number }>(r);
    check(
      fileName(name) &&
        Number.isSafeInteger(size) &&
        size > partBytes &&
        size <= maxDriveFile,
    );
    await destination(e, u, parent);
    const item = entry(
      "f-" + uuid(),
      "file",
      name,
      u.id,
      "web:" + u.id,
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
      JSON.stringify({ item, uploadId: m.uploadId }),
      Date.now(),
      Date.now() + 86400000,
    ).run();
    return json({ id, itemId: item.id });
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
  const { item, uploadId }: Pending = JSON.parse(row.data);
  const m = e.BUCKET.resumeMultipartUpload(item.blob, uploadId);
  const count = Math.ceil(item.size / partBytes);
  if (action === "put") {
    const n = Number(url.searchParams.get("part"));
    check(Number.isInteger(n) && n > 0 && n <= count && r.body);
    const expected = Math.min(partBytes, item.size - (n - 1) * partBytes);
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
  if (["GET", "HEAD"].includes(r.method)) {
    if (
      [
        "/",
        "/auth",
        "/drive.js",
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
    if (path.startsWith("/content/")) {
      const i = found(
        await sql(
          e,
          "SELECT * FROM items WHERE id=? AND account=? AND trashed=0",
          path.slice(9),
          u.id,
        ).first<Item>(),
      );
      return content(r, e, i, true);
    }
    if (path.startsWith("/thumb/")) {
      const i = found(
        await sql(
          e,
          "SELECT * FROM items WHERE id=? AND account=? AND trashed=0",
          path.slice(7),
          u.id,
        ).first<Item>(),
      );
      return thumb(r, e, i, ctx);
    }
  }
  check(
    r.method === "POST" &&
      r.headers.get("Origin") === e.DRIVE_URL &&
      r.headers.get("X-Pageup-Drive") === "1",
    403,
    "Open Pageup on the drive domain.",
  );
  if (path.startsWith("/auth/")) return auth(r, e, path, verify);
  const u = await session(r, e);
  if (path === "/api/device") return connectDevice(r, e, u);
  if (path.startsWith("/api/organize/")) return organize(r, e, u, path);
  if (path === "/api/edit") return edit(r, e, u);
  if (path === "/api/folders") return folders(r, e, u);
  if (path === "/api/upload") return upload(r, e, u, url, ctx);
  if (path.startsWith("/api/parts/")) return multipart(r, e, u, url, ctx);
  if (path.startsWith("/api/thumb/")) return uploadThumb(r, e, u, path.slice(11));
  throw new HttpError(404, "Not found.");
}
