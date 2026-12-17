import {
  type Env,
  type Device,
  type Account,
  all,
  check,
  sql,
  uuid,
  uuidPattern,
  digest,
  input,
  iso,
  json,
  ok,
  encode,
  decode,
  label,
  found,
  HttpError,
  parse,
} from "./core";

type DeviceRequest = {
  name: string;
  public_key: string;
  role?: Device["role"];
};
async function device(d: DeviceRequest) {
  check(
    label(d.name) &&
      d.name.trim().length <= 80 &&
      typeof d.public_key === "string",
    400,
    "A device name and public key are required.",
  );
  const pub = decode(d.public_key);
  check(pub.length === 32, 400, "Invalid public key.");
  return {
    id: (await digest(pub)).slice(0, 16),
    name: d.name.trim(),
    public_key: encode(pub),
  };
}

export async function pairing(r: Request, e: Env, path: string) {
  if (path === "/api/auth/device/start" && r.method === "POST") {
    const d = await device(await input<DeviceRequest>(r, 8192));
    const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
    const s = Array.from(
      crypto.getRandomValues(new Uint8Array(8)),
      (n) => alphabet[n % 32],
    ).join("");
    const code = s.slice(0, 4) + "-" + s.slice(4),
      id = uuid(),
      expires = Date.now() + 600000;
    const [, res] = await e.DB.batch([
      sql(e, "DELETE FROM pairing WHERE expires<?", Date.now()),
      sql(
        e,
        `INSERT INTO pairing(id,code,name,public_key,expires) SELECT ?,?,?,?,? WHERE (SELECT COUNT(*) FROM pairing)<500`,
        id,
        code,
        d.name,
        d.public_key,
        expires,
      ),
    ]);
    check(res.meta.changes, 429, "Try again later.");
    const uri = e.DRIVE_URL + "/auth",
      link = uri + "?code=" + code;
    return json(
      {
        id,
        user_code: code,
        verification_uri: uri,
        verification_url: link,
        verification_url_complete: link,
        expires_at: new Date(expires).toISOString(),
        interval_seconds: 2,
      },
      201,
    );
  }
  const id = path.slice("/api/auth/device/".length);
  check(r.method === "GET" && uuidPattern.test(id), 404, "Not found.");
  return json(
    (await sql(
      e,
      "SELECT status,email FROM pairing WHERE id=? AND expires>?",
      id,
      Date.now(),
    ).first()) || { status: "expired" },
  );
}
export async function connectDevice(r: Request, e: Env, u: Account) {
  const { code, confirm } = await input<{ code: string; confirm?: string }>(r);
  check(typeof code === "string");
  const normalized = code
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/^(.{4})(.{4})$/, "$1-$2");
  const f = await sql(
    e,
    "SELECT id,name,public_key FROM pairing WHERE code=? AND status='pending' AND expires>?",
    normalized,
    Date.now(),
  ).first<{ id: string; name: string; public_key: string }>();
  check(f, 400, "That device code expired or was already used.");
  const d = await device(f);
  if (!confirm) return json({ key: d.id, code: normalized, name: d.name });
  check(confirm === d.id, 400, "Device changed. Try again.");
  const [, result] = await e.DB.batch([
    sql(
      e,
      `INSERT OR IGNORE INTO devices(id,name,public_key,role,account,created_at)
    SELECT ?,?,?,'upload',?,? WHERE EXISTS(SELECT 1 FROM pairing WHERE id=? AND status='pending' AND expires>?)`,
      d.id,
      d.name,
      d.public_key,
      u.id,
      iso(),
      f.id,
      Date.now(),
    ),
    sql(
      e,
      `UPDATE pairing SET status='approved',email=? WHERE id=? AND status='pending' AND expires>? AND EXISTS(SELECT 1 FROM devices WHERE id=? AND account=? AND public_key=?)`,
      u.email,
      f.id,
      Date.now(),
      d.id,
      u.id,
      d.public_key,
    ),
  ]);
  check(
    result.meta.changes === 1,
    409,
    "This device is already assigned to another account or its code expired.",
  );
  return ok();
}
export async function signed(r: Request, e: Env, hash: string) {
  const get = (k: string) => r.headers.get("X-Pageup-" + k) || "";
  const nonce = get("Nonce"),
    id = get("Key"),
    timestamp = get("Timestamp"),
    sig = get("Signature");
  const fail = "Authentication failed.";
  check(
    uuidPattern.test(nonce) &&
      /^[0-9a-f]{16}$/.test(id) &&
      /^\d+$/.test(timestamp) &&
      Math.abs(Date.now() / 1000 - Number(timestamp)) < 300 &&
      sig,
    401,
    fail,
  );
  const key = await sql(
    e,
    `SELECT * FROM devices WHERE id=? AND (account='' OR EXISTS(SELECT 1 FROM accounts WHERE id=devices.account AND enabled=1))`,
    id,
  ).first<Device>();
  check(key, 401, fail);
  const pub = await crypto.subtle.importKey(
    "raw",
    decode(key.public_key),
    "Ed25519",
    false,
    ["verify"],
  );
  const canonical = [
    "pageup-signature-v1",
    r.method,
    new URL(r.url).pathname,
    timestamp,
    nonce,
    hash,
  ].join("\n");
  check(
    await crypto.subtle.verify(
      "Ed25519",
      pub,
      decode(sig),
      new TextEncoder().encode(canonical),
    ),
    401,
    fail,
  );
  const [, n] = await e.DB.batch([
    sql(e, "DELETE FROM tokens WHERE expires<=?", Date.now()),
    sql(
      e,
      "INSERT OR IGNORE INTO tokens (id,kind,account,created,expires) VALUES (?,'nonce',?,?,?)",
      id + ":" + nonce,
      key.account,
      Date.now(),
      Date.now() + 600000,
    ),
  ]);
  check(n.meta.changes, 401, fail);
  return { key, nonce };
}
export async function manageKeys(
  r: Request,
  e: Env,
  path: string,
  key: Device,
  body: Uint8Array,
) {
  const publicKey = ({ account, ...d }: Device) => d;
  if (path === "/api/whoami" && r.method === "GET")
    return json({ key: publicKey(key) });
  check(key.role === "admin", 403, "An administrator key is required.");
  if (path === "/api/keys") {
    if (r.method === "GET")
      return json({
        keys: (
          await all<Device>(e, "SELECT * FROM devices ORDER BY created_at")
        ).map(publicKey),
      });
    if (r.method === "POST") {
      const req = parse<DeviceRequest>(body),
        d = await device(req),
        role = req.role || "upload";
      check(role === "admin" || role === "upload");
      const added = await sql(
        e,
        "INSERT OR IGNORE INTO devices (id,name,public_key,role,created_at) VALUES (?,?,?,?,?)",
        d.id,
        d.name,
        d.public_key,
        role,
        iso(),
      ).run();
      const existing = found(
        await sql(e, "SELECT * FROM devices WHERE id=?", d.id).first<Device>(),
      );
      return json(publicKey(existing), added.meta.changes ? 201 : 200);
    }
  }
  if (r.method === "DELETE" && path.startsWith("/api/keys/")) {
    const id = path.slice("/api/keys/".length);
    const deleted = await sql(
      e,
      `DELETE FROM devices WHERE id=? AND (role!='admin' OR (SELECT COUNT(*) FROM devices WHERE role='admin')>1) RETURNING *`,
      id,
    ).first<Device>();
    check(deleted, 409, "Unknown device or last administrator.");
    return json(publicKey(deleted));
  }
  throw new HttpError(404, "Not found.");
}
