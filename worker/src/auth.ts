import { createRemoteJWKSet, jwtVerify } from "jose";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import {
  type Env,
  type Account,
  check,
  sql,
  all,
  encode,
  decode,
  digest,
  random,
  input,
  iso,
  json,
  ok,
  HttpError,
} from "./core";

const firebaseKeys = createRemoteJWKSet(
  new URL(
    "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com",
  ),
);
const denied =
  "Sign-in failed. Try an approved Google account or a saved passkey.";
export type VerifyGoogle = (
  token: string,
) => Promise<{ email: string; sub: string }>;
export const googleIdentity: VerifyGoogle = async (token) => {
  const { payload: p } = await jwtVerify(token, firebaseKeys, {
    issuer: "https://securetoken.google.com/whagons-5",
    audience: "whagons-5",
    algorithms: ["RS256"],
    requiredClaims: ["auth_time", "sub", "exp", "iat"],
  });
  const age = Date.now() / 1000 - Number(p.auth_time);
  check(
    p.sub &&
      typeof p.email === "string" &&
      p.email_verified === true &&
      (p.firebase as { sign_in_provider: string })?.sign_in_provider ===
        "google.com" &&
      age >= -60 &&
      age <= 600,
    403,
    denied,
  );
  return { email: p.email.toLowerCase(), sub: p.sub };
};
const cookieName = (e: Env, key: string) =>
  (e.DRIVE_URL.startsWith("https:") ? "__Host-" : "") + key;
const cookie = (e: Env, key: string, v: string, seconds: number) => ({
  "Set-Cookie":
    cookieName(e, key) +
    "=" +
    v +
    "; Path=/; Max-Age=" +
    seconds +
    "; HttpOnly; SameSite=Strict" +
    (e.DRIVE_URL.startsWith("https:") ? "; Secure" : ""),
});
function readCookie(r: Request, e: Env, key: string) {
  const prefix = cookieName(e, key) + "=";
  return (
    (r.headers.get("Cookie") || "")
      .split(";")
      .map((x) => x.trim())
      .find((x) => x.startsWith(prefix))
      ?.slice(prefix.length) || ""
  );
}
export function sessionCookie(r: Request, e: Env) {
  return readCookie(r, e, "pageup");
}
export async function session(r: Request, e: Env): Promise<Account> {
  const id = sessionCookie(r, e);
  check(id, 401, "Sign in to view your drive.");
  const account = await sql(
    e,
    "SELECT a.id,a.email,t.created FROM tokens t JOIN accounts a ON a.id=t.account WHERE t.id=? AND t.kind='session' AND t.expires>? AND a.enabled=1",
    await digest(id),
    Date.now(),
  ).first<Account>();
  check(account, 401, "Sign in to view your drive.");
  return account;
}
function fresh(account: Account) {
  check(
    account.created > Date.now() - 600000,
    403,
    "Sign in again to manage passkeys.",
  );
}
async function login(r: Request, e: Env, account: string) {
  const id = random(),
    age = 7 * 86400;
  await e.DB.batch([
    sql(
      e,
      "DELETE FROM tokens WHERE expires<=? OR (kind='session' AND id=?)",
      Date.now(),
      await digest(readCookie(r, e, "pageup")),
    ),
    sql(
      e,
      "INSERT INTO tokens(id,kind,account,created,expires) VALUES (?,'session',?,?,?)",
      await digest(id),
      account,
      Date.now(),
      Date.now() + age * 1000,
    ),
  ]);
  return json({ ok: true }, 200, cookie(e, "pageup", id, age));
}
export async function keys(e: Env, id: string) {
  return all<{ id: string; created: string }>(
    e,
    "SELECT id,created,last_used FROM passkeys WHERE account=? ORDER BY created",
    id,
  );
}
export async function auth(
  r: Request,
  e: Env,
  path: string,
  verify: VerifyGoogle,
) {
  const origin = e.DRIVE_URL,
    rpID = new URL(origin).hostname;
  if (path === "/auth/google") {
    const body = await input<{ token: string }>(r);
    check(
      typeof body.token === "string" && body.token.length < 16384,
      403,
      denied,
    );
    const user = await verify(body.token).catch(() => null);
    check(user?.sub && user.email, 403, denied);
    const id = await digest("pageup-account-v1:" + user.sub);
    check(
      await sql(
        e,
        "SELECT id FROM accounts WHERE id=? AND email=? AND enabled=1",
        id,
        user.email,
      ).first(),
      403,
      denied,
    );
    return login(r, e, id);
  }
  if (path === "/auth/logout") {
    await sql(
      e,
      "DELETE FROM tokens WHERE kind='session' AND id=?",
      await digest(readCookie(r, e, "pageup")),
    ).run();
    return ok({
      ...cookie(e, "pageup", "", 0),
      "Clear-Site-Data": '"cache"',
    });
  }
  if (path === "/auth/remove") {
    const u = await session(r, e);
    fresh(u);
    const { id } = await input<{ id: string }>(r);
    check(typeof id === "string");
    await e.DB.batch([
      sql(e, "DELETE FROM passkeys WHERE id=? AND account=?", id, u.id),
      sql(
        e,
        "DELETE FROM tokens WHERE account=? AND kind='session' AND id<>?",
        u.id,
        await digest(readCookie(r, e, "pageup")),
      ),
    ]);
    return ok();
  }
  const parts = /^\/auth\/(register|login)\/(options|finish)$/.exec(path);
  check(parts, 404, "Not found.");
  const kind = parts[1],
    u = kind === "register" ? await session(r, e) : null;
  if (u) fresh(u);
  if (parts[2] === "options") {
    const saved = u ? await keys(e, u.id) : [];
    check(
      saved.length < 12,
      400,
      "Remove an old passkey before adding another.",
    );
    const options = u
      ? await generateRegistrationOptions({
          rpID,
          rpName: "Whagons Drive",
          userID: new TextEncoder().encode(u.id),
          userName: u.email,
          userDisplayName: u.email,
          excludeCredentials: saved.map((k) => ({ id: k.id })),
          authenticatorSelection: {
            residentKey: "required",
            userVerification: "required",
          },
        })
      : await generateAuthenticationOptions({
          rpID,
          userVerification: "required",
        });
    const id = random();
    await e.DB.batch([
      sql(e, "DELETE FROM tokens WHERE expires<=?", Date.now()),
      sql(
        e,
        "INSERT INTO tokens(id,kind,account,data,created,expires) VALUES (?,?,?,?,?,?)",
        await digest(id),
        kind,
        u?.id || "",
        options.challenge,
        Date.now(),
        Date.now() + 180000,
      ),
    ]);
    return json({ publicKey: options }, 200, cookie(e, "ceremony", id, 180));
  }
  const response = await input<
    AuthenticationResponseJSON | RegistrationResponseJSON
  >(r);
  const token = await sql(
    e,
    "DELETE FROM tokens WHERE id=? AND kind=? AND account=? AND expires>? RETURNING data",
    await digest(readCookie(r, e, "ceremony")),
    kind,
    u?.id || "",
    Date.now(),
  ).first<{ data: string }>();
  check(token && typeof response.id === "string", 403, denied);
  const expected = {
    expectedRPID: rpID,
    expectedOrigin: origin,
    expectedChallenge: token.data,
    requireUserVerification: true,
  };
  if (u) {
    const result = await verifyRegistrationResponse({
      ...expected,
      response: response as RegistrationResponseJSON,
    }).catch(() => null);
    check(result?.verified && result.registrationInfo, 403, denied);
    const cred = result.registrationInfo.credential;
    const inserted = await sql(
      e,
      "INSERT OR IGNORE INTO passkeys(id,account,credential,created,counter) SELECT ?,?,?,?,? WHERE (SELECT COUNT(*) FROM passkeys WHERE account=?)<12",
      cred.id,
      u.id,
      encode(cred.publicKey),
      iso(),
      cred.counter,
      u.id,
    ).run();
    check(
      inserted.meta.changes,
      409,
      "That passkey is already registered or the account is full.",
    );
    return ok();
  }
  const row = await sql(
    e,
    "SELECT p.account,p.credential,p.counter FROM passkeys p JOIN accounts a ON p.account=a.id WHERE p.id=? AND a.enabled=1",
    response.id,
  ).first<{ account: string; credential: string; counter: number }>();
  const assertion = response as AuthenticationResponseJSON;
  check(
    row &&
      assertion.response?.userHandle ===
        encode(new TextEncoder().encode(row.account)),
    403,
    denied,
  );
  const result = await verifyAuthenticationResponse({
    ...expected,
    response: assertion,
    credential: {
      id: assertion.id,
      publicKey: decode(row.credential),
      counter: row.counter,
    },
  }).catch(() => null);
  check(result?.verified, 403, denied);
  const update = await sql(
    e,
    "UPDATE passkeys SET counter=?,last_used=? WHERE id=? AND account=? AND counter=?",
    result.authenticationInfo.newCounter,
    iso(),
    response.id,
    row.account,
    row.counter,
  ).run();
  if (!update.meta.changes) throw new HttpError(403, denied);
  return login(r, e, row.account);
}
