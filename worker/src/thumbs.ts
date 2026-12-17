import puppeteer from "@cloudflare/puppeteer";
import {
  type Account,
  type Env,
  type Item,
  HttpError,
  bytes,
  check,
  found,
  ok,
  sql,
} from "./core";
import { siteFiles } from "./content";

const MAX_IMAGE_INPUT = 70 << 20;
const MAX_FALLBACK_IMAGE = 4 << 20;
const MAX_CLIENT_THUMB = 256 << 10;
const THUMB_WIDTH = 640;
const THUMB_HEIGHT = 400;
const THUMB_CSP =
  "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

export const thumbKey = (blob: string) =>
  "thumbs/" + (blob.startsWith("objects/") ? blob.slice(8) : blob) + ".webp";

export const isThumbImage = (type: string) =>
  /^image\/(?:png|jpe?g|gif|webp|avif|bmp)(?:;|$)/i.test(type);

function isWebP(b: Uint8Array) {
  return (
    b.length >= 12 &&
    b[0] === 0x52 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x46 &&
    b[8] === 0x57 &&
    b[9] === 0x45 &&
    b[10] === 0x42 &&
    b[11] === 0x50
  );
}

async function saveThumb(e: Env, i: Item, data: Uint8Array) {
  await e.BUCKET.put(thumbKey(i.blob), data, {
    httpMetadata: { contentType: "image/webp" },
  });
  await sql(
    e,
    "UPDATE items SET thumb=1 WHERE id=? AND revision=?",
    i.id,
    i.revision,
  ).run();
}

async function toWebP(
  e: Env,
  stream: ReadableStream<Uint8Array>,
  fit: "crop" | "scale-down",
) {
  if (!e.IMAGES) return null;
  const out = await e.IMAGES.input(stream)
    .transform({ width: THUMB_WIDTH, height: THUMB_HEIGHT, fit })
    .output({ format: "image/webp", quality: 75, anim: false });
  return new Uint8Array(await out.response().arrayBuffer());
}

async function makeImageThumb(e: Env, i: Item): Promise<Uint8Array | null> {
  if (!e.IMAGES || !i.blob || !i.size || i.size > MAX_IMAGE_INPUT) return null;
  const obj = await e.BUCKET.get(i.blob);
  if (!obj) return null;
  try {
    return await toWebP(e, obj.body, "crop");
  } catch {
    return null;
  }
}

async function makeSiteThumb(
  e: Env,
  i: Item,
  raw?: Uint8Array,
): Promise<Uint8Array | null> {
  if (!e.BROWSER || !i.blob) return null;
  let source = raw;
  if (!source) {
    const obj = await e.BUCKET.get(i.blob);
    if (!obj) return null;
    source = new Uint8Array(await obj.arrayBuffer());
  }
  const htmlBytes =
    i.kind === "site" ? siteFiles(source)["index.html"] : source;
  if (!htmlBytes?.length) return null;
  const html = new TextDecoder().decode(htmlBytes);
  let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
  try {
    browser = await puppeteer.launch(e.BROWSER);
    const page = await browser.newPage();
    await page.setJavaScriptEnabled(false);
    await page.setViewport({ width: 1120, height: 700, deviceScaleFactor: 1 });
    await page.emulateMediaFeatures([
      { name: "prefers-color-scheme", value: "light" },
    ]);
    await page.setRequestInterception(true);
    page.on("request", (req) => {
      const target = req.url();
      if (target === "about:blank" || target.startsWith("data:")) {
        req.continue();
      } else {
        req.abort();
      }
    });
    await page.setContent(html, {
      waitUntil: "domcontentloaded",
      timeout: 8000,
    });
    const rawShot = new Uint8Array(
      await page.screenshot({
        type: e.IMAGES ? "png" : "webp",
        ...(e.IMAGES ? {} : { quality: 75 }),
      }),
    );
    if (e.IMAGES) {
      const resized = await toWebP(
        e,
        new Response(rawShot).body!,
        "scale-down",
      );
      if (resized) return resized;
    }
    return rawShot;
  } catch {
    return null;
  } finally {
    await browser?.close().catch(() => {});
  }
}

export function warmThumb(
  e: Env,
  i: Item,
  ctx?: ExecutionContext,
  raw?: Uint8Array,
) {
  if (!ctx || !i.blob || i.kind === "folder") return;
  if (i.kind === "file" && (!isThumbImage(i.type) || !e.IMAGES)) return;
  if ((i.kind === "html" || i.kind === "site") && !e.BROWSER) return;
  ctx.waitUntil(
    (async () => {
      const data =
        i.kind === "file"
          ? await makeImageThumb(e, i)
          : await makeSiteThumb(e, i, raw);
      if (data?.length) await saveThumb(e, i, data);
    })().catch(() => {}),
  );
}

export async function thumb(
  r: Request,
  e: Env,
  i: Item,
  ctx?: ExecutionContext,
) {
  if (i.kind === "folder" || i.trashed || !i.blob)
    throw new HttpError(404, "Not found.");
  const url = new URL(r.url);
  const versioned = url.searchParams.get("v") === String(i.revision);
  const head = r.method === "HEAD";
  const etag = '"thumb-' + (i.sha || i.id + "-" + i.revision) + '"';
  const headers = (contentType: string, length?: number) => {
    const h = new Headers({
      "Content-Type": contentType,
      ETag: etag,
      "Last-Modified": new Date(i.updated).toUTCString(),
      "Content-Security-Policy": THUMB_CSP,
      "X-Frame-Options": "DENY",
      "Cache-Control": versioned
        ? "private, max-age=31536000, immutable"
        : "private, no-store, no-transform",
    });
    if (length != null) h.set("Content-Length", String(length));
    return h;
  };
  if (r.headers.get("if-none-match") === etag) {
    const existing = await e.BUCKET.head(thumbKey(i.blob));
    if (existing || (i.kind === "file" && isThumbImage(i.type))) {
      return new Response(null, {
        status: 304,
        headers: headers(existing ? "image/webp" : i.type),
      });
    }
  }
  const key = thumbKey(i.blob);
  const cached = head ? await e.BUCKET.head(key) : await e.BUCKET.get(key);
  if (cached) {
    return new Response(
      !head && "body" in cached ? (cached as R2ObjectBody).body : null,
      { headers: headers("image/webp", cached.size) },
    );
  }
  if (i.kind === "file" && isThumbImage(i.type)) {
    const generated = await makeImageThumb(e, i);
    if (generated?.length) {
      if (ctx) ctx.waitUntil(saveThumb(e, i, generated).catch(() => {}));
      else await saveThumb(e, i, generated).catch(() => {});
      return new Response(head ? null : generated, {
        headers: headers("image/webp", generated.length),
      });
    }
    if (i.size > 0 && i.size <= MAX_FALLBACK_IMAGE) {
      const obj = head
        ? await e.BUCKET.head(i.blob)
        : await e.BUCKET.get(i.blob);
      if (obj) {
        return new Response(
          !head && "body" in obj ? (obj as R2ObjectBody).body : null,
          { headers: headers(i.type, obj.size) },
        );
      }
    }
    throw new HttpError(404, "Not found.");
  }
  if (i.kind === "html" || i.kind === "site") {
    const generated = await makeSiteThumb(e, i);
    if (generated?.length) {
      if (ctx) ctx.waitUntil(saveThumb(e, i, generated).catch(() => {}));
      else await saveThumb(e, i, generated).catch(() => {});
      return new Response(head ? null : generated, {
        headers: headers("image/webp", generated.length),
      });
    }
  }
  throw new HttpError(404, "Not found.");
}

export async function uploadThumb(
  r: Request,
  e: Env,
  u: Account,
  id: string,
) {
  const i = found(
    await sql(
      e,
      "SELECT * FROM items WHERE id=? AND account=? AND trashed=0",
      id,
      u.id,
    ).first<Item>(),
  );
  check(i.kind !== "folder" && !!i.blob, 400, "Invalid item.");
  const b = await bytes(r, MAX_CLIENT_THUMB);
  check(isWebP(b), 400, "Expected a WebP thumbnail.");
  await saveThumb(e, i, b);
  return ok();
}
