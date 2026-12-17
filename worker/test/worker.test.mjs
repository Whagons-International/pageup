import { test } from "node:test";
import assert from "node:assert/strict";
import { runtime, account } from "./runtime.mjs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { zipSync } from "fflate";

test("Pageup Worker", async (t) => {
  const jev = [];
  const { mf, port, db } = await runtime((body) => jev.push(body));
  t.after(() => mf.dispose());
  const base = "http://localhost:" + port,
    drive = "http://drive.localhost:" + port;
  const request = (url, body, cookie = "", headers = {}) =>
    mf.dispatchFetch(url, {
      method: body == null ? "GET" : "POST",
      headers: {
        Origin: drive,
        Cookie: cookie,
        "X-Pageup-Drive": "1",
        ...headers,
      },
      body:
        body == null
          ? null
          : typeof body === "string" || body instanceof Uint8Array
            ? body
            : JSON.stringify(body),
      redirect: "manual",
    });
  const login = async (name) => {
    const res = await request(drive + "/auth/google", { token: name });
    assert.equal(res.status, 200);
    return res.headers.get("set-cookie").split(";")[0];
  };
  const alice = await login("alice"),
    bob = await login("bob");
  const edit = (action, id, options = {}, cookie = alice) =>
    request(drive + "/api/edit", { action, ids: [id], ...options }, cookie);
  const upload = async (kind, name, body) => {
    const res = await request(
      drive + "/api/upload?" + new URLSearchParams({ kind, name }),
      body,
      alice,
    );
    assert.equal(res.status, 201);
    return (kind === "file" ? "f-" : "p-") + (await res.json()).id;
  };
  const list = async (cookie) =>
    (await (await request(drive + "/api/library", null, cookie)).json()).items;
  await t.test(
    "private by default, account isolation and revocation",
    async () => {
      assert.equal((await request(drive + "/api/library")).status, 401);
      assert.equal(
        (await request(drive + "/auth/google", { token: "intruder" })).status,
        403,
      );
      assert.equal(
        (
          await request(drive + "/auth/google", { token: "alice" }, "", {
            Origin: base,
          })
        ).status,
        403,
      );
      const id = await upload("file", "notes.txt", "content");
      const url = base + "/f/" + id.slice(2) + "/notes.txt";
      assert.equal((await request(url)).status, 404);
      assert.equal(
        (await request(drive + "/content/" + id, null, bob)).status,
        404,
      );
      assert.equal((await list(bob)).length, 0);
      assert.equal((await edit("share", id, { value: true }, bob)).status, 404);
      assert.equal((await edit("share", id, { value: true })).status, 204);
      const subset = await request(url, null, "", { Range: "bytes=1-3" });
      assert.equal(subset.status, 206);
      assert.equal(await subset.text(), "ont");
      assert.equal(
        (await request(url, null, "", { Range: "bytes=15-18" })).status,
        416,
      );
      assert.equal((await edit("trash", id)).status, 204);
      assert.equal((await request(url)).status, 404);
      assert.equal((await edit("restore", id)).status, 204);
      assert.equal((await request(url)).status, 404);
      assert.equal(
        await (await request(drive + "/content/" + id, null, alice)).text(),
        "content",
      );
    },
  );
  await t.test(
    "folder tree enforces account and parent boundaries",
    async () => {
      const dirs = await (
        await request(drive + "/api/folders", { paths: ["A/B", "A/C"] }, alice)
      ).json();
      assert.equal(
        (await edit("move", dirs.A, { parent: dirs["A/B"] })).status,
        409,
      );
      assert.equal((await edit("trash", dirs.A)).status, 409);
      assert.equal(
        (
          await request(
            drive + "/api/folders",
            { paths: ["B"], parent: dirs.A },
            bob,
          )
        ).status,
        409,
      );
      const id = await upload("file", "second.txt", "two");
      assert.equal(
        (await edit("move", id, { parent: dirs["A/B"] })).status,
        204,
      );
      assert.equal(
        (await list(alice)).find((i) => i.id === id).parent,
        dirs["A/B"],
      );
    },
  );
  await t.test(
    "nested sites, sandboxed drive previews and subdomains",
    async () => {
      const zip = zipSync({
        "index.html": Buffer.from("<title>Nested</title>Home"),
        "about/index.html": Buffer.from("Team"),
      });
      const id = await upload("site", "work.zip", zip);
      const preview = await request(drive + "/content/" + id, null, alice);
      assert.match(preview.headers.get("content-security-policy"), /^sandbox;/);
      assert.match(await preview.text(), /Home/);
      assert.equal((await edit("share", id, { value: true })).status, 204);
      assert.equal((await edit("alias", id, { alias: "demo" })).status, 204);
      const domain = "http://demo.sites.localhost:" + port;
      assert.equal(await (await request(domain + "/about/")).text(), "Team");
      assert.equal(
        await (await request(base + "/" + id.slice(2) + "/about/")).text(),
        "Team",
      );
      const other = await upload("html", "other.html", "demo");
      await edit("share", other, { value: true });
      assert.equal((await edit("alias", other, { alias: "demo" })).status, 409);
      await edit("share", id, { value: false });
      assert.equal((await request(domain + "/")).status, 404);
      assert.equal(
        (
          await request(
            drive + "/api/upload?kind=site&name=bad.zip",
            "bad zip",
            alice,
          )
        ).status,
        400,
      );
    },
  );
  await t.test(
    "multipart upload assembles the same bytes across a range boundary",
    async () => {
      const large = randomBytes((16 << 20) + 423);
      const { id } = await (
        await request(
          drive + "/api/parts/start",
          { name: "video.mp4", size: large.length },
          alice,
        )
      ).json();
      const put = drive + "/api/parts/put?id=" + id + "&part=";
      assert.equal((await request(put + 1, "x", bob)).status, 404);
      const parts = [];
      for (const [n, b] of [
        large.subarray(0, 16 << 20),
        large.subarray(16 << 20),
      ].entries()) {
        const res = await request(put + (n + 1), b, alice);
        assert.equal(res.status, 200);
        parts.push(await res.json());
      }
      const finish = await request(
        drive + "/api/parts/finish?id=" + id,
        { parts },
        alice,
      );
      assert.equal(finish.status, 204);
      const i = (await list(alice)).find((i) => i.name === "video.mp4");
      const res = await request(drive + "/content/" + i.id, null, alice, {
        Range: "bytes=" + ((16 << 20) - 100) + "-",
      });
      assert.deepEqual(
        Buffer.from(await res.arrayBuffer()),
        large.subarray((16 << 20) - 100),
      );
    },
  );
  await t.test(
    "Go CLI, device approval, updates, downloads and deletion",
    async () => {
      const dir = await mkdtemp(path.resolve("test/cli-test-"));
      try {
        const cfg = path.join(dir, "config.json");
        const cli = async (...args) =>
          (
            await promisify(execFile)(path.resolve("../bin/pageup"), args, {
              env: { HOME: dir, PATH: process.env.PATH, PAGEUP_CONFIG: cfg },
              cwd: dir,
            })
          ).stdout.trim();
        const initial = JSON.parse(
          await cli("init", "--json", "--endpoint", base, "--name", "local"),
        );
        const info = await (
          await request(base + "/api/auth/device/start", {
            name: "local",
            public_key: initial.public_key,
          })
        ).json();
        const code = info.user_code;
        const confirm = await (
          await request(drive + "/api/device", { code }, alice)
        ).json();
        assert.equal(
          (
            await request(
              drive + "/api/device",
              { code, confirm: confirm.key },
              alice,
            )
          ).status,
          204,
        );
        assert.equal(
          (await (await request(base + "/api/auth/device/" + info.id)).json())
            .status,
          "approved",
        );
        assert.match(await cli("doctor"), /ok/);
        await writeFile(dir + "/page.html", "<title>Sample</title>A");
        const url = await cli("page.html");
        assert.match(await (await request(url)).text(), /Sample/);
        await writeFile(dir + "/page.html", "<title>Updated</title>B");
        await cli("update", url, "page.html");
        assert.match(await (await request(url)).text(), /Updated/);
        const archive = "d-019aa111-0000-7111-8111-000000000099";
        await db.prepare("INSERT INTO items(id,account,kind,name,owner,updated) VALUES (?,?,'folder','PR artifacts','system:pr-artifacts',?)")
          .bind(archive,account("alice"),new Date().toISOString()).run();
        await writeFile(dir+"/after-list.png","test");
        const proof=await cli("file","after-list.png");
        assert.equal((await list(alice)).find(i=>i.url===proof).parent,archive);
        assert.equal(await (await request(proof)).text(),"test");
        assert.equal((await edit("move",(await list(alice)).find(i=>i.url===proof).id,{parent:""})).status,204);
        await writeFile(dir+"/after-list.png","update");
        await cli("update",proof,"after-list.png");
        assert.equal((await list(alice)).find(i=>i.url===proof).parent,"");
        const name = "sample + ü.txt";
        await writeFile(path.join(dir, name), "one");
        const link = await cli("file", name);
        assert.equal(await (await request(link)).text(), "one");
        await writeFile(path.join(dir, name), "two");
        await cli("update", link, name);
        assert.equal(await (await request(link)).text(), "two");
        assert.equal(
          (await list(alice)).find((i) => i.url === link).revision,
          2,
        );
        await cli("delete", link);
        assert.equal((await request(link)).status, 404);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
  await t.test(
    "Jev suggests only for the current account and applies reviewed moves atomically",
    async () => {
      const dirs = await (
        await request(
          drive + "/api/folders",
          { paths: ["Reports/Documents"] },
          alice,
        )
      ).json();
      const foreign = await (
        await request(drive + "/api/folders", { paths: ["Confidential"] }, bob)
      ).json();
      const first = await upload(
        "file",
        "plan for name@example.test v2.txt",
        "hidden contents",
      );
      const second = await upload("file", "plan for 2026.txt", "body");
      const suggest = (ids, cookie = alice) =>
        request(drive + "/api/organize/suggest", { ids }, cookie);
      const apply = (moves) =>
        request(drive + "/api/organize/apply", { moves }, alice);
      assert.equal((await suggest([first], bob)).status, 409);
      assert.equal((await suggest([first, first])).status, 409);
      assert.equal(jev.length, 0);
      const offer = await suggest([first, second]);
      assert.equal(offer.status, 200);
      const { suggestions } = await offer.json();
      assert.equal(suggestions.length, 2);
      assert(suggestions.every((s) => s.parent === dirs["Reports/Documents"]));
      assert.equal(jev.length, 1);
      assert.match(JSON.stringify(jev), /plan for/);
      for (const secret of [
        "name@example.test",
        "hidden contents",
        "Confidential",
        first,
        dirs.Reports,
        account("alice"),
      ])
        assert(!JSON.stringify(jev).includes(secret));
      const moves = (await list(alice))
        .filter((i) => [first, second].includes(i.id))
        .map((i) => {
          assert.equal(i.parent, "");
          return {
            id: i.id,
            parent: dirs.Reports,
            name: i.name,
            revision: i.revision,
          };
        });
      for (const bad of [
        { parent: foreign.Confidential },
        { revision: 9 },
        { name: "stale" },
      ]) {
        assert.equal(
          (await apply([moves[0], { ...moves[1], ...bad }])).status,
          409,
        );
        assert(
          (await list(alice))
            .filter((i) => [first, second].includes(i.id))
            .every((i) => !i.parent),
        );
      }
      assert.equal((await apply(moves)).status, 204);
      assert(
        (await list(alice))
          .filter((i) => [first, second].includes(i.id))
          .every((i) => i.parent === dirs.Reports && !i.shared),
      );
      assert.equal((await suggest([first])).status, 409);
      assert.equal(jev.length, 1);
    },
  );
  await t.test(
    "thumbnails and versioned caching enforce isolation, immutability and logout cleanup",
    async () => {
      // Minimal valid 1x1 lossless WebP (RIFF....WEBP)
      const webp = Buffer.from(
        "UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
        "base64",
      );
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      );
      const siteId = await upload("html", "report.html", "<h1>Cached</h1>");
      const imgId = await upload("file", "photo.png", png);
      const vidId = await upload("file", "clip.mp4", "fake video bytes");

      const versioned = await request(
        drive + "/content/" + siteId + "?v=1",
        null,
        alice,
      );
      assert.equal(versioned.status, 200);
      assert.equal(
        versioned.headers.get("cache-control"),
        "private, max-age=31536000, immutable",
      );
      const unversioned = await request(
        drive + "/content/" + siteId,
        null,
        alice,
      );
      assert.equal(
        unversioned.headers.get("cache-control"),
        "private, no-store, no-transform",
      );
      const dl = await request(
        drive + "/content/" + siteId + "?v=1&download",
        null,
        alice,
      );
      assert.equal(
        dl.headers.get("cache-control"),
        "private, no-store, no-transform",
      );

      const imgThumb = await request(
        drive + "/thumb/" + imgId + "?v=1",
        null,
        alice,
      );
      assert.equal(imgThumb.status, 200);
      assert.equal(
        imgThumb.headers.get("cache-control"),
        "private, max-age=31536000, immutable",
      );
      const etag = imgThumb.headers.get("etag");
      assert.ok(etag);
      const notMod = await request(
        drive + "/thumb/" + imgId + "?v=1",
        null,
        alice,
        { "If-None-Match": etag },
      );
      assert.equal(notMod.status, 304);

      assert.equal(
        (await request(drive + "/api/thumb/" + siteId, "not-webp", alice))
          .status,
        400,
      );
      assert.equal(
        (await request(drive + "/api/thumb/" + siteId, webp, bob)).status,
        404,
      );
      assert.equal(
        (await request(drive + "/api/thumb/" + siteId, webp, alice)).status,
        204,
      );
      assert.equal(
        (await request(drive + "/api/thumb/" + vidId, webp, alice)).status,
        204,
      );
      const aliceItems = await list(alice);
      assert.equal(aliceItems.find((i) => i.id === siteId).thumb, true);
      assert.equal(aliceItems.find((i) => i.id === vidId).thumb, true);

      const siteThumb = await request(
        drive + "/thumb/" + siteId + "?v=1",
        null,
        alice,
      );
      assert.equal(siteThumb.status, 200);
      assert.equal(siteThumb.headers.get("content-type"), "image/webp");
      assert.equal(
        siteThumb.headers.get("cache-control"),
        "private, max-age=31536000, immutable",
      );
      assert.deepEqual(Buffer.from(await siteThumb.arrayBuffer()), webp);
      assert.equal(
        (await request(drive + "/thumb/" + siteId + "?v=1", null, bob)).status,
        404,
      );

      assert.equal((await edit("trash", siteId)).status, 204);
      assert.equal(
        (await request(drive + "/thumb/" + siteId + "?v=1", null, alice))
          .status,
        404,
      );

      const font = await request(drive + "/sans.woff2");
      assert.equal(font.headers.get("cache-control"), "public, max-age=86400");
      const js = await request(drive + "/drive.js");
      assert.equal(
        js.headers.get("cache-control"),
        "public, max-age=0, must-revalidate",
      );

      const tempSession = await login("alice");
      const out = await request(drive + "/auth/logout", {}, tempSession);
      assert.equal(out.status, 204);
      assert.equal(out.headers.get("clear-site-data"), '"cache"');
    },
  );
  await t.test("disabled accounts cannot use an earlier session", async () => {
    await db
      .prepare("UPDATE accounts SET enabled=0 WHERE id=?")
      .bind(account("bob"))
      .run();
    assert.equal(
      (await request(drive + "/api/library", null, bob)).status,
      401,
    );
    assert.equal(
      (await request(drive + "/auth/google", { token: "bob" })).status,
      403,
    );
  });
});
