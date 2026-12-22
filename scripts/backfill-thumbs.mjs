#!/usr/bin/env node
// Backfill tiny WebP thumbnails in R2 (thumbs/<id>/<blob-uuid>.webp) and mark
// items.thumb = 1 in D1. Reads Cloudflare credentials from
// $WHAGONS_CREDENTIAL_FILE and never logs secrets, names or object URLs.
import { createHash, createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(root, "worker/package.json"));
const { chromium } = require("playwright");
const { unzipSync } = require("fflate");

const DB_ID = "b4f1a706-46ef-4810-b2d7-52b21344ddba";
const BUCKET = "whagons-pageup";
const CHROMIUM_PATH = process.env.CHROMIUM_PATH || "/usr/bin/chromium";
const ONLY = process.argv.includes("--only")
  ? process.argv[process.argv.indexOf("--only") + 1]
  : "all";

const sha256Hex = (data) => createHash("sha256").update(data).digest("hex");
const hmac = (key, data) => createHmac("sha256", key).update(data).digest();
const thumbKey = (blob) =>
  "thumbs/" + (blob.startsWith("objects/") ? blob.slice(8) : blob) + ".webp";

function encodeS3Path(key) {
  return key
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
}

function makeR2Client(accountId, accessKeyId, secretAccessKey) {
  const host = `${accountId}.r2.cloudflarestorage.com`;
  const region = "auto";
  const service = "s3";

  function signingKey(dateStamp) {
    const kDate = hmac("AWS4" + secretAccessKey, dateStamp);
    const kRegion = hmac(kDate, region);
    const kService = hmac(kRegion, service);
    return hmac(kService, "aws4_request");
  }

  function signHeaders(method, key, body = null, contentType = null) {
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = body ? sha256Hex(body) : sha256Hex("");
    const canonicalUri = `/${BUCKET}/${encodeS3Path(key)}`;
    const headers = {
      host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
    };
    if (contentType) headers["content-type"] = contentType;
    const sortedKeys = Object.keys(headers).sort();
    const canonicalHeaders = sortedKeys
      .map((k) => `${k}:${headers[k]}\n`)
      .join("");
    const signedHeaders = sortedKeys.join(";");
    const canonicalRequest = [
      method,
      canonicalUri,
      "",
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");
    const scope = `${dateStamp}/${region}/${service}/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      scope,
      sha256Hex(canonicalRequest),
    ].join("\n");
    const signature = createHmac("sha256", signingKey(dateStamp))
      .update(stringToSign)
      .digest("hex");
    headers.authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    delete headers.host;
    return { url: `https://${host}${canonicalUri}`, headers };
  }

  function presignGet(key, expiresSeconds = 120) {
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const dateStamp = amzDate.slice(0, 8);
    const scope = `${dateStamp}/${region}/${service}/aws4_request`;
    const canonicalUri = `/${BUCKET}/${encodeS3Path(key)}`;
    const params = new URLSearchParams({
      "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
      "X-Amz-Credential": `${accessKeyId}/${scope}`,
      "X-Amz-Date": amzDate,
      "X-Amz-Expires": String(expiresSeconds),
      "X-Amz-SignedHeaders": "host",
    });
    const canonicalQuery = [...params.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join("&");
    const canonicalRequest = [
      "GET",
      canonicalUri,
      canonicalQuery,
      `host:${host}\n`,
      "host",
      "UNSIGNED-PAYLOAD",
    ].join("\n");
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      scope,
      sha256Hex(canonicalRequest),
    ].join("\n");
    const signature = createHmac("sha256", signingKey(dateStamp))
      .update(stringToSign)
      .digest("hex");
    return `https://${host}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
  }

  return {
    async head(key) {
      const { url, headers } = signHeaders("HEAD", key);
      const res = await fetch(url, { method: "HEAD", headers });
      return res.ok;
    },
    async get(key) {
      const { url, headers } = signHeaders("GET", key);
      const res = await fetch(url, { method: "GET", headers });
      if (!res.ok) throw new Error(`R2 GET ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    },
    async put(key, body, contentType = "image/webp") {
      const { url, headers } = signHeaders("PUT", key, body, contentType);
      const res = await fetch(url, { method: "PUT", headers, body });
      if (!res.ok) throw new Error(`R2 PUT ${res.status}`);
    },
    presignGet,
  };
}

async function d1Query(accountId, apiToken, sql, params = []) {
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${DB_ID}/query`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ sql, params }),
    },
  );
  const data = await res.json();
  if (!res.ok || !data.success) {
    throw new Error(`D1 error: ${res.status}`);
  }
  return data.result[0]?.results || [];
}

function runPipe(cmd, args, input = null, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    const chunks = [];
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${cmd} timeout`));
    }, timeoutMs);
    child.stdout.on("data", (d) => chunks.push(d));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(`${cmd} exited ${code}`));
    });
    if (input) child.stdin.end(input);
    else child.stdin.end();
  });
}

async function pngToWebP(pngBuf, width = 640, height = 400, quality = 78) {
  return runPipe(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "image2pipe",
      "-i",
      "pipe:0",
      "-vf",
      `scale=${width}:${height}:flags=lanczos`,
      "-c:v",
      "libwebp",
      "-quality",
      String(quality),
      "-f",
      "webp",
      "pipe:1",
    ],
    pngBuf,
  );
}

const IMAGE_CONVERT_PY = `
import io, sys
from PIL import Image, ImageOps
raw = sys.stdin.buffer.read()
im = Image.open(io.BytesIO(raw))
im = ImageOps.exif_transpose(im)
if getattr(im, "is_animated", False):
    im.seek(0)
if im.mode not in ("RGB", "RGBA"):
    im = im.convert("RGBA" if "transparency" in im.info else "RGB")
w, h = im.size
tw, th = 640, 400
if w > tw or h > th:
    scale = max(tw / w, th / h)
    if scale < 1.0:
        nw, nh = max(1, round(w * scale)), max(1, round(h * scale))
        im = im.resize((nw, nh), Image.Resampling.LANCZOS)
        left = max(0, (nw - tw) // 2)
        top = max(0, (nh - th) // 2)
        im = im.crop((left, top, min(nw, left + tw), min(nh, top + th)))
    else:
        left = max(0, (w - tw) // 2)
        top = max(0, (h - th) // 2)
        im = im.crop((left, top, min(w, left + tw), min(h, top + th)))
out = io.BytesIO()
im.save(out, format="WEBP", quality=75, method=4)
sys.stdout.buffer.write(out.getvalue())
`;

async function imageToWebP(rawBuf) {
  return runPipe("python3", ["-c", IMAGE_CONVERT_PY], rawBuf, 25000);
}

async function pdfToWebP(rawBuf) {
  const png = await runPipe(
    "pdftoppm",
    ["-png", "-f", "1", "-l", "1", "-scale-to", "960"],
    rawBuf,
    20000,
  );
  return imageToWebP(png);
}

async function videoUrlToWebP(url) {
  const vf =
    "scale=w='if(gt(iw,640),640,iw)':h='if(gt(ih,400),400,ih)':force_original_aspect_ratio=increase,crop='min(640,iw)':'min(400,ih)'";
  for (const seek of ["1", "0"]) {
    try {
      const out = await runPipe(
        "ffmpeg",
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-ss",
          seek,
          "-i",
          url,
          "-frames:v",
          "1",
          "-vf",
          vf,
          "-c:v",
          "libwebp",
          "-quality",
          "75",
          "-f",
          "webp",
          "pipe:1",
        ],
        null,
        25000,
      );
      if (out.length >= 12) return out;
    } catch {
      // retry at 0s
    }
  }
  throw new Error("video thumb failed");
}

async function runPool(items, concurrency, workerFn) {
  let index = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const i = index++;
      if (i >= items.length) return;
      await workerFn(items[i], i);
    }
  });
  await Promise.all(runners);
}

async function markThumbBatch(accountId, apiToken, ids) {
  for (let i = 0; i < ids.length; i += 80) {
    const slice = ids.slice(i, i + 80);
    const placeholders = slice.map(() => "?").join(",");
    await d1Query(
      accountId,
      apiToken,
      `UPDATE items SET thumb=1 WHERE id IN (${placeholders})`,
      slice,
    );
  }
}

async function main() {
  const credFile = process.env.WHAGONS_CREDENTIAL_FILE;
  if (!credFile) throw new Error("WHAGONS_CREDENTIAL_FILE is required");
  const creds = JSON.parse(await readFile(credFile, "utf8"));
  const accountId = creds.accountId || creds.account_id;
  const apiToken = creds.apiToken || creds.api_token;
  const accessKeyId = creds.accessKeyId || creds.access_key_id;
  const secretAccessKey = creds.secretAccessKey || creds.secret_access_key;
  const r2 = makeR2Client(accountId, accessKeyId, secretAccessKey);

  const rows = await d1Query(
    accountId,
    apiToken,
    `SELECT id, kind, type, size, blob,
      CASE WHEN parent IN (SELECT id FROM items WHERE owner='system:pr-artifacts') THEN 1 ELSE 0 END AS is_pr
     FROM items
     WHERE trashed=0 AND thumb=0 AND blob!=''
       AND (
         kind IN ('html','site')
         OR type LIKE 'image/%'
         OR type LIKE 'video/%'
         OR type = 'application/pdf'
       )
     ORDER BY is_pr ASC,
       CASE WHEN kind IN ('html','site') THEN 0 WHEN type='application/pdf' THEN 1 WHEN type LIKE 'image/%' THEN 2 ELSE 3 END,
       updated DESC`,
  );

  const sites = rows.filter((r) => r.kind === "html" || r.kind === "site");
  const pdfs = rows.filter((r) => r.kind === "file" && r.type === "application/pdf");
  const images = rows.filter(
    (r) =>
      r.kind === "file" &&
      /^image\/(?:png|jpe?g|gif|webp|avif|bmp)(?:;|$)/i.test(r.type),
  );
  const videos = rows.filter((r) => r.kind === "file" && r.type.startsWith("video/"));

  console.log(
    `Pending thumbs: sites=${sites.length} pdfs=${pdfs.length} images=${images.length} videos=${videos.length} (mode=${ONLY})`,
  );

  async function processGroup(label, list, concurrency, generateFn) {
    if (!list.length) return;
    const started = Date.now();
    let okCount = 0,
      skipCount = 0,
      failCount = 0,
      origBytes = 0,
      thumbBytes = 0;
    const doneIds = [];
    const flush = async () => {
      if (!doneIds.length) return;
      const batch = doneIds.splice(0, doneIds.length);
      await markThumbBatch(accountId, apiToken, batch);
    };

    await runPool(list, concurrency, async (item) => {
      try {
        const key = thumbKey(item.blob);
        if (await r2.head(key)) {
          skipCount++;
          doneIds.push(item.id);
        } else {
          const webp = await generateFn(item);
          if (!webp || webp.length < 12) throw new Error("empty webp");
          await r2.put(key, webp, "image/webp");
          okCount++;
          origBytes += item.size || 0;
          thumbBytes += webp.length;
          doneIds.push(item.id);
        }
        if (doneIds.length >= 40) await flush();
        const total = okCount + skipCount + failCount;
        if (total % 100 === 0) {
          console.log(
            `[${label}] ${total}/${list.length} ok=${okCount} skip=${skipCount} fail=${failCount} (${((Date.now() - started) / 1000).toFixed(1)}s)`,
          );
        }
      } catch {
        failCount++;
      }
    });
    await flush();
    console.log(
      `[${label}] DONE total=${list.length} ok=${okCount} skip=${skipCount} fail=${failCount} origMB=${(origBytes / 1048576).toFixed(1)} thumbMB=${(thumbBytes / 1048576).toFixed(1)} time=${((Date.now() - started) / 1000).toFixed(1)}s`,
    );
  }

  if ((ONLY === "all" || ONLY === "sites") && sites.length) {
    const browser = await chromium.launch({
      executablePath: CHROMIUM_PATH,
      args: ["--disable-gpu", "--no-sandbox"],
    });
    try {
      const context = await browser.newContext({
        viewport: { width: 1120, height: 700 },
        colorScheme: "light",
        javaScriptEnabled: false,
      });
      await context.route("**/*", (route) => {
        const u = route.request().url();
        if (u === "about:blank" || u.startsWith("data:")) route.continue();
        else route.abort();
      });
      await processGroup("sites", sites, 6, async (item) => {
        const raw = await r2.get(item.blob);
        const htmlBytes =
          item.kind === "site"
            ? unzipSync(raw, { filter: (f) => f.name === "index.html" })[
                "index.html"
              ]
            : raw;
        const html = new TextDecoder().decode(htmlBytes);
        const page = await context.newPage();
        try {
          await page.setContent(html, {
            waitUntil: "domcontentloaded",
            timeout: 8000,
          });
          const png = await page.screenshot({ type: "png" });
          return await pngToWebP(png, 640, 400, 78);
        } finally {
          await page.close();
        }
      });
      await context.close();
    } finally {
      await browser.close();
    }
  }

  if ((ONLY === "all" || ONLY === "pdfs") && pdfs.length) {
    await processGroup("pdfs", pdfs, 4, async (item) => {
      const raw = await r2.get(item.blob);
      return pdfToWebP(raw);
    });
  }

  if ((ONLY === "all" || ONLY === "images") && images.length) {
    await processGroup("images", images, 12, async (item) => {
      const raw = await r2.get(item.blob);
      return imageToWebP(raw);
    });
  }

  if ((ONLY === "all" || ONLY === "videos") && videos.length) {
    await processGroup("videos", videos, 8, async (item) => {
      const url = r2.presignGet(item.blob, 120);
      return videoUrlToWebP(url);
    });
  }
}

main().catch((err) => {
  console.error("Backfill error:", err.message);
  process.exitCode = 1;
});
