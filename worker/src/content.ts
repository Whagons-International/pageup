import { Buffer } from "node:buffer";
import { unzipSync } from "fflate";
import { parse as parseHTML, type DefaultTreeAdapterMap } from "parse5";
import mime from "mime";
import { thumbKey } from "./thumbs";
import {
  type Env,
  type Item,
  MAX_PAGE,
  check,
  found,
  sql,
  uuid,
  iso,
  itemURL,
  visible,
  unescapePath,
  redirect,
  HttpError,
} from "./core";

export function siteFiles(body: Uint8Array) {
  let total = 0;
  const names = new Set<string>();
  try {
    const files = unzipSync(body, {
      filter(f) {
        const name = f.name;
        if (name.endsWith("/") && f.originalSize === 0) return false;
        total += f.originalSize;
        check(
          total <= MAX_PAGE &&
            names.size < 100 &&
            !names.has(name) &&
            !name.includes("\\") &&
            !name.includes("\0") &&
            /\.html$/i.test(name) &&
            name.split("/").every((n) => n && n !== "." && n !== ".."),
        );
        names.add(name);
        return true;
      },
    });
    check(
      Object.hasOwn(files, "index.html") &&
        Object.values(files).reduce((n, b) => n + b.length, 0) <= MAX_PAGE,
    );
    return files;
  } catch {
    throw new HttpError(
      400,
      "Choose a ZIP with index.html and up to 100 HTML files totaling 5 MB.",
    );
  }
}
export function title(body: Uint8Array, kind: Item["kind"], fallback: string) {
  const html = kind === "site" ? siteFiles(body)["index.html"] : body;
  const doc = parseHTML(new TextDecoder().decode(html.subarray(0, 512 << 10)));
  const stack: DefaultTreeAdapterMap["node"][] = [doc];
  let firstHeading = "";
  while (stack.length) {
    const node = stack.pop()!;
    if (!("childNodes" in node)) continue;
    if (node.nodeName === "title" || node.nodeName === "h1") {
      const textNodes: DefaultTreeAdapterMap["node"][] = [node];
      let s = "";
      while (textNodes.length && s.length < 1024) {
        const child = textNodes.pop()!;
        if ("value" in child) s += child.value;
        if ("childNodes" in child)
          textNodes.push(...child.childNodes.slice().reverse());
      }
      s = Array.from(s.replace(/\s+/g, " ").trim()).slice(0, 160).join("");
      if (s && node.nodeName === "title") return s;
      if (!firstHeading) firstHeading = s;
    }
    for (let i = node.childNodes.length - 1; i >= 0; i--)
      stack.push(node.childNodes[i]);
  }
  return firstHeading || fallback;
}
function contentType(name: string) {
  const ext = name.split(".").pop()!.toLowerCase();
  const extra: Record<string, string> = {
    log: "text/plain",
    md: "text/markdown",
    jsonl: "application/x-ndjson",
    ndjson: "application/x-ndjson",
  };
  const type = Object.hasOwn(extra, ext)
    ? extra[ext]
    : mime.getType(name) || "application/octet-stream";
  return type + (type.startsWith("text/") ? "; charset=utf-8" : "");
}
export function entry(
  id: string,
  kind: Item["kind"],
  name: string,
  account: string,
  owner: string,
  parent = "",
  shared = false,
): Item {
  return {
    id,
    account,
    owner,
    kind,
    name,
    original: name,
    type: kind === "file" ? contentType(name) : "text/html",
    size: 0,
    updated: iso(),
    revision: 1,
    parent,
    color: "",
    alias: "",
    star: 0,
    shared: Number(shared),
    trashed: 0,
    blob: "objects/" + id + "/" + uuid(),
    sha: "",
    thumb: 0,
  };
}
export async function publish(e: Env, i: Item, old?: Item) {
  // The immutable object is written first. Publishing its pointer is atomic.
  // Updates preserve organization and sharing changes made during the upload.
  if (old) {
    const row = await sql(
      e,
      `UPDATE items SET kind=?,name=CASE WHEN name=original THEN ? ELSE name END,original=?,type=?,size=?,updated=?,revision=revision+1,blob=?,sha=?,thumb=0
      WHERE id=? AND revision=? AND owner=? AND trashed=0 RETURNING *`,
      i.kind,
      i.name,
      i.original,
      i.type,
      i.size,
      i.updated,
      i.blob,
      i.sha,
      i.id,
      old.revision,
      old.owner,
    ).first<Item>();
    check(row, 409, "The item changed during the upload. Try again.");
    return row;
  }
  const fields = Object.keys(i) as (keyof Item)[];
  const result = await sql(
    e,
    "INSERT OR IGNORE INTO items (" +
      fields.join(",") +
      ") VALUES (" +
      fields.map(() => "?").join(",") +
      ")",
    ...fields.map((k) => i[k]),
  ).run();
  check(result.meta.changes, 409, "That item already exists.");
  return i;
}
export async function store(
  e: Env,
  i: Item,
  body: Uint8Array | ReadableStream,
  old?: Item,
) {
  let obj: R2Object;
  try {
    obj = await e.BUCKET.put(i.blob, body, {
      sha256: i.sha,
      httpMetadata: { contentType: i.type },
    });
  } catch (err) {
    if (/digest|checksum|sha256/i.test(String(err)))
      throw new HttpError(400, "File checksum mismatch.");
    throw err;
  }
  i.size = obj.size;
  const published = await publish(e, i, old);
  if (old)
    await Promise.all([
      e.BUCKET.delete(old.blob),
      e.BUCKET.delete(thumbKey(old.blob)),
    ]).catch(() => {});
  return published;
}
/**
 * Streams a known-length request body directly to R2 while computing its
 * SHA-256 digest in parallel so the Worker never buffers the full file in RAM.
 */
export async function storeStream(
  e: Env,
  i: Item,
  body: ReadableStream<Uint8Array>,
  expectedSize: number,
  old?: Item,
) {
  const [r2Stream, hashStream] = body.tee();
  const fixed = new FixedLengthStream(expectedSize);
  const digestStream = new crypto.DigestStream("SHA-256");
  const pipeR2 = r2Stream.pipeTo(fixed.writable);
  const pipeHash = hashStream.pipeTo(digestStream);
  const putPromise = e.BUCKET.put(i.blob, fixed.readable, {
    httpMetadata: { contentType: i.type },
  });
  let obj: R2Object;
  let hashBuf: ArrayBuffer;
  try {
    [obj, , , hashBuf] = await Promise.all([
      putPromise,
      pipeR2,
      pipeHash,
      digestStream.digest,
    ]);
  } catch (err) {
    await Promise.allSettled([putPromise, pipeR2, pipeHash]);
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, "Incomplete upload.");
  }
  if (obj.size !== expectedSize) {
    await e.BUCKET.delete(i.blob).catch(() => {});
    throw new HttpError(400, "Incomplete upload.");
  }
  i.size = obj.size;
  i.sha = Buffer.from(hashBuf).toString("hex");
  const published = await publish(e, i, old);
  if (old)
    await Promise.all([
      e.BUCKET.delete(old.blob),
      e.BUCKET.delete(thumbKey(old.blob)),
    ]).catch(() => {});
  return published;
}
function rangeFor(value: string | null, size: number) {
  if (!value) return null;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!m || (!m[1] && !m[2])) return false;
  const offset = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > end ||
    offset >= size
  )
    return false;
  return { offset, length: end - offset + 1 };
}
function disposition(name: string, download: boolean) {
  return (
    (download ? "attachment" : "inline") +
    "; filename*=UTF-8''" +
    encodeURIComponent(name).replace(
      /['()*]/g,
      (s) => "%" + s.charCodeAt(0).toString(16),
    )
  );
}
const inline =
  /^(?:image\/(?:png|gif|webp|jpeg|avif|bmp|x-icon|vnd\.microsoft\.icon)|audio\/[^;]+|video\/[^;]+|application\/(?:pdf|json|x-ndjson)|text\/(?:plain|markdown|csv|tab-separated-values))(?:;|$)/i;
const sandbox =
  "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'";
export async function content(
  r: Request,
  e: Env,
  i: Item,
  personal: boolean,
  subpath = "",
) {
  const url = new URL(r.url),
    download =
      url.searchParams.has("download") && (personal || i.kind === "file");
  const versioned =
    personal && !download && url.searchParams.get("v") === String(i.revision);
  const head = r.method === "HEAD";
  const h = new Headers({ "Last-Modified": new Date(i.updated).toUTCString() });
  const etag = '"' + (i.sha || i.id + "-" + i.revision) + '"';
  if (versioned) h.set("Cache-Control", "private, max-age=31536000, immutable");
  if (i.kind === "folder" || i.trashed) throw new HttpError(404, "Not found.");
  if (!personal && i.kind === "file") h.set("Access-Control-Allow-Origin", "*");
  if (i.kind !== "file" && !download) {
    h.set("Content-Type", "text/html; charset=utf-8");
    if (personal) {
      h.set("Content-Security-Policy", sandbox);
      h.set("X-Frame-Options", "SAMEORIGIN");
    }
    if (i.kind === "site") {
      if (!personal && !url.pathname.endsWith("/") && !subpath)
        return redirect(url.origin + url.pathname + "/" + url.search);
      h.set("ETag", etag);
      if (r.headers.get("if-none-match") === etag)
        return new Response(null, { status: 304, headers: h });
      const raw = found(await e.BUCKET.get(i.blob));
      const files = siteFiles(new Uint8Array(await raw.arrayBuffer()));
      const name =
        !subpath || subpath.endsWith("/") ? subpath + "index.html" : subpath;
      if (
        !Object.hasOwn(files, name) &&
        Object.hasOwn(files, name + "/index.html")
      )
        return redirect(url.origin + url.pathname + "/" + url.search);
      check(Object.hasOwn(files, name), 404, "Not found.");
      return new Response(head ? null : files[name], { headers: h });
    }
    check(!subpath, 404, "Not found.");
  } else {
    const file = i.kind === "file";
    let name = personal && download ? i.name : i.original;
    const ext = i.kind === "site" ? ".zip" : ".html";
    if (!file && !name.toLowerCase().endsWith(ext)) name += ext;
    h.set("Content-Type", file ? i.type : "application/octet-stream");
    h.set(
      "Content-Disposition",
      disposition(name, download || !inline.test(i.type)),
    );
    if (personal) {
      h.set("X-Frame-Options", "SAMEORIGIN");
      h.set(
        "Content-Security-Policy",
        "default-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
      );
    }
  }
  h.set("ETag", etag);
  h.set("Accept-Ranges", "bytes");
  if (r.headers.get("if-none-match") === etag)
    return new Response(null, { status: 304, headers: h });
  const range = rangeFor(
    r.headers.has("if-range") && r.headers.get("if-range") !== etag
      ? null
      : r.headers.get("range"),
    i.size,
  );
  if (range === false) {
    h.set("Content-Range", "bytes */" + i.size);
    return new Response(null, { status: 416, headers: h });
  }
  if (range)
    h.set(
      "Content-Range",
      "bytes " +
        range.offset +
        "-" +
        (range.offset + range.length - 1) +
        "/" +
        i.size,
    );
  h.set("Content-Length", String(range ? range.length : i.size));
  const object = head
    ? found(await e.BUCKET.head(i.blob))
    : found(await e.BUCKET.get(i.blob, range ? { range } : {}));
  return new Response("body" in object ? (object as R2ObjectBody).body : null, {
    status: range ? 206 : 200,
    headers: h,
  });
}
export async function publicContent(r: Request, e: Env, alias?: string) {
  const u = new URL(r.url);
  if (alias) {
    const i = found(
      await sql(
        e,
        "SELECT * FROM items WHERE alias=? AND shared=1 AND trashed=0",
        alias,
      ).first<Item>(),
    );
    check(i.kind === "site" || i.kind === "html", 404, "Not found.");
    return content(r, e, i, false, unescapePath(u.pathname.slice(1)));
  }
  const m = /^\/(f\/)?([a-f0-9-]{36})(?:\/(.*))?$/.exec(u.pathname);
  check(m, 404, "Not found.");
  const i = found(
    await sql(
      e,
      "SELECT * FROM items WHERE id=?",
      (m[1] ? "f-" : "p-") + m[2],
    ).first<Item>(),
  );
  check(visible(i), 404, "Not found.");
  const sub = unescapePath(m[3] || "");
  if (i.kind === "file" && sub !== i.original)
    return redirect(itemURL(e, i) + u.search);
  return content(r, e, i, false, sub);
}
