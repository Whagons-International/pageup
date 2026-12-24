import { type Env, HttpError, check, found, json, redirect } from "./core";
import { drive, policy } from "./drive";
import { googleIdentity, type VerifyGoogle } from "./auth";
import { cli } from "./cli";
import { publicContent } from "./content";

async function route(
  r: Request,
  e: Env,
  url: URL,
  verify: VerifyGoogle,
  ctx?: ExecutionContext,
) {
  const path = url.pathname,
    read = r.method === "GET" || r.method === "HEAD";
  if (url.origin === e.DRIVE_URL) return drive(r, e, url, verify, ctx);
  if (url.origin !== e.PUBLIC_URL) {
    const suffix = "." + e.SITE_DOMAIN;
    check(
      read && e.SITE_DOMAIN && url.hostname.endsWith(suffix),
      404,
      "Not found.",
    );
    const label = url.hostname.slice(0, -suffix.length);
    check(/^[a-z0-9-]{1,63}$/.test(label), 404, "Not found.");
    return publicContent(r, e, label);
  }
  if (path.startsWith("/api/")) return cli(r, e, path, ctx);
  check(read, 405, "Method not allowed.");
  if (path === "/health") return json({ status: "ok", version: "worker-v1" });
  if (path === "/") return redirect(e.DRIVE_URL + "/");
  if (path === "/auth") return redirect(e.DRIVE_URL + "/auth" + url.search);
  if (path === "/robots.txt")
    return new Response("User-agent: *\nDisallow: /\n");
  if (path === "/favicon.svg" || path === "/favicon.ico")
    return e.ASSETS.fetch(new URL("/logo.svg", e.DRIVE_URL).toString());
  if (
    /^\/downloads\/pageup-(?:(?:darwin|linux)-(?:amd64|arm64)|windows-(?:amd64|arm64)\.exe)$/.test(
      path,
    ) ||
    path === "/install.sh" ||
    path === "/install.ps1"
  ) {
    const asset = found(await e.BUCKET.get("cli" + path));
    return new Response(read && r.method === "GET" ? asset.body : null, {
      headers: {
        "Content-Type": path.startsWith("/downloads/")
          ? "application/octet-stream"
          : "text/plain; charset=utf-8",
        "Content-Length": String(asset.size),
      },
    });
  }
  return publicContent(r, e);
}
function failure(err: unknown) {
  if (err instanceof HttpError) return json({ error: err.message }, err.status);
  const message = String(err);
  for (const [match, text] of [
    ["invalid folder", "Choose an existing folder."],
    ["folder loop", "A folder cannot contain itself."],
    ["folder has contents", "Move the contents out of this folder first."],
    ["UNIQUE constraint failed: items.alias", "That subdomain is in use."],
  ])
    if (message.includes(match)) return json({ error: text }, 409);
  // Do not log names, object keys, authorization data or signed request paths.
  console.error(
    "Whagons Drive operation failed",
    err instanceof Error ? err.name : "unknown",
  );
  return json(
    { error: "Could not complete that operation. Please retry." },
    500,
  );
}
export async function handle(
  r: Request,
  e: Env,
  verify: VerifyGoogle = googleIdentity,
  ctx?: ExecutionContext,
) {
  const url = new URL(r.url);
  const raw = await route(r, e, url, verify, ctx).catch(failure);
  const h = new Headers(raw.headers);
  if (!h.has("Cache-Control"))
    h.set("Cache-Control", "private, no-store, no-transform");
  h.set("X-Robots-Tag", "noindex, nofollow, noarchive");
  h.set("X-Content-Type-Options", "nosniff");
  h.set("Referrer-Policy", "no-referrer");
  if (url.origin === e.DRIVE_URL) {
    h.set("Cross-Origin-Resource-Policy", "same-origin");
    if (!h.has("Content-Security-Policy"))
      h.set("Content-Security-Policy", policy);
    if (!h.has("X-Frame-Options")) h.set("X-Frame-Options", "DENY");
  }
  return new Response(r.method === "HEAD" ? null : raw.body, {
    headers: h,
    status: raw.status,
  });
}
export default {
  fetch(r: Request, e: Env, ctx: ExecutionContext) {
    return handle(r, e, googleIdentity, ctx);
  },
} satisfies ExportedHandler<Env>;
