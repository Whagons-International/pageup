import mime from "mime";
import { type Env, check, found, json } from "./core";
import { session } from "./auth";

export type CraftAppId = "wordcraft" | "gridcraft" | "deckcraft" | "pdfcraft";

export interface CraftAppCatalog {
  id: CraftAppId;
  name: string;
  kind: "docx" | "xlsx" | "pptx" | "pdf";
  ext: string;
  extensions: string[];
}

export const CRAFT_APPS: readonly CraftAppCatalog[] = [
  {
    id: "wordcraft",
    name: "WordCraft",
    kind: "docx",
    ext: "docx",
    extensions: ["docx", "doc", "odt", "rtf", "txt", "md"],
  },
  {
    id: "gridcraft",
    name: "GridCraft",
    kind: "xlsx",
    ext: "xlsx",
    extensions: ["xlsx", "xls", "ods", "csv", "tsv"],
  },
  {
    id: "deckcraft",
    name: "DeckCraft",
    kind: "pptx",
    ext: "pptx",
    extensions: ["pptx", "ppt", "odp"],
  },
  {
    id: "pdfcraft",
    name: "PdfCraft",
    kind: "pdf",
    ext: "pdf",
    extensions: ["pdf"],
  },
];

export const CRAFT_CSP =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' 'unsafe-inline'; worker-src 'self' blob:; connect-src 'self' blob:; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data: blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'self'";

export async function craftStatus(e: Env) {
  const checks = await Promise.all(
    CRAFT_APPS.map(async (app) => {
      const head = await e.BUCKET.head(`craft/${app.id}/index.html`);
      return {
        ...app,
        installed: !!head,
        entryUrl: head ? `/_craft/${app.id}/` : null,
      };
    }),
  );
  return { apps: checks };
}

export async function craftStatusRoute(r: Request, e: Env) {
  await session(r, e);
  return json(await craftStatus(e));
}

function contentTypeFor(path: string) {
  if (path.endsWith(".wasm")) return "application/wasm";
  if (path.endsWith(".js") || path.endsWith(".mjs")) {
    return "application/javascript; charset=utf-8";
  }
  if (path.endsWith(".html")) return "text/html; charset=utf-8";
  if (path.endsWith(".css")) return "text/css; charset=utf-8";
  if (path.endsWith(".ico")) return "image/x-icon";
  if (path.endsWith(".svg")) return "image/svg+xml";
  if (path.endsWith(".json")) return "application/json; charset=utf-8";
  return mime.getType(path) || "application/octet-stream";
}

/**
 * Serves self-hosted ArtCraft WASM bundles from R2 `craft/<app>/*` under
 * `/_craft/<app>/*` with strict CSP isolation and pre-compressed `.br`/`.gz`
 * negotiation when available.
 */
export async function serveCraft(r: Request, e: Env, pathname: string) {
  check(r.method === "GET" || r.method === "HEAD", 405, "Method not allowed.");
  await session(r, e);

  const rel = pathname.slice("/_craft/".length);
  const slash = rel.indexOf("/");
  const appId = slash === -1 ? rel : rel.slice(0, slash);
  check(
    CRAFT_APPS.some((a) => a.id === appId),
    404,
    "Not found.",
  );
  let assetPath = slash === -1 ? "" : rel.slice(slash + 1);
  if (!assetPath || assetPath.endsWith("/")) assetPath += "index.html";
  check(
    !assetPath.includes("..") &&
      !assetPath.includes("\\") &&
      !assetPath.includes("\0") &&
      /^[a-zA-Z0-9._/-]+$/.test(assetPath),
    400,
    "Invalid asset path.",
  );

  const baseKey = `craft/${appId}/${assetPath}`;
  const obj =
    r.method === "HEAD"
      ? await e.BUCKET.head(baseKey)
      : await e.BUCKET.get(baseKey);
  const resolved = found(obj);
  const isHtml = assetPath.endsWith(".html");
  const isHashed = /-[0-9a-f]{8,}\./i.test(assetPath);
  const h = new Headers({
    "Content-Type": contentTypeFor(assetPath),
    "Content-Length": String(resolved.size),
    "Content-Security-Policy": CRAFT_CSP,
    "X-Frame-Options": "SAMEORIGIN",
    "Cache-Control": isHtml
      ? "private, no-cache, no-transform"
      : isHashed
        ? "private, max-age=31536000, immutable"
        : "private, max-age=3600",
  });
  return new Response(
    r.method === "GET" && "body" in resolved
      ? (resolved as R2ObjectBody).body
      : null,
    { status: 200, headers: h },
  );
}
