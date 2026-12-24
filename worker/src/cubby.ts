import {
  type Env,
  type Account,
  type Item,
  all,
  bytes,
  check,
  digest,
  encode,
  fileName,
  found,
  input,
  iso,
  json,
  random,
  sql,
  uuid,
} from "./core";
import { content, entry, publish, store, storeStream } from "./content";
import { session } from "./auth";
import { thumbKey, warmThumb } from "./thumbs";
import { authorizeItem, listSharedWithMe, type AccessRole } from "./shares";

const HANDOFF_TTL_MS = 120 * 1000;
const ACCESS_TTL_MS = 3600 * 1000;
const REFRESH_TTL_MS = 400 * 86400 * 1000;
const TRANSFER_TTL_MS = 3600 * 1000;
const MULTIPART_TTL_MS = 6 * 3600 * 1000;

const SINGLE_PUT_LIMIT = 8 << 20; // 8 MiB (matches cubby_proto::SINGLE_PUT_LIMIT)
const PART_SIZE = 8 << 20; // 8 MiB (matches cubby_proto::PART_SIZE; >= R2 5 MiB min)
const MAX_DRIVE_FILE = 5 * 1024 ** 3;
const MAX_PARTS = 10_000;

class CubbyError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

function cubbyFail(status: number, code: string, message: string): never {
  throw new CubbyError(status, code, message);
}

function cubbyJson(body: unknown, status = 200, headers: HeadersInit = {}) {
  return json(body, status, headers);
}

function escHtml(s: string) {
  return s.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
}

function resultHtml(status: number, title: string, text: string) {
  const doc = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escHtml(title)} · Whagons Drive</title><style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font:16px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif;background:#16161e;color:#c0caf5;padding:16px}main{width:100%;max-width:420px;background:#1a1b26;border:1px solid #292e42;border-radius:16px;padding:32px;text-align:center;box-shadow:0 10px 30px rgba(0,0,0,.35)}h1{font-size:22px;font-weight:600;margin:16px 0 8px;color:#c0caf5}p{color:#a9b1d6;margin:0}svg{width:52px;height:52px}@media(prefers-color-scheme:light){body{background:#f3f5f8}main{background:#fff;border-color:#d8dee9}h1{color:#1d2433}p{color:#4c566a}}</style></head><body><main><svg viewBox="0 0 64 64" aria-hidden="true"><rect x="4" y="12" width="56" height="44" rx="10" fill="#5095f9"/><rect x="4" y="8" width="26" height="14" rx="6" fill="#5095f9"/><rect x="10" y="22" width="44" height="28" rx="6" fill="#1a1b26" opacity=".22"/></svg><h1>${escHtml(title)}</h1><p>${escHtml(text)}</p></main></body></html>`;
  return new Response(doc, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    },
  });
}

function urlSafeToken(s: string, min: number, max: number) {
  return (
    s.length >= min && s.length <= max && /^[A-Za-z0-9_-]+$/.test(s)
  );
}

function validateLoopbackRedirect(raw: string): URL | null {
  if (!raw || raw.length > 200) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const hostOk =
    u.hostname === "127.0.0.1" ||
    u.hostname === "[::1]" ||
    u.hostname === "localhost";
  if (
    u.protocol !== "http:" ||
    !hostOk ||
    !u.port ||
    u.username ||
    u.password ||
    u.search ||
    u.hash
  ) {
    return null;
  }
  return u;
}

interface LoginParams {
  app_redirect: string;
  state: string;
  code_challenge: string;
  code_challenge_method?: string;
}

function validateLoginParams(p: LoginParams) {
  const redirectUrl = validateLoopbackRedirect(p.app_redirect);
  if (
    !redirectUrl ||
    !urlSafeToken(p.state, 8, 128) ||
    !urlSafeToken(p.code_challenge, 43, 128) ||
    (p.code_challenge_method && p.code_challenge_method !== "S256")
  ) {
    return null;
  }
  return {
    redirectUrl,
    state: p.state,
    challenge: p.code_challenge,
  };
}

async function pkceChallenge(verifier: string) {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return encode(new Uint8Array(hash));
}

function timingSafeEqual(a: string, b: string) {
  const ab = new TextEncoder().encode(a);
  const bb = new TextEncoder().encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

// ---------- path helpers ----------

function checkSegment(name: string) {
  if (!fileName(name)) {
    cubbyFail(400, "bad_path", `"${name}" is not an allowed name`);
  }
}

function cleanPath(raw: string): string {
  const trimmed = raw.replace(/^\/+|\/+$/g, "");
  if (!trimmed) return "";
  for (const seg of trimmed.split("/")) {
    if (!seg) cubbyFail(400, "bad_path", "a name is required");
    checkSegment(seg);
  }
  return trimmed;
}

function cleanItemPath(raw: string): string {
  const p = cleanPath(raw);
  if (!p) cubbyFail(400, "bad_path", "a name is required");
  return p;
}

function splitParent(path: string): [string, string] {
  const idx = path.lastIndexOf("/");
  if (idx === -1) return ["", path];
  return [path.slice(0, idx), path.slice(idx + 1)];
}

// ---------- bearer auth ----------

function bearerToken(r: Request) {
  const auth = r.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) return "";
  return auth.slice(7).trim();
}

async function cubbyUser(r: Request, e: Env): Promise<Account> {
  const token = bearerToken(r);
  if (!token) cubbyFail(401, "unauthorized", "Please sign in again");
  const account = await sql(
    e,
    `SELECT a.id, a.email, t.created
     FROM tokens t JOIN accounts a ON a.id = t.account
     WHERE t.id = ? AND t.kind = 'cubby_access' AND t.expires > ? AND a.enabled = 1`,
    await digest(token),
    Date.now(),
  ).first<Account>();
  if (!account) cubbyFail(401, "unauthorized", "Please sign in again");
  return account;
}

// ---------- Drive D1 <-> Cubby tree adapter ----------

interface RootView {
  rootId: string;
  rootParent: string;
  archiveId: string | null;
  byParent: Map<string, Item[]>;
  byId: Map<string, Item>;
  allActive: Item[];
  /** Per-item effective access role (used by `shared-with-me`). */
  roleById: Map<string, AccessRole>;
  /** Top-level shared roots (cannot be deleted/renamed/moved by non-owners). */
  sharedRoots: Set<string>;
  /** Optional display-name overrides for colliding top-level shared roots. */
  displayNameById: Map<string, string>;
}

async function loadRoot(e: Env, u: Account, rootId: string): Promise<RootView> {
  if (rootId === "shared-with-me") {
    const shared = await listSharedWithMe(e, u);
    const byParent = new Map<string, Item[]>();
    const byId = new Map<string, Item>();
    const roleById = new Map<string, AccessRole>();
    const sharedRoots = new Set<string>();
    const displayNameById = new Map<string, string>();
    const allActive: Item[] = [];

    // Disambiguate top-level shared roots if two people share identically named items.
    const topNameCounts = new Map<string, number>();
    for (const s of shared) {
      if (s.sharedRoot && (s.item.kind === "file" || s.item.kind === "folder")) {
        topNameCounts.set(s.item.name, (topNameCounts.get(s.item.name) || 0) + 1);
      }
    }

    for (const s of shared) {
      if (s.item.kind !== "file" && s.item.kind !== "folder") continue;
      byId.set(s.item.id, s.item);
      roleById.set(s.item.id, s.role);
      allActive.push(s.item);
      const p = s.viewParent;
      if (s.sharedRoot) {
        sharedRoots.add(s.item.id);
        if ((topNameCounts.get(s.item.name) || 0) > 1) {
          displayNameById.set(s.item.id, `${s.item.name} (${s.ownerEmail})`);
        }
      }
      const list = byParent.get(p) || [];
      list.push(s.item);
      byParent.set(p, list);
    }

    return {
      rootId,
      rootParent: "",
      archiveId: null,
      byParent,
      byId,
      allActive,
      roleById,
      sharedRoots,
      displayNameById,
    };
  }

  const [rows, archive] = await Promise.all([
    all<Item>(
      e,
      `SELECT * FROM items
       WHERE account = ? AND trashed = 0
       ORDER BY updated DESC, id ASC`,
      u.id,
    ),
    sql(
      e,
      `SELECT id FROM items
       WHERE account = ? AND kind = 'folder' AND owner = 'system:pr-artifacts'
         AND trashed = 0 AND parent = ''`,
      u.id,
    ).first<{ id: string }>(),
  ]);

  const archiveId = archive?.id ?? null;
  let rootParent = "";
  if (rootId === "my-drive") {
    rootParent = "";
  } else if (rootId === "pr-artifacts") {
    if (!archiveId) cubbyFail(404, "not_found", "That place was not found");
    rootParent = archiveId;
  } else {
    cubbyFail(404, "not_found", "That place was not found");
  }

  const byParent = new Map<string, Item[]>();
  const byId = new Map<string, Item>();
  const roleById = new Map<string, AccessRole>();
  for (const row of rows) {
    byId.set(row.id, row);
    roleById.set(row.id, "owner");
    const list = byParent.get(row.parent) || [];
    list.push(row);
    byParent.set(row.parent, list);
  }
  return {
    rootId,
    rootParent,
    archiveId,
    byParent,
    byId,
    allActive: rows,
    roleById,
    sharedRoots: new Set(),
    displayNameById: new Map(),
  };
}

function entryName(view: RootView, item: Item) {
  return view.displayNameById.get(item.id) || item.name;
}

function visibleChildren(view: RootView, parentId: string): Item[] {
  const raw = view.byParent.get(parentId) || [];
  const seen = new Set<string>();
  const out: Item[] = [];
  for (const item of raw) {
    if (item.kind !== "file" && item.kind !== "folder") continue;
    if (view.rootParent === "" && view.archiveId && item.id === view.archiveId) {
      continue;
    }
    const name = entryName(view, item);
    if (!fileName(name)) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(item);
  }
  return out;
}

function findChild(view: RootView, parentId: string, name: string): Item | null {
  for (const item of visibleChildren(view, parentId)) {
    if (entryName(view, item) === name) return item;
  }
  return null;
}

function resolvePath(view: RootView, path: string): { kind: "root"; id: string } | { kind: "item"; item: Item } | null {
  if (!path) return { kind: "root", id: view.rootParent };
  let parentId = view.rootParent;
  const parts = path.split("/");
  for (let idx = 0; idx < parts.length; idx++) {
    const seg = parts[idx];
    const hit = findChild(view, parentId, seg);
    if (!hit) return null;
    if (idx === parts.length - 1) return { kind: "item", item: hit };
    if (hit.kind !== "folder") return null;
    parentId = hit.id;
  }
  return null;
}

async function ensureFolderPath(
  e: Env,
  u: Account,
  view: RootView,
  folderPath: string,
): Promise<{ folderId: string; ownerAccount: string }> {
  if (!folderPath) {
    if (view.rootId === "shared-with-me") {
      cubbyFail(403, "forbidden", "Cannot create items at the top level of Shared with me");
    }
    return { folderId: view.rootParent, ownerAccount: u.id };
  }
  let parentId = view.rootParent;
  let ownerAccount = u.id;
  const queries: D1PreparedStatement[] = [];
  for (const seg of folderPath.split("/")) {
    const existing = findChild(view, parentId, seg);
    if (existing) {
      if (existing.kind !== "folder") {
        cubbyFail(409, "exists", `"${seg}" already exists`);
      }
      if (view.rootId === "shared-with-me") {
        ownerAccount = existing.account;
      }
      parentId = existing.id;
      continue;
    }
    if (view.rootId === "shared-with-me") {
      if (!parentId) {
        cubbyFail(403, "forbidden", "Cannot create folders at the top level of Shared with me");
      }
      if (view.roleById.get(parentId) !== "editor") {
        cubbyFail(403, "forbidden", "This shared folder is read-only");
      }
    }
    const id = "d-" + uuid();
    const now = iso();
    const ownerTag = ownerAccount === u.id ? "cubby:" + u.id : "shared:" + u.id;
    queries.push(
      sql(
        e,
        `INSERT INTO items(id,account,owner,kind,parent,name,color,updated)
         VALUES (?,?,?,'folder',?,?,'blue',?)`,
        id,
        ownerAccount,
        ownerTag,
        parentId,
        seg,
        now,
      ),
    );
    const created: Item = {
      id,
      account: ownerAccount,
      owner: ownerTag,
      kind: "folder",
      name: seg,
      original: "",
      type: "",
      size: 0,
      updated: now,
      revision: 0,
      parent: parentId,
      color: "blue",
      alias: "",
      star: 0,
      shared: 0,
      trashed: 0,
      blob: "",
      sha: "",
      thumb: 0,
    };
    const siblings = view.byParent.get(parentId) || [];
    siblings.push(created);
    view.byParent.set(parentId, siblings);
    view.byId.set(id, created);
    view.roleById.set(id, ownerAccount === u.id ? "owner" : "editor");
    parentId = id;
  }
  if (queries.length) await e.DB.batch(queries);
  return { folderId: parentId, ownerAccount };
}

function toCubbyEntry(view: RootView, item: Item) {
  const name = entryName(view, item);
  if (item.kind === "folder") {
    return {
      name,
      kind: "folder",
      size: 0,
      modified: null,
      id: item.id,
    };
  }
  return {
    name,
    kind: "file",
    size: item.size,
    modified: item.updated,
    etag: item.sha || `${item.id}-${item.revision}`,
    id: item.id,
  };
}

// ---------- auth handlers ----------

async function handleApprove(r: Request, e: Env) {
  check(
    r.method === "POST" &&
      r.headers.get("Origin") === e.DRIVE_URL &&
      r.headers.get("X-Pageup-Drive") === "1",
    403,
    "Open Whagons Drive on the drive domain.",
  );
  const u = await session(r, e);
  const body = await input<LoginParams>(r, 8192);
  const valid = validateLoginParams(body);
  if (!valid) cubbyFail(400, "bad_request", "Invalid desktop sign-in request.");

  const code = random();
  const now = Date.now();
  await e.DB.batch([
    sql(e, "DELETE FROM tokens WHERE expires <= ?", now),
    sql(
      e,
      `INSERT INTO tokens(id, kind, account, data, created, expires)
       VALUES (?, 'cubby_handoff', ?, ?, ?, ?)`,
      await digest(code),
      u.id,
      JSON.stringify({ challenge: valid.challenge, email: u.email }),
      now,
      now + HANDOFF_TTL_MS,
    ),
  ]);

  const dest = new URL(valid.redirectUrl.toString());
  dest.searchParams.set("code", code);
  dest.searchParams.set("state", valid.state);
  return cubbyJson({ redirect: dest.toString() });
}

type TokenBody =
  | { grant_type: "authorization_code"; code: string; code_verifier: string }
  | { grant_type: "refresh_token"; refresh_token: string };

async function handleToken(r: Request, e: Env) {
  const body = await input<TokenBody>(r, 16384);
  const now = Date.now();

  if (body.grant_type === "authorization_code") {
    if (
      typeof body.code !== "string" ||
      typeof body.code_verifier !== "string" ||
      !body.code ||
      !body.code_verifier
    ) {
      cubbyFail(400, "invalid_grant", "Sign-in expired. Please try again.");
    }
    const row = await sql(
      e,
      `DELETE FROM tokens
       WHERE id = ? AND kind = 'cubby_handoff' AND expires > ?
       RETURNING account, data`,
      await digest(body.code),
      now,
    ).first<{ account: string; data: string }>();
    if (!row) {
      cubbyFail(400, "invalid_grant", "Sign-in expired. Please try again.");
    }
    const meta = JSON.parse(row.data) as { challenge: string; email: string };
    const computed = await pkceChallenge(body.code_verifier);
    if (!timingSafeEqual(computed, meta.challenge)) {
      cubbyFail(400, "invalid_grant", "Sign-in expired. Please try again.");
    }
    const acc = await sql(
      e,
      "SELECT id, email FROM accounts WHERE id = ? AND enabled = 1",
      row.account,
    ).first<{ id: string; email: string }>();
    if (!acc) {
      cubbyFail(
        403,
        "forbidden",
        "This account does not have access to Whagons Drive",
      );
    }

    const refreshToken = random();
    const accessToken = random();
    const refreshHash = await digest(refreshToken);
    const accessHash = await digest(accessToken);
    const client = (r.headers.get("User-Agent") || "").slice(0, 120);

    await e.DB.batch([
      sql(e, "DELETE FROM tokens WHERE expires <= ?", now),
      sql(
        e,
        `INSERT INTO tokens(id, kind, account, data, created, expires)
         VALUES (?, 'cubby_refresh', ?, ?, ?, ?)`,
        refreshHash,
        acc.id,
        JSON.stringify({ client }),
        now,
        now + REFRESH_TTL_MS,
      ),
      sql(
        e,
        `INSERT INTO tokens(id, kind, account, data, created, expires)
         VALUES (?, 'cubby_access', ?, ?, ?, ?)`,
        accessHash,
        acc.id,
        JSON.stringify({ refreshHash }),
        now,
        now + ACCESS_TTL_MS,
      ),
    ]);

    return cubbyJson(
      {
        access_token: accessToken,
        expires_in: Math.floor(ACCESS_TTL_MS / 1000),
        refresh_token: refreshToken,
        email: acc.email,
      },
      200,
      { "Cache-Control": "no-store" },
    );
  }

  if (body.grant_type === "refresh_token") {
    if (typeof body.refresh_token !== "string" || !body.refresh_token) {
      cubbyFail(401, "unauthorized", "Please sign in again");
    }
    const refreshHash = await digest(body.refresh_token);
    const row = await sql(
      e,
      `SELECT t.account, a.email, a.enabled
       FROM tokens t JOIN accounts a ON a.id = t.account
       WHERE t.id = ? AND t.kind = 'cubby_refresh' AND t.expires > ?`,
      refreshHash,
      now,
    ).first<{ account: string; email: string; enabled: number }>();

    if (!row || !row.enabled) {
      if (row) {
        await sql(
          e,
          "DELETE FROM tokens WHERE id = ? AND kind = 'cubby_refresh'",
          refreshHash,
        ).run();
      }
      cubbyFail(401, "unauthorized", "Please sign in again");
    }

    const accessToken = random();
    const accessHash = await digest(accessToken);
    await e.DB.batch([
      sql(
        e,
        "UPDATE tokens SET expires = ? WHERE id = ? AND kind = 'cubby_refresh'",
        now + REFRESH_TTL_MS,
        refreshHash,
      ),
      sql(
        e,
        `INSERT INTO tokens(id, kind, account, data, created, expires)
         VALUES (?, 'cubby_access', ?, ?, ?, ?)`,
        accessHash,
        row.account,
        JSON.stringify({ refreshHash }),
        now,
        now + ACCESS_TTL_MS,
      ),
    ]);

    return cubbyJson(
      {
        access_token: accessToken,
        expires_in: Math.floor(ACCESS_TTL_MS / 1000),
        email: row.email,
      },
      200,
      { "Cache-Control": "no-store" },
    );
  }

  cubbyFail(400, "bad_request", "Unsupported grant type");
}

async function handleLogout(r: Request, e: Env) {
  const bearer = bearerToken(r);
  let refresh = "";
  try {
    const body = await input<{ refresh_token?: string }>(r, 8192);
    if (typeof body.refresh_token === "string") refresh = body.refresh_token;
  } catch {
    // Body is optional when logging out with bearer token.
  }

  let ended = false;
  const refreshHashes = new Set<string>();
  if (refresh) refreshHashes.add(await digest(refresh));

  if (bearer) {
    const accessHash = await digest(bearer);
    const row = await sql(
      e,
      "DELETE FROM tokens WHERE id = ? AND kind = 'cubby_access' RETURNING data",
      accessHash,
    ).first<{ data: string }>();
    if (row) {
      ended = true;
      try {
        const parsed = JSON.parse(row.data) as { refreshHash?: string };
        if (parsed.refreshHash) refreshHashes.add(parsed.refreshHash);
      } catch {}
    }
  }

  for (const rh of refreshHashes) {
    const res = await sql(
      e,
      "DELETE FROM tokens WHERE id = ? AND kind = 'cubby_refresh'",
      rh,
    ).run();
    if (res.meta.changes) ended = true;
    await sql(
      e,
      "DELETE FROM tokens WHERE kind = 'cubby_access' AND data = ?",
      JSON.stringify({ refreshHash: rh }),
    ).run();
  }

  return cubbyJson({ ok: true, ended });
}

// ---------- API handlers ----------

async function apiMe(e: Env, u: Account) {
  const [archive, shared] = await Promise.all([
    sql(
      e,
      `SELECT id FROM items
       WHERE account = ? AND kind = 'folder' AND owner = 'system:pr-artifacts'
         AND trashed = 0 AND parent = ''`,
      u.id,
    ).first<{ id: string }>(),
    listSharedWithMe(e, u),
  ]);

  const roots = [{ id: "my-drive", name: "My Drive" }];
  if (shared.some((s) => s.item.kind === "file" || s.item.kind === "folder")) {
    roots.push({ id: "shared-with-me", name: "Shared with me" });
  }
  if (archive) roots.push({ id: "pr-artifacts", name: "PR Artifacts" });
  return cubbyJson({ email: u.email, roots });
}

async function apiList(e: Env, u: Account, url: URL) {
  const rootId = url.searchParams.get("root") || "";
  const rawPath = url.searchParams.get("path") || "";
  const view = await loadRoot(e, u, rootId);
  const path = cleanPath(rawPath);
  const resolved = resolvePath(view, path);
  if (!resolved || (resolved.kind === "item" && resolved.item.kind !== "folder")) {
    cubbyFail(404, "not_found", "This folder was not found");
  }
  const folderId = resolved.kind === "root" ? resolved.id : resolved.item.id;
  const entries = visibleChildren(view, folderId).map((i) => toCubbyEntry(view, i));
  return cubbyJson({ path, entries });
}

async function apiTree(e: Env, u: Account, url: URL) {
  const rootId = url.searchParams.get("root") || "";
  const view = await loadRoot(e, u, rootId);
  const entries: Array<{
    path: string;
    kind: "folder" | "file";
    size: number;
    modified: string | null;
    etag?: string;
    id: string;
  }> = [];

  const visited = new Set<string>();
  const stack: Array<{ folderId: string; prefix: string }> = [
    { folderId: view.rootParent, prefix: "" },
  ];

  while (stack.length) {
    const { folderId, prefix } = stack.pop()!;
    if (folderId && visited.has(folderId)) continue;
    if (folderId) visited.add(folderId);

    for (const item of visibleChildren(view, folderId)) {
      const name = entryName(view, item);
      const rel = prefix ? `${prefix}/${name}` : name;
      if (item.kind === "folder") {
        entries.push({
          path: rel,
          kind: "folder",
          size: 0,
          modified: null,
          id: item.id,
        });
        stack.push({ folderId: item.id, prefix: rel });
      } else {
        entries.push({
          path: rel,
          kind: "file",
          size: item.size,
          modified: item.updated,
          etag: item.sha || `${item.id}-${item.revision}`,
          id: item.id,
        });
      }
    }
  }

  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return cubbyJson({ root: rootId, entries });
}

async function findOwnedChild(
  e: Env,
  account: string,
  parentId: string,
  name: string,
  excludeArchiveRoot: boolean,
): Promise<Item | null> {
  return sql(
    e,
    excludeArchiveRoot
      ? `SELECT * FROM items
         WHERE account = ? AND parent = ? AND name = ? AND trashed = 0
           AND kind IN ('file', 'folder') AND owner != 'system:pr-artifacts'
         ORDER BY updated DESC, id ASC LIMIT 1`
      : `SELECT * FROM items
         WHERE account = ? AND parent = ? AND name = ? AND trashed = 0
           AND kind IN ('file', 'folder')
         ORDER BY updated DESC, id ASC LIMIT 1`,
    account,
    parentId,
    name,
  ).first<Item>();
}

async function resolveOwnedRootParent(
  e: Env,
  u: Account,
  rootId: string,
): Promise<{ rootParent: string; excludeArchiveAtRoot: boolean }> {
  if (rootId === "my-drive") {
    return { rootParent: "", excludeArchiveAtRoot: true };
  }
  if (rootId === "pr-artifacts") {
    const archive = await sql(
      e,
      `SELECT id FROM items
       WHERE account = ? AND kind = 'folder' AND owner = 'system:pr-artifacts'
         AND trashed = 0 AND parent = ''`,
      u.id,
    ).first<{ id: string }>();
    if (!archive) cubbyFail(404, "not_found", "That place was not found");
    return { rootParent: archive.id, excludeArchiveAtRoot: false };
  }
  cubbyFail(404, "not_found", "That place was not found");
}

async function ensureOwnedFolderPathFast(
  e: Env,
  u: Account,
  rootId: string,
  folderPath: string,
): Promise<{ folderId: string; ownerAccount: string }> {
  const { rootParent, excludeArchiveAtRoot } = await resolveOwnedRootParent(
    e,
    u,
    rootId,
  );
  if (!folderPath) return { folderId: rootParent, ownerAccount: u.id };
  let parentId = rootParent;
  const segments = folderPath.split("/");
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const existing = await findOwnedChild(
      e,
      u.id,
      parentId,
      seg,
      excludeArchiveAtRoot && parentId === "",
    );
    if (existing) {
      if (existing.kind !== "folder") {
        cubbyFail(409, "exists", `"${seg}" already exists`);
      }
      parentId = existing.id;
      continue;
    }
    const id = "d-" + uuid();
    const now = iso();
    await sql(
      e,
      `INSERT INTO items(id,account,owner,kind,parent,name,color,updated)
       VALUES (?,?,?,'folder',?,?,'blue',?)`,
      id,
      u.id,
      "cubby:" + u.id,
      parentId,
      seg,
      now,
    ).run();
    parentId = id;
  }
  return { folderId: parentId, ownerAccount: u.id };
}

async function apiMkdir(r: Request, e: Env, u: Account) {
  const body = await input<{ root: string; path: string }>(r, 16384);
  const rootId = body.root || "";
  const path = cleanItemPath(body.path || "");
  if (rootId === "my-drive" || rootId === "pr-artifacts") {
    const [parentPath, name] = splitParent(path);
    const { folderId: parentId } = await ensureOwnedFolderPathFast(
      e,
      u,
      rootId,
      parentPath,
    );
    const existing = await findOwnedChild(
      e,
      u.id,
      parentId,
      name,
      rootId === "my-drive" && parentId === "",
    );
    if (existing) {
      cubbyFail(409, "exists", `"${name}" already exists`);
    }
    await sql(
      e,
      `INSERT INTO items(id,account,owner,kind,parent,name,color,updated)
       VALUES (?,?,?,'folder',?,?,'blue',?)`,
      "d-" + uuid(),
      u.id,
      "cubby:" + u.id,
      parentId,
      name,
      iso(),
    ).run();
    return cubbyJson({ ok: true });
  }
  const view = await loadRoot(e, u, rootId);
  if (resolvePath(view, path)) {
    const [, name] = splitParent(path);
    cubbyFail(409, "exists", `"${name}" already exists`);
  }
  await ensureFolderPath(e, u, view, path);
  return cubbyJson({ ok: true });
}

async function apiMove(r: Request, e: Env, u: Account) {
  const body = await input<{ root: string; from: string; to: string }>(r, 16384);
  const view = await loadRoot(e, u, body.root || "");
  const from = cleanItemPath(body.from || "");
  const to = cleanItemPath(body.to || "");
  if (from === to) return cubbyJson({ ok: true });
  if (to.startsWith(from + "/")) {
    cubbyFail(400, "bad_path", "A folder cannot be moved into itself");
  }
  const src = resolvePath(view, from);
  if (!src || src.kind !== "item") {
    const [, name] = splitParent(from);
    cubbyFail(404, "not_found", `"${name}" was not found`);
  }
  if (view.rootId === "shared-with-me") {
    if (view.sharedRoots.has(src.item.id)) {
      cubbyFail(403, "forbidden", "Only the owner can rename or move a shared root item");
    }
    if (view.roleById.get(src.item.id) !== "editor") {
      cubbyFail(403, "forbidden", "This shared item is read-only");
    }
  }
  if (resolvePath(view, to)) {
    const [, name] = splitParent(to);
    cubbyFail(409, "exists", `"${name}" already exists`);
  }
  const [destParentPath, destName] = splitParent(to);
  const { folderId: destParentId, ownerAccount } = await ensureFolderPath(
    e,
    u,
    view,
    destParentPath,
  );
  if (view.rootId === "shared-with-me") {
    if (!destParentId || ownerAccount !== src.item.account) {
      cubbyFail(403, "forbidden", "Cannot move a shared item outside its shared folder");
    }
    if (view.roleById.get(destParentId) !== "editor") {
      cubbyFail(403, "forbidden", "Destination shared folder is read-only");
    }
  }
  const res = await sql(
    e,
    `UPDATE items
     SET parent = ?, name = ?, original = CASE WHEN kind = 'file' THEN ? ELSE original END, updated = ?
     WHERE id = ? AND account = ? AND trashed = 0`,
    destParentId,
    destName,
    destName,
    iso(),
    src.item.id,
    src.item.account,
  ).run();
  if (!res.meta.changes) {
    cubbyFail(409, "storage", "The item changed during the move");
  }
  return cubbyJson({ ok: true });
}

async function apiDelete(r: Request, e: Env, u: Account) {
  const body = await input<{ root: string; paths: string[] }>(r, 65536);
  if (!Array.isArray(body.paths) || body.paths.length > 2000) {
    cubbyFail(400, "bad_request", "Invalid delete request");
  }
  const view = await loadRoot(e, u, body.root || "");
  if (view.rootId === "shared-with-me") {
    cubbyFail(
      403,
      "forbidden",
      "Only the owner can delete shared items. Leave the share in Whagons Drive instead.",
    );
  }
  const orderedIds: string[] = [];
  const seen = new Set<string>();

  // Collect descendants post-order (children before parent folders) so D1's
  // empty_folder trigger succeeds cleanly on nested folders.
  const collect = (item: Item) => {
    if (seen.has(item.id)) return;
    seen.add(item.id);
    if (item.kind === "folder") {
      for (const child of view.byParent.get(item.id) || []) {
        collect(child);
      }
    }
    orderedIds.push(item.id);
  };

  for (const raw of body.paths) {
    const p = cleanItemPath(raw || "");
    const resolved = resolvePath(view, p);
    if (resolved && resolved.kind === "item") {
      collect(resolved.item);
    }
  }

  const now = iso();
  if (orderedIds.length) {
    // Batch in chunks of 100 statements to stay well within D1 batch limits.
    for (let i = 0; i < orderedIds.length; i += 100) {
      const slice = orderedIds.slice(i, i + 100);
      await e.DB.batch(
        slice.map((id) =>
          sql(
            e,
            `UPDATE items SET trashed = 1, shared = 0, alias = '', updated = ?
             WHERE id = ? AND account = ? AND trashed = 0`,
            now,
            id,
            u.id,
          ),
        ),
      );
    }
  }
  return cubbyJson({ ok: true, deleted: orderedIds.length });
}

async function apiDownload(r: Request, e: Env, u: Account) {
  const body = await input<{ root: string; path: string }>(r, 16384);
  const view = await loadRoot(e, u, body.root || "");
  const path = cleanItemPath(body.path || "");
  const resolved = resolvePath(view, path);
  if (!resolved || resolved.kind !== "item" || resolved.item.kind !== "file") {
    const [, name] = splitParent(path);
    cubbyFail(404, "not_found", `"${name}" was not found`);
  }

  const token = random();
  const now = Date.now();
  await e.DB.batch([
    sql(e, "DELETE FROM tokens WHERE expires <= ?", now),
    sql(
      e,
      `INSERT INTO tokens(id, kind, account, data, created, expires)
       VALUES (?, 'cubby_dl', ?, ?, ?, ?)`,
      await digest(token),
      u.id,
      JSON.stringify({ itemId: resolved.item.id }),
      now,
      now + TRANSFER_TTL_MS,
    ),
  ]);

  return cubbyJson({
    url: `${e.DRIVE_URL}/cubby/transfer/dl/${token}`,
    size: resolved.item.size,
  });
}

interface SingleUploadToken {
  targetAccount: string;
  parentId: string;
  name: string;
  size: number;
  existingId: string | null;
}

interface MultipartUploadToken {
  targetAccount: string;
  parentId: string;
  name: string;
  size: number;
  itemId: string;
  blob: string;
  uploadId: string;
  existingId: string | null;
  partSize: number;
}

async function apiUpload(r: Request, e: Env, u: Account) {
  const body = await input<{ root: string; path: string; size: number }>(
    r,
    16384,
  );
  if (
    typeof body.size !== "number" ||
    !Number.isSafeInteger(body.size) ||
    body.size < 0
  ) {
    cubbyFail(400, "bad_request", "Invalid file size");
  }
  if (body.size > MAX_DRIVE_FILE) {
    cubbyFail(413, "too_large", "This file is too large");
  }
  const rootId = body.root || "";
  const path = cleanItemPath(body.path || "");
  const [parentPath, name] = splitParent(path);

  let parentId: string;
  let targetAccount: string;
  let existingId: string | null = null;

  if (rootId === "my-drive" || rootId === "pr-artifacts") {
    const dest = await ensureOwnedFolderPathFast(e, u, rootId, parentPath);
    parentId = dest.folderId;
    targetAccount = dest.ownerAccount;
    const existing = await findOwnedChild(
      e,
      u.id,
      parentId,
      name,
      rootId === "my-drive" && parentId === "",
    );
    if (existing) {
      if (existing.kind === "folder") {
        cubbyFail(409, "exists", `"${name}" already exists`);
      }
      existingId = existing.id;
    }
  } else {
    const view = await loadRoot(e, u, rootId);
    const existing = resolvePath(view, path);
    if (
      existing &&
      existing.kind === "item" &&
      existing.item.kind === "folder"
    ) {
      cubbyFail(409, "exists", `"${name}" already exists`);
    }
    const existingItem =
      existing && existing.kind === "item" && existing.item.kind === "file"
        ? existing.item
        : null;
    existingId = existingItem ? existingItem.id : null;

    if (existingItem && view.rootId === "shared-with-me") {
      if (view.roleById.get(existingItem.id) !== "editor") {
        cubbyFail(403, "forbidden", "This shared file is read-only");
      }
      parentId = existingItem.parent;
      targetAccount = existingItem.account;
    } else {
      const dest = await ensureFolderPath(e, u, view, parentPath);
      if (view.rootId === "shared-with-me") {
        if (!dest.folderId || view.roleById.get(dest.folderId) !== "editor") {
          cubbyFail(403, "forbidden", "This shared folder is read-only");
        }
      }
      parentId = dest.folderId;
      targetAccount = dest.ownerAccount;
    }
  }
  const now = Date.now();

  if (body.size <= SINGLE_PUT_LIMIT) {
    const token = random();
    const meta: SingleUploadToken = {
      targetAccount,
      parentId,
      name,
      size: body.size,
      existingId,
    };
    await sql(
      e,
      `INSERT INTO tokens(id, kind, account, data, created, expires)
       VALUES (?, 'cubby_ul', ?, ?, ?, ?)`,
      await digest(token),
      u.id,
      JSON.stringify(meta),
      now,
      now + TRANSFER_TTL_MS,
    ).run();
    return cubbyJson({
      kind: "single",
      url: `${e.DRIVE_URL}/cubby/transfer/ul/${token}`,
    });
  }

  const parts = Math.ceil(body.size / PART_SIZE);
  if (parts > MAX_PARTS) {
    cubbyFail(413, "too_large", "This file is too large");
  }
  const itemId = existingId || "f-" + uuid();
  const ownerTag = targetAccount === u.id ? "cubby:" + u.id : "shared:" + u.id;
  const draft = entry(itemId, "file", name, targetAccount, ownerTag, parentId);
  const mp = await e.BUCKET.createMultipartUpload(draft.blob, {
    httpMetadata: { contentType: draft.type },
  });
  const token = random();
  const meta: MultipartUploadToken = {
    targetAccount,
    parentId,
    name,
    size: body.size,
    itemId,
    blob: draft.blob,
    uploadId: mp.uploadId,
    existingId,
    partSize: PART_SIZE,
  };
  await sql(
    e,
    `INSERT INTO tokens(id, kind, account, data, created, expires)
     VALUES (?, 'cubby_mp', ?, ?, ?, ?)`,
    await digest(token),
    u.id,
    JSON.stringify(meta),
    now,
    now + MULTIPART_TTL_MS,
  ).run();

  const part_urls = Array.from(
    { length: parts },
    (_, i) => `${e.DRIVE_URL}/cubby/transfer/part/${token}/${i + 1}`,
  );
  return cubbyJson({
    kind: "multipart",
    upload_id: token,
    part_size: PART_SIZE,
    part_urls,
  });
}

async function apiUploadComplete(
  r: Request,
  e: Env,
  u: Account,
  ctx?: ExecutionContext,
) {
  const body = await input<{
    root: string;
    path: string;
    upload_id: string;
    parts: Array<{ number: number; etag: string }>;
  }>(r, 256 << 10);
  if (
    typeof body.upload_id !== "string" ||
    !Array.isArray(body.parts) ||
    !body.parts.length
  ) {
    cubbyFail(400, "bad_request", "Upload parts are incomplete");
  }
  const tokenHash = await digest(body.upload_id);
  const row = await sql(
    e,
    `SELECT data FROM tokens
     WHERE id = ? AND kind = 'cubby_mp' AND account = ? AND expires > ?`,
    tokenHash,
    u.id,
    Date.now(),
  ).first<{ data: string }>();
  if (!row) cubbyFail(404, "not_found", "Upload session expired or not found");

  const meta = JSON.parse(row.data) as MultipartUploadToken;
  const count = Math.ceil(meta.size / meta.partSize);
  const sorted = [...body.parts].sort((a, b) => a.number - b.number);
  const contiguous =
    sorted.length === count &&
    sorted.every(
      (p, i) => p.number === i + 1 && typeof p.etag === "string" && p.etag,
    );
  if (!contiguous) {
    cubbyFail(400, "bad_request", "Upload parts are incomplete");
  }

  const mp = e.BUCKET.resumeMultipartUpload(meta.blob, meta.uploadId);
  const obj = await mp.complete(
    sorted.map((p) => ({ partNumber: p.number, etag: p.etag })),
  );
  if (obj.size !== meta.size) {
    cubbyFail(409, "storage", "Incomplete file upload");
  }

  const targetAccount = meta.targetAccount || u.id;
  if (targetAccount !== u.id) {
    const checkId = meta.existingId || meta.parentId;
    await authorizeItem(e, u, checkId, "editor").catch(() => {
      cubbyFail(403, "forbidden", "Write access to this shared item was revoked");
    });
  }
  // Re-check for an existing file at the destination so overwrites stay atomic
  // and preserve share links & item IDs.
  const old = meta.existingId
    ? await sql(
        e,
        "SELECT * FROM items WHERE id = ? AND account = ? AND kind = 'file' AND trashed = 0",
        meta.existingId,
        targetAccount,
      ).first<Item>()
    : await sql(
        e,
        `SELECT * FROM items
         WHERE account = ? AND parent = ? AND name = ? AND kind = 'file' AND trashed = 0
         ORDER BY updated DESC, id ASC LIMIT 1`,
        targetAccount,
        meta.parentId,
        meta.name,
      ).first<Item>();

  const item = entry(
    old ? old.id : meta.itemId,
    "file",
    meta.name,
    targetAccount,
    targetAccount === u.id ? "cubby:" + u.id : "shared:" + u.id,
    meta.parentId,
  );
  item.blob = meta.blob;
  item.size = obj.size;
  item.updated = iso();

  const saved = await publish(e, item, old || undefined);
  if (old) {
    await Promise.all([
      e.BUCKET.delete(old.blob),
      e.BUCKET.delete(thumbKey(old.blob)),
    ]).catch(() => {});
  }
  await sql(
    e,
    "DELETE FROM tokens WHERE id = ? AND kind = 'cubby_mp' AND account = ?",
    tokenHash,
    u.id,
  ).run();
  warmThumb(e, saved, ctx);
  return cubbyJson({ ok: true });
}

async function apiUploadAbort(r: Request, e: Env, u: Account) {
  const body = await input<{
    root: string;
    path: string;
    upload_id: string;
  }>(r, 16384);
  if (typeof body.upload_id !== "string" || !body.upload_id) {
    cubbyFail(400, "bad_request", "Missing upload_id");
  }
  const tokenHash = await digest(body.upload_id);
  const row = await sql(
    e,
    `DELETE FROM tokens
     WHERE id = ? AND kind = 'cubby_mp' AND account = ?
     RETURNING data`,
    tokenHash,
    u.id,
  ).first<{ data: string }>();
  if (row) {
    const meta = JSON.parse(row.data) as MultipartUploadToken;
    await e.BUCKET.resumeMultipartUpload(meta.blob, meta.uploadId)
      .abort()
      .catch(() => {});
  }
  return cubbyJson({ ok: true });
}

// ---------- transfer handlers (signed token URLs, no Bearer header) ----------

async function handleTransfer(
  r: Request,
  e: Env,
  subpath: string,
  ctx?: ExecutionContext,
) {
  const now = Date.now();
  if (subpath.startsWith("dl/") && (r.method === "GET" || r.method === "HEAD")) {
    const token = subpath.slice(3);
    const row = await sql(
      e,
      `SELECT t.account, a.email, t.created, t.data
       FROM tokens t JOIN accounts a ON a.id = t.account
       WHERE t.id = ? AND t.kind = 'cubby_dl' AND t.expires > ? AND a.enabled = 1`,
      await digest(token),
      now,
    ).first<{ account: string; email: string; created: number; data: string }>();
    if (!row) cubbyFail(404, "not_found", "Download link expired");
    const { itemId } = JSON.parse(row.data) as { itemId: string };
    const { item } = await authorizeItem(
      e,
      { id: row.account, email: row.email, created: row.created },
      itemId,
      "viewer",
    ).catch(() => cubbyFail(404, "not_found", "File no longer accessible"));
    if (item.kind !== "file" || item.trashed) {
      cubbyFail(404, "not_found", "File no longer accessible");
    }
    return content(r, e, item, true);
  }

  if (subpath.startsWith("ul/") && r.method === "PUT") {
    const token = subpath.slice(3);
    const tokenHash = await digest(token);
    const row = await sql(
      e,
      `SELECT t.account, a.email, t.created, t.data
       FROM tokens t JOIN accounts a ON a.id = t.account
       WHERE t.id = ? AND t.kind = 'cubby_ul' AND t.expires > ? AND a.enabled = 1`,
      tokenHash,
      now,
    ).first<{ account: string; email: string; created: number; data: string }>();
    if (!row) cubbyFail(404, "not_found", "Upload link expired");
    const meta = JSON.parse(row.data) as SingleUploadToken;
    const targetAccount = meta.targetAccount || row.account;
    if (targetAccount !== row.account) {
      const checkId = meta.existingId || meta.parentId;
      await authorizeItem(
        e,
        { id: row.account, email: row.email, created: row.created },
        checkId,
        "editor",
      ).catch(() => cubbyFail(403, "forbidden", "Write access was revoked"));
    }
    const old = meta.existingId
      ? await sql(
          e,
          "SELECT * FROM items WHERE id = ? AND account = ? AND kind = 'file' AND trashed = 0",
          meta.existingId,
          targetAccount,
        ).first<Item>()
      : await sql(
          e,
          `SELECT * FROM items
           WHERE account = ? AND parent = ? AND name = ? AND kind = 'file' AND trashed = 0
           ORDER BY updated DESC, id ASC LIMIT 1`,
          targetAccount,
          meta.parentId,
          meta.name,
        ).first<Item>();

    const item = entry(
      old ? old.id : "f-" + uuid(),
      "file",
      meta.name,
      targetAccount,
      targetAccount === row.account ? "cubby:" + row.account : "shared:" + row.account,
      meta.parentId,
    );
    const rawLen = r.headers.get("Content-Length");
    let saved: Item;
    if (
      meta.size > 0 &&
      r.body &&
      rawLen != null &&
      /^\d+$/.test(rawLen.trim()) &&
      Number(rawLen) === meta.size
    ) {
      saved = await storeStream(e, item, r.body, meta.size, old || undefined).catch(
        () => cubbyFail(400, "bad_request", "Uploaded size did not match expected size"),
      );
    } else {
      const body = await bytes(r, SINGLE_PUT_LIMIT);
      if (body.length !== meta.size) {
        cubbyFail(400, "bad_request", "Uploaded size did not match expected size");
      }
      item.sha = await digest(body);
      saved = await store(e, item, body, old || undefined);
    }
    await sql(
      e,
      "DELETE FROM tokens WHERE id = ? AND kind = 'cubby_ul'",
      tokenHash,
    ).run();
    warmThumb(e, saved, ctx);
    return new Response(null, {
      status: 200,
      headers: { ETag: `"${saved.sha}"` },
    });
  }

  if (subpath.startsWith("part/") && r.method === "PUT") {
    const rest = subpath.slice(5);
    const slash = rest.lastIndexOf("/");
    if (slash <= 0) cubbyFail(404, "not_found", "Invalid part path");
    const token = rest.slice(0, slash);
    const partNumber = Number(rest.slice(slash + 1));
    const row = await sql(
      e,
      `SELECT t.account, t.data
       FROM tokens t JOIN accounts a ON a.id = t.account
       WHERE t.id = ? AND t.kind = 'cubby_mp' AND t.expires > ? AND a.enabled = 1`,
      await digest(token),
      now,
    ).first<{ account: string; data: string }>();
    if (!row) cubbyFail(404, "not_found", "Upload session expired");
    const meta = JSON.parse(row.data) as MultipartUploadToken;
    const count = Math.ceil(meta.size / meta.partSize);
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > count || !r.body) {
      cubbyFail(400, "bad_request", "Invalid upload part");
    }
    const expected = Math.min(
      meta.partSize,
      meta.size - (partNumber - 1) * meta.partSize,
    );
    const contentLength = Number(r.headers.get("Content-Length"));
    if (contentLength !== expected) {
      cubbyFail(400, "bad_request", "Incomplete upload part");
    }
    const mp = e.BUCKET.resumeMultipartUpload(meta.blob, meta.uploadId);
    const part = await mp.uploadPart(partNumber, r.body);
    return new Response(null, {
      status: 200,
      headers: { ETag: part.etag },
    });
  }

  cubbyFail(404, "not_found", "Not found");
}

// ---------- main router ----------

export async function cubby(
  r: Request,
  e: Env,
  url: URL,
  ctx?: ExecutionContext,
): Promise<Response> {
  const path = url.pathname.slice("/cubby".length) || "/";
  try {
    if (path === "/api/health" && (r.method === "GET" || r.method === "HEAD")) {
      return new Response("ok", {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }

    if (path === "/auth/login" && (r.method === "GET" || r.method === "HEAD")) {
      const valid = validateLoginParams({
        app_redirect: url.searchParams.get("app_redirect") || "",
        state: url.searchParams.get("state") || "",
        code_challenge: url.searchParams.get("code_challenge") || "",
        code_challenge_method:
          url.searchParams.get("code_challenge_method") || undefined,
      });
      if (!valid) {
        return resultHtml(
          400,
          "That link doesn't work",
          "Open Whagons Drive Desktop and click Sign in again.",
        );
      }
      const asset = new URL("/index.html", e.DRIVE_URL);
      return e.ASSETS.fetch(new Request(asset.toString(), { method: r.method }));
    }

    if (path === "/auth/result" && (r.method === "GET" || r.method === "HEAD")) {
      const why = url.searchParams.get("why") || "";
      switch (why) {
        case "ok":
          return resultHtml(
            200,
            "You're signed in",
            "You can close this tab and go back to Whagons Drive Desktop.",
          );
        case "denied":
          return resultHtml(
            200,
            "This account isn't invited",
            "Only approved Whagons Drive accounts can sign in.",
          );
        case "cancelled":
          return resultHtml(
            200,
            "Sign-in was cancelled",
            "Nothing happened. Go back to the desktop app to try again.",
          );
        case "expired":
          return resultHtml(
            200,
            "Sign-in took too long",
            "That sign-in link expired. Go back to the desktop app and try again.",
          );
        default:
          return resultHtml(
            200,
            "Sign-in didn't finish",
            "Something went wrong. Go back to the desktop app and try again.",
          );
      }
    }

    if (path === "/auth/approve" && r.method === "POST") {
      return await handleApprove(r, e);
    }
    if (path === "/auth/token" && r.method === "POST") {
      return await handleToken(r, e);
    }
    if (path === "/auth/logout" && r.method === "POST") {
      return await handleLogout(r, e);
    }

    if (path.startsWith("/transfer/")) {
      return await handleTransfer(r, e, path.slice("/transfer/".length), ctx);
    }

    if (path.startsWith("/api/")) {
      const u = await cubbyUser(r, e);
      if (path === "/api/me" && r.method === "GET") return await apiMe(e, u);
      if (path === "/api/list" && r.method === "GET") {
        return await apiList(e, u, url);
      }
      if (path === "/api/tree" && r.method === "GET") {
        return await apiTree(e, u, url);
      }
      if (path === "/api/mkdir" && r.method === "POST") {
        return await apiMkdir(r, e, u);
      }
      if (path === "/api/move" && r.method === "POST") {
        return await apiMove(r, e, u);
      }
      if (path === "/api/delete" && r.method === "POST") {
        return await apiDelete(r, e, u);
      }
      if (path === "/api/download" && r.method === "POST") {
        return await apiDownload(r, e, u);
      }
      if (path === "/api/upload" && r.method === "POST") {
        return await apiUpload(r, e, u);
      }
      if (path === "/api/upload/complete" && r.method === "POST") {
        return await apiUploadComplete(r, e, u, ctx);
      }
      if (path === "/api/upload/abort" && r.method === "POST") {
        return await apiUploadAbort(r, e, u);
      }
    }

    cubbyFail(404, "not_found", "Not found");
  } catch (err) {
    if (err instanceof CubbyError) {
      return cubbyJson({ code: err.code, message: err.message }, err.status);
    }
    throw err;
  }
}
