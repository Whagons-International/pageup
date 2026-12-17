import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mime from "mime";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const web = path.resolve(root, "./web");
export const account = (name) =>
  createHash("sha256")
    .update("pageup-account-v1:" + name)
    .digest("hex");

export async function runtime(onJevRequest) {
  // This separate entrypoint is bundled only by the test process. It cannot
  // reach an external bucket, database, account or identity provider.
  const bundle = await build({
    stdin: {
      resolveDir: root,
      contents: `
    import {handle} from "./src/index.ts";
    export default {fetch(r,e){
      const port=new URL(r.url).port;
      return handle(r,{...e,DRIVE_URL:'http://drive.localhost:'+port,PUBLIC_URL:'http://localhost:'+port,SITE_DOMAIN:'sites.localhost'},async token=>{
        if(!['alice','bob'].includes(token))throw Error('test');
        return {sub:token,email:token+'@example.org'}
      })
    }}`,
    },
    format: "esm",
    platform: "browser",
    conditions: ["workerd", "worker"],
    bundle: true,
    write: false,
    external: ["node:*"],
  });
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      host: "127.0.0.1",
      port: 0,
      workers: [
        {
          name: "test-worker",
          modules: true,
          script: bundle.outputFiles[0].text,
          compatibilityDate: "2026-11-27",
          compatibilityFlags: ["nodejs_compat"],
          d1Databases: ["DB"],
          r2Buckets: ["BUCKET"],
          bindings: { TYPESAFE_API_KEY: "local-test-only" },
          outboundService: async (r) => {
            if (r.url !== "https://api.typesafe.ai/v1/systemone")
              return new Response(null, { status: 403 });
            const body = await r.json();
            onJevRequest?.(body);
            const answers = {};
            for (const [k, q] of Object.entries(body.questions)) {
              const choice =
                Object.keys(q.criteria).find((c) =>
                  q.criteria[c].includes("Reports"),
                ) || "none";
              answers[k] = { choice, probabilities: { [choice]: 0.95 } };
            }
            return Response.json({ answers });
          },
          serviceBindings: {
            ASSETS: async (r) => {
              const file = path.basename(new URL(r.url).pathname);
              return new Response(await readFile(path.join(web, file)), {
                headers: {
                  "Content-Type":
                    mime.getType(file) || "application/octet-stream",
                },
              });
            },
          },
        },
      ],
    }),
  );
  try {
    const { port } = await mf.ready,
      db = await mf.getD1Database("DB");
    const schema = await readFile(path.join(root, "schema.sql"), "utf8");
    const statements = schema.split(/;\s*(?=CREATE\s|$)/);
    for (const s of statements.filter((s) => s.trim()))
      await db.prepare(s + ";").run();
    for (const id of ["alice", "bob"])
      await db
        .prepare("INSERT INTO accounts(id,email) VALUES (?,?)")
        .bind(account(id), id + "@example.org")
        .run();
    await db.prepare("INSERT INTO domains VALUES ('alice'),('demo')").run();
    return { mf, port, db };
  } catch (e) {
    await mf.dispose();
    throw e;
  }
}
