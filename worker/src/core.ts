import { Buffer } from "node:buffer";
import type { BrowserWorker } from "@cloudflare/puppeteer";

export interface Env {
  DB: D1Database;
  BUCKET: R2Bucket;
  ASSETS: Fetcher;
  IMAGES?: ImagesBinding;
  BROWSER?: BrowserWorker;
  PUBLIC_URL: string;
  DRIVE_URL: string;
  SITE_DOMAIN: string;
  TYPESAFE_API_KEY?: string;
}
export type Account = { id: string; email: string; created: number };
export type Device = {
  id: string;
  name: string;
  role: "upload" | "admin";
  public_key: string;
  account: string;
  created_at: string;
};
export interface Item {
  id: string;
  account: string;
  owner: string;
  kind: "file" | "html" | "site" | "folder";
  name: string;
  original: string;
  type: string;
  size: number;
  updated: string;
  revision: number;
  parent: string;
  color: string;
  alias: string;
  star: number;
  shared: number;
  trashed: number;
  blob: string;
  sha: string;
  thumb?: number;
}
export const MAX_PAGE = 5 << 20,
  MAX_FILE = 100 << 20;
export const uuidPattern =
  /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export function uuid() {
  const r = crypto.randomUUID(),
    t = Date.now().toString(16).padStart(12, "0");
  return t.slice(0, 8) + "-" + t.slice(8) + "-7" + r.slice(15);
}
export const random = () =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
export const decode = (s: string) =>
  Uint8Array.from(Buffer.from(s, "base64url"));
export const encode = (b: Uint8Array) => Buffer.from(b).toString("base64url");
export const digest = async (b: string | Uint8Array) =>
  Buffer.from(
    await crypto.subtle.digest(
      "SHA-256",
      typeof b === "string" ? new TextEncoder().encode(b) : b,
    ),
  ).toString("hex");
export const iso = () => new Date().toISOString();
export const json = (v: unknown, status = 200, h: HeadersInit = {}) =>
  Response.json(v, { status, headers: h });
export const ok = (headers: HeadersInit = {}) =>
  new Response(null, { status: 204, headers });
export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
export function check(
  condition: unknown,
  status = 400,
  message = "Check the supplied fields.",
): asserts condition {
  if (!condition) throw new HttpError(status, message);
}
export function found<T>(v: T | null | undefined): T {
  check(v != null, 404, "Not found.");
  return v;
}
export const sql = (e: Env, query: string, ...params: unknown[]) =>
  e.DB.prepare(query).bind(...params);
export async function all<T>(
  e: Env,
  q: string,
  ...params: unknown[]
): Promise<T[]> {
  return (await sql(e, q, ...params).all<T>()).results;
}
export async function bytes(r: Request, max = 128 << 10) {
  const n = Number(r.headers.get("content-length") || 0);
  check(n >= 0 && n <= max, 413, "Upload exceeds the size limit.");
  if (!r.body) return new Uint8Array();
  const reader = r.body.getReader(),
    chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      throw new HttpError(413, "Upload exceeds the size limit.");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const b of chunks) {
    out.set(b, pos);
    pos += b.byteLength;
  }
  return out;
}
export function parse<T>(body: Uint8Array): T {
  try {
    const value = JSON.parse(new TextDecoder().decode(body));
    check(value && typeof value === "object" && !Array.isArray(value));
    return value;
  } catch {
    throw new HttpError(400, "Expected a JSON object.");
  }
}
export const input = async <T>(r: Request, max?: number) =>
  parse<T>(await bytes(r, max));
export const visible = (item: Item) =>
  !!item.shared && !item.trashed && item.kind !== "folder";
export const itemURL = (e: Env, i: Item) =>
  e.PUBLIC_URL +
  (i.kind === "file" ? "/f/" : "/") +
  i.id.slice(2) +
  (i.kind === "file"
    ? "/" + encodeURIComponent(i.original)
    : i.kind === "site"
      ? "/"
      : "");
export const label = (v: unknown): v is string =>
  typeof v === "string" &&
  !!v.trim() &&
  Array.from(v).length <= 180 &&
  !/[\u0000-\u001f\u007f]/.test(v);
export const fileName = (v: unknown): v is string =>
  typeof v === "string" &&
  !!v.trim() &&
  v !== "." &&
  v !== ".." &&
  !/[\\/\u0000-\u001f\u007f]/.test(v) &&
  new TextEncoder().encode(v).length <= 255;
export function unescapePath(s: string) {
  try {
    return decodeURIComponent(s);
  } catch {
    throw new HttpError(400, "Invalid path.");
  }
}
export function redirect(url: string) {
  return new Response(null, { status: 302, headers: { Location: url } });
}
