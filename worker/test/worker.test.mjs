import { test } from "node:test";
import assert from "node:assert/strict";
import { runtime, account } from "./runtime.mjs";
import { mkdtemp, rm, writeFile, readFile, mkdir, rename } from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes, createHash } from "node:crypto";
import path from "node:path";
import { zipSync, unzipSync } from "fflate";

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
    "multipart upload assembles the same bytes across a range boundary with parallel parts",
    async () => {
      const partSize = 8 << 20;
      const large = randomBytes(partSize * 2 + 423);
      const started = await (
        await request(
          drive + "/api/parts/start",
          { name: "video.mp4", size: large.length },
          alice,
        )
      ).json();
      const { id } = started;
      assert.equal(started.partBytes, partSize);
      const put = drive + "/api/parts/put?id=" + id + "&part=";
      assert.equal((await request(put + 1, "x", bob)).status, 404);
      const chunks = [
        large.subarray(0, partSize),
        large.subarray(partSize, partSize * 2),
        large.subarray(partSize * 2),
      ];
      const parts = await Promise.all(
        chunks.map(async (b, n) => {
          const res = await request(put + (n + 1), b, alice);
          assert.equal(res.status, 200);
          return res.json();
        }),
      );
      const finish = await request(
        drive + "/api/parts/finish?id=" + id,
        { parts },
        alice,
      );
      assert.equal(finish.status, 204);
      const i = (await list(alice)).find((i) => i.name === "video.mp4");
      const res = await request(drive + "/content/" + i.id, null, alice, {
        Range: "bytes=" + (partSize * 2 - 100) + "-",
      });
      assert.deepEqual(
        Buffer.from(await res.arrayBuffer()),
        large.subarray(partSize * 2 - 100),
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
  await t.test(
    "Cubby desktop API supports PKCE sign-in, folder sync tree, CRUD, transfers and isolation",
    async () => {
      assert.equal(
        await (await request(drive + "/cubby/api/health")).text(),
        "ok",
      );

      // Login page rejects non-loopback redirects and serves SPA for valid PKCE requests.
      assert.equal(
        (
          await request(
            drive +
              "/cubby/auth/login?app_redirect=https://evil.example/cb&state=12345678&code_challenge=" +
              "a".repeat(43),
          )
        ).status,
        400,
      );
      const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
      const challenge = createHash("sha256")
        .update(verifier)
        .digest("base64url");
      const state = "state-value-12345";
      const appRedirect = "http://127.0.0.1:49152/cb";
      const loginPage = await request(
        drive +
          "/cubby/auth/login?" +
          new URLSearchParams({
            app_redirect: appRedirect,
            state,
            code_challenge: challenge,
            code_challenge_method: "S256",
          }),
      );
      assert.equal(loginPage.status, 200);
      assert.match(await loginPage.text(), /Whagons Drive/);

      // Unauthenticated approve is rejected; signed-in approve issues one-time handoff code.
      assert.equal(
        (
          await request(drive + "/cubby/auth/approve", {
            app_redirect: appRedirect,
            state,
            code_challenge: challenge,
            code_challenge_method: "S256",
          })
        ).status,
        401,
      );
      const approved = await request(
        drive + "/cubby/auth/approve",
        {
          app_redirect: appRedirect,
          state,
          code_challenge: challenge,
          code_challenge_method: "S256",
        },
        alice,
      );
      assert.equal(approved.status, 200);
      const redir = new URL((await approved.json()).redirect);
      assert.equal(redir.origin + redir.pathname, appRedirect);
      assert.equal(redir.searchParams.get("state"), state);
      const code = redir.searchParams.get("code");
      assert.ok(code);

      // Wrong verifier fails and consumes the one-time handoff code.
      const cubbyFetch = (p, method = "GET", body = null, token = "", extra = {}) =>
        mf.dispatchFetch(drive + "/cubby" + p, {
          method,
          headers: {
            ...(token ? { Authorization: "Bearer " + token } : {}),
            ...(body != null && !(body instanceof Uint8Array)
              ? { "Content-Type": "application/json" }
              : {}),
            ...extra,
          },
          body:
            body == null
              ? null
              : body instanceof Uint8Array
                ? body
                : JSON.stringify(body),
          redirect: "manual",
        });

      assert.equal(
        (
          await cubbyFetch("/auth/token", "POST", {
            grant_type: "authorization_code",
            code,
            code_verifier: "wrong-verifier",
          })
        ).status,
        400,
      );

      // Issue a fresh code and redeem with the real verifier.
      const approved2 = await (
        await request(
          drive + "/cubby/auth/approve",
          {
            app_redirect: appRedirect,
            state,
            code_challenge: challenge,
            code_challenge_method: "S256",
          },
          alice,
        )
      ).json();
      const code2 = new URL(approved2.redirect).searchParams.get("code");
      const tokRes = await cubbyFetch("/auth/token", "POST", {
        grant_type: "authorization_code",
        code: code2,
        code_verifier: verifier,
      });
      assert.equal(tokRes.status, 200);
      const tok = await tokRes.json();
      assert.equal(tok.email, "alice@example.org");
      assert.ok(tok.access_token && tok.refresh_token);

      // Refresh token issues a new access token.
      const refRes = await cubbyFetch("/auth/token", "POST", {
        grant_type: "refresh_token",
        refresh_token: tok.refresh_token,
      });
      assert.equal(refRes.status, 200);
      const access = (await refRes.json()).access_token;

      // Result page renders cleanly.
      const resPage = await request(drive + "/cubby/auth/result?why=ok");
      assert.equal(resPage.status, 200);
      assert.match(await resPage.text(), /You&#39;re signed in/);

      // /api/me exposes My Drive (and PR Artifacts because Alice has an archive folder).
      const me = await (await cubbyFetch("/api/me", "GET", null, access)).json();
      assert.equal(me.email, "alice@example.org");
      assert.ok(me.roots.some((r) => r.id === "my-drive"));
      assert.ok(me.roots.some((r) => r.id === "pr-artifacts"));

      // mkdir + single PUT upload + download + tree + overwrite preserving item ID & share link.
      assert.equal(
        (
          await cubbyFetch(
            "/api/mkdir",
            "POST",
            { root: "my-drive", path: "SyncRoot/Docs" },
            access,
          )
        ).status,
        200,
      );
      const payload1 = Buffer.from("hello whagons sync v1");
      const plan1 = await (
        await cubbyFetch(
          "/api/upload",
          "POST",
          { root: "my-drive", path: "SyncRoot/Docs/hello.txt", size: payload1.length },
          access,
        )
      ).json();
      assert.equal(plan1.kind, "single");
      const put1 = await mf.dispatchFetch(plan1.url, {
        method: "PUT",
        headers: { "Content-Length": String(payload1.length) },
        body: payload1,
      });
      assert.equal(put1.status, 200);
      assert.ok(put1.headers.get("etag"));

      // Share the file in web Drive, then overwrite via Cubby and verify ID + share survive!
      const created = (await list(alice)).find((i) => i.name === "hello.txt");
      assert.ok(created);
      assert.equal((await edit("share", created.id, { value: true })).status, 204);

      const payload2 = Buffer.from("hello whagons sync v2 updated!");
      const plan2 = await (
        await cubbyFetch(
          "/api/upload",
          "POST",
          { root: "my-drive", path: "SyncRoot/Docs/hello.txt", size: payload2.length },
          access,
        )
      ).json();
      assert.equal(
        (
          await mf.dispatchFetch(plan2.url, {
            method: "PUT",
            headers: { "Content-Length": String(payload2.length) },
            body: payload2,
          })
        ).status,
        200,
      );
      const updated = (await list(alice)).find((i) => i.id === created.id);
      assert.equal(updated.revision, 2);
      assert.equal(updated.shared, true);

      // Download via Cubby transfer URL matches v2 bytes.
      const dl = await (
        await cubbyFetch(
          "/api/download",
          "POST",
          { root: "my-drive", path: "SyncRoot/Docs/hello.txt" },
          access,
        )
      ).json();
      assert.equal(dl.size, payload2.length);
      assert.deepEqual(
        Buffer.from(await (await mf.dispatchFetch(dl.url)).arrayBuffer()),
        payload2,
      );

      // Multipart upload (> 8 MiB) assembles cleanly.
      const big = randomBytes((8 << 20) + 1234);
      const mpPlan = await (
        await cubbyFetch(
          "/api/upload",
          "POST",
          { root: "my-drive", path: "SyncRoot/big.bin", size: big.length },
          access,
        )
      ).json();
      assert.equal(mpPlan.kind, "multipart");
      assert.equal(mpPlan.part_urls.length, 2);
      const parts = [];
      for (const [idx, chunk] of [
        big.subarray(0, 8 << 20),
        big.subarray(8 << 20),
      ].entries()) {
        const pr = await mf.dispatchFetch(mpPlan.part_urls[idx], {
          method: "PUT",
          headers: { "Content-Length": String(chunk.length) },
          body: chunk,
        });
        assert.equal(pr.status, 200);
        parts.push({ number: idx + 1, etag: pr.headers.get("etag") });
      }
      assert.equal(
        (
          await cubbyFetch(
            "/api/upload/complete",
            "POST",
            {
              root: "my-drive",
              path: "SyncRoot/big.bin",
              upload_id: mpPlan.upload_id,
              parts,
            },
            access,
          )
        ).status,
        200,
      );
      const bigDl = await (
        await cubbyFetch(
          "/api/download",
          "POST",
          { root: "my-drive", path: "SyncRoot/big.bin" },
          access,
        )
      ).json();
      assert.deepEqual(
        Buffer.from(await (await mf.dispatchFetch(bigDl.url)).arrayBuffer()),
        big,
      );

      // Rename/move and recursive tree snapshot.
      assert.equal(
        (
          await cubbyFetch(
            "/api/move",
            "POST",
            {
              root: "my-drive",
              from: "SyncRoot/Docs/hello.txt",
              to: "SyncRoot/hello-renamed.txt",
            },
            access,
          )
        ).status,
        200,
      );
      const tree = await (
        await cubbyFetch("/api/tree?root=my-drive", "GET", null, access)
      ).json();
      assert.ok(tree.entries.some((e) => e.path === "SyncRoot/hello-renamed.txt" && e.id === created.id));
      assert.ok(tree.entries.some((e) => e.path === "SyncRoot/big.bin"));
      assert.ok(!tree.entries.some((e) => e.path === "SyncRoot/Docs/hello.txt"));

      // Recursive delete trashes nested folder cleanly without hitting empty_folder trigger.
      const delRes = await (
        await cubbyFetch(
          "/api/delete",
          "POST",
          { root: "my-drive", paths: ["SyncRoot"] },
          access,
        )
      ).json();
      assert.equal(delRes.ok, true);
      assert.ok(delRes.deleted >= 4);
      const treeAfter = await (
        await cubbyFetch("/api/tree?root=my-drive", "GET", null, access)
      ).json();
      assert.ok(!treeAfter.entries.some((e) => e.path.startsWith("SyncRoot")));

      // Logout revokes both access and refresh tokens.
      assert.equal(
        (
          await cubbyFetch(
            "/auth/logout",
            "POST",
            { refresh_token: tok.refresh_token },
            access,
          )
        ).status,
        200,
      );
      assert.equal((await cubbyFetch("/api/me", "GET", null, access)).status, 401);
      assert.equal(
        (
          await cubbyFetch("/auth/token", "POST", {
            grant_type: "refresh_token",
            refresh_token: tok.refresh_token,
          })
        ).status,
        401,
      );

      // Account isolation: Bob's Cubby session cannot see Alice's Drive items.
      const bobApproved = await (
        await request(
          drive + "/cubby/auth/approve",
          {
            app_redirect: appRedirect,
            state,
            code_challenge: challenge,
            code_challenge_method: "S256",
          },
          bob,
        )
      ).json();
      const bobCode = new URL(bobApproved.redirect).searchParams.get("code");
      const bobTok = await (
        await cubbyFetch("/auth/token", "POST", {
          grant_type: "authorization_code",
          code: bobCode,
          code_verifier: verifier,
        })
      ).json();
      const bobTree = await (
        await cubbyFetch("/api/tree?root=my-drive", "GET", null, bobTok.access_token)
      ).json();
      assert.deepEqual(
        bobTree.entries.map((e) => e.path),
        ["Confidential"],
      );

      // End-to-end test with the real compiled whagons-drive binary when present.
      const desktopBin = path.resolve("../desktop/target/debug/whagons-drive");
      if (existsSync(desktopBin)) {
        const syncDir = await mkdtemp(path.resolve("test/desktop-sync-"));
        try {
          const cfgDir = path.join(syncDir, "config");
          const localDir = path.join(syncDir, "WhagonsDrive");
          await mkdir(cfgDir, { recursive: true });
          await mkdir(localDir, { recursive: true });

          // Seed a real PKCE session for Alice inside the isolated desktop config dir.
          const e2eApproved = await (
            await request(
              drive + "/cubby/auth/approve",
              {
                app_redirect: appRedirect,
                state,
                code_challenge: challenge,
                code_challenge_method: "S256",
              },
              alice,
            )
          ).json();
          const e2eCode = new URL(e2eApproved.redirect).searchParams.get("code");
          const e2eTok = await (
            await cubbyFetch("/auth/token", "POST", {
              grant_type: "authorization_code",
              code: e2eCode,
              code_verifier: verifier,
            })
          ).json();
          await writeFile(
            path.join(cfgDir, "session.json"),
            JSON.stringify({
              refresh_token: e2eTok.refresh_token,
              email: e2eTok.email,
            }),
          );

          const runDesktop = async (...args) =>
            (
              await promisify(execFile)(desktopBin, args, {
                env: {
                  ...process.env,
                  HOME: syncDir,
                  XDG_STATE_HOME: path.join(syncDir, "state"),
                  XDG_CACHE_HOME: path.join(syncDir, "cache"),
                  WHAGONS_DRIVE_CONFIG_DIR: cfgDir,
                  WHAGONS_DRIVE_SERVER: drive + "/cubby",
                },
              })
            ).stdout.trim();

          await runDesktop("--add-folder", localDir, "--root", "my-drive");

          // Upload a remote file via web Drive and create a local file + OS junk file.
          const remoteFolders = await (
            await request(
              drive + "/api/folders",
              { paths: ["RemoteSync"] },
              alice,
            )
          ).json();
          const briefRes = await request(
            drive +
              "/api/upload?" +
              new URLSearchParams({
                kind: "file",
                name: "brief.txt",
                parent: remoteFolders.RemoteSync,
              }),
            "remote brief v1",
            alice,
          );
          assert.equal(briefRes.status, 201);
          await writeFile(path.join(localDir, "local-note.txt"), "from desktop v1");
          await writeFile(path.join(localDir, ".DS_Store"), "mac junk");

          // 1. First two-way sync pass pulls remote brief and pushes local note.
          await runDesktop("--sync-once");
          assert.equal(
            await readFile(path.join(localDir, "RemoteSync/brief.txt"), "utf8"),
            "remote brief v1",
          );
          const aliceItems1 = await list(alice);
          const localNote = aliceItems1.find(
            (i) => i.name === "local-note.txt" && !i.trashed,
          );
          assert.ok(localNote);
          assert.equal(
            await (await request(drive + "/content/" + localNote.id, null, alice)).text(),
            "from desktop v1",
          );
          assert.ok(!aliceItems1.some((i) => i.name === ".DS_Store"));

          // 2. Share local-note.txt in web Drive, rename it locally -> preserves ID & sharing!
          assert.equal((await edit("share", localNote.id, { value: true })).status, 204);
          await rename(
            path.join(localDir, "local-note.txt"),
            path.join(localDir, "local-renamed.txt"),
          );
          await runDesktop("--sync-once");
          const renamed = (await list(alice)).find((i) => i.id === localNote.id);
          assert.equal(renamed.name, "local-renamed.txt");
          assert.equal(renamed.shared, true);

          // 3. Local edit updates the same Drive item revision in-place.
          await writeFile(path.join(localDir, "local-renamed.txt"), "from desktop v2");
          await runDesktop("--sync-once");
          const edited = (await list(alice)).find((i) => i.id === localNote.id);
          assert.equal(edited.revision, 2);
          assert.equal(edited.shared, true);
          assert.equal(
            await (await request(drive + "/content/" + localNote.id, null, alice)).text(),
            "from desktop v2",
          );

          // 4. Local delete moves the Drive file to Trash.
          await rm(path.join(localDir, "local-renamed.txt"));
          await runDesktop("--sync-once");
          const trashed = (await list(alice)).find((i) => i.id === localNote.id);
          assert.equal(trashed.trashed, true);
          assert.equal(trashed.shared, false);
        } finally {
          await rm(syncDir, { recursive: true, force: true });
        }
      }
    },
  );
  await t.test(
    "private sharing by email enforces viewer/editor roles, folder inheritance, instant revocation, desktop sync and desktop downloads",
    async () => {
      const bucket = await mf.getR2Bucket("BUCKET");
      // Desktop app downloads: require auth, whitelist filenames, appear in /api/library.
      const dmgBytes = Buffer.from("fake-macos-dmg-binary");
      await bucket.put("desktop/whagons-drive-macos-arm64.dmg", dmgBytes);
      assert.equal(
        (await request(drive + "/downloads/desktop/whagons-drive-macos-arm64.dmg")).status,
        401,
      );
      assert.equal(
        (await request(drive + "/downloads/desktop/evil.exe", null, alice)).status,
        404,
      );
      const dlDesktop = await request(
        drive + "/downloads/desktop/whagons-drive-macos-arm64.dmg",
        null,
        alice,
      );
      assert.equal(dlDesktop.status, 200);
      assert.match(dlDesktop.headers.get("content-disposition"), /attachment/);
      assert.deepEqual(Buffer.from(await dlDesktop.arrayBuffer()), dmgBytes);
      const aliceLib = await (
        await request(drive + "/api/library", null, alice)
      ).json();
      assert.ok(
        aliceLib.desktopDownloads.some(
          (d) =>
            d.platform === "macos-arm64" &&
            d.url === "/downloads/desktop/whagons-drive-macos-arm64.dmg",
        ),
      );

      // Private folder + file created by Alice.
      const dirs = await (
        await request(
          drive + "/api/folders",
          { paths: ["SharedProject/Specs", "PrivateVault"] },
          alice,
        )
      ).json();
      const specRes = await request(
        drive +
          "/api/upload?" +
          new URLSearchParams({
            kind: "file",
            name: "secret-spec.txt",
            parent: dirs["SharedProject/Specs"],
          }),
        "confidential spec v1",
        alice,
      );
      assert.equal(specRes.status, 201);
      const specId = "f-" + (await specRes.json()).id;

      // Before sharing: Bob cannot read and public link is 404.
      assert.equal(
        (await request(drive + "/content/" + specId, null, bob)).status,
        404,
      );
      assert.equal(
        (await request(base + "/f/" + specId.slice(2) + "/secret-spec.txt")).status,
        404,
      );

      // Unknown email and self-sharing are rejected.
      assert.equal(
        (
          await request(
            drive + "/api/shares/add",
            { item: dirs.SharedProject, email: "nobody@example.org", role: "viewer" },
            alice,
          )
        ).status,
        404,
      );
      assert.equal(
        (
          await request(
            drive + "/api/shares/add",
            { item: dirs.SharedProject, email: "alice@example.org", role: "viewer" },
            alice,
          )
        ).status,
        400,
      );

      // Share folder with Bob as viewer (by email).
      assert.equal(
        (
          await request(
            drive + "/api/shares/add",
            { item: dirs.SharedProject, email: "BOB@example.org", role: "viewer" },
            alice,
          )
        ).status,
        200,
      );

      // Public URL MUST remain 404 (private share never creates a public link).
      assert.equal(
        (await request(base + "/f/" + specId.slice(2) + "/secret-spec.txt")).status,
        404,
      );

      // Bob sees SharedProject and inherited Specs/secret-spec.txt with no-store caching.
      const bobLib1 = await (
        await request(drive + "/api/library", null, bob)
      ).json();
      const bobSpec = bobLib1.sharedItems.find((i) => i.id === specId);
      assert.ok(bobSpec);
      assert.equal(bobSpec.accessRole, "viewer");
      assert.equal(bobSpec.ownerEmail, "alice@example.org");
      assert.equal(bobSpec.sharedRoot, false);
      const bobRead = await request(
        drive + "/content/" + specId + "?v=1",
        null,
        bob,
      );
      assert.equal(bobRead.status, 200);
      assert.equal(
        bobRead.headers.get("cache-control"),
        "private, no-store, no-transform",
      );
      assert.equal(await bobRead.text(), "confidential spec v1");

      // Viewer cannot upload, mkdir, rename, trash, or enable public link.
      assert.equal(
        (
          await request(
            drive +
              "/api/upload?" +
              new URLSearchParams({
                kind: "file",
                name: "intrude.txt",
                parent: dirs["SharedProject/Specs"],
              }),
            "nope",
            bob,
          )
        ).status,
        403,
      );
      assert.equal((await edit("rename", specId, { name: "hacked.txt" }, bob)).status, 403);
      assert.equal((await edit("share", specId, { value: true }, bob)).status, 404);
      assert.equal((await edit("trash", specId, {}, bob)).status, 404);

      // Desktop/Cubby Shared with me for viewer: readable, write rejected.
      const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
      const challenge = createHash("sha256")
        .update(verifier)
        .digest("base64url");
      const bobApp = await (
        await request(
          drive + "/cubby/auth/approve",
          {
            app_redirect: "http://127.0.0.1:49155/cb",
            state: "share-state-1234",
            code_challenge: challenge,
            code_challenge_method: "S256",
          },
          bob,
        )
      ).json();
      const bobTok = await (
        await mf.dispatchFetch(drive + "/cubby/auth/token", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            grant_type: "authorization_code",
            code: new URL(bobApp.redirect).searchParams.get("code"),
            code_verifier: verifier,
          }),
        })
      ).json();
      const cubbyBob = (p, method = "GET", body = null) =>
        mf.dispatchFetch(drive + "/cubby" + p, {
          method,
          headers: {
            Authorization: "Bearer " + bobTok.access_token,
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          body: body ? JSON.stringify(body) : null,
        });
      const bobMe = await (await cubbyBob("/api/me")).json();
      assert.ok(bobMe.roots.some((r) => r.id === "shared-with-me"));
      const bobSharedTree = await (
        await cubbyBob("/api/tree?root=shared-with-me")
      ).json();
      assert.ok(
        bobSharedTree.entries.some(
          (e) => e.path === "SharedProject/Specs/secret-spec.txt",
        ),
      );
      assert.equal(
        (
          await cubbyBob("/api/upload", "POST", {
            root: "shared-with-me",
            path: "SharedProject/Specs/nope.txt",
            size: 4,
          })
        ).status,
        403,
      );
      // Issue a download token BEFORE revocation so we can test instant cutoff later.
      const preRevokeDl = await (
        await cubbyBob("/api/download", "POST", {
          root: "shared-with-me",
          path: "SharedProject/Specs/secret-spec.txt",
        })
      ).json();
      assert.equal(
        await (await mf.dispatchFetch(preRevokeDl.url)).text(),
        "confidential spec v1",
      );

      // Upgrade Bob to editor -> can upload & rename inside SharedProject, cannot trash/share/rename root.
      assert.equal(
        (
          await request(
            drive + "/api/shares/add",
            { item: dirs.SharedProject, email: "bob@example.org", role: "editor" },
            alice,
          )
        ).status,
        200,
      );
      const bobUp = await request(
        drive +
          "/api/upload?" +
          new URLSearchParams({
            kind: "file",
            name: "bob-collab.txt",
            parent: dirs["SharedProject/Specs"],
          }),
        "from bob editor",
        bob,
      );
      assert.equal(bobUp.status, 201);
      const bobCollabId = "f-" + (await bobUp.json()).id;
      assert.ok((await list(alice)).some((i) => i.id === bobCollabId));
      assert.equal(
        (await edit("rename", bobCollabId, { name: "bob-collab-v2.txt" }, bob))
          .status,
        204,
      );
      assert.equal(
        (await edit("rename", dirs.SharedProject, { name: "Hijacked" }, bob))
          .status,
        403,
      );
      assert.equal(
        (
          await cubbyBob("/api/delete", "POST", {
            root: "shared-with-me",
            paths: ["SharedProject/Specs/secret-spec.txt"],
          })
        ).status,
        403,
      );

      // Moving a file OUT of SharedProject into PrivateVault revokes Bob's access immediately.
      assert.equal(
        (await edit("move", bobCollabId, { parent: dirs.PrivateVault }, alice))
          .status,
        204,
      );
      assert.equal(
        (await request(drive + "/content/" + bobCollabId, null, bob)).status,
        404,
      );

      // Revoking Bob's share cuts off web AND previously-issued Cubby download URLs immediately.
      assert.equal(
        (
          await request(
            drive + "/api/shares/remove",
            { item: dirs.SharedProject, email: "bob@example.org" },
            alice,
          )
        ).status,
        204,
      );
      assert.equal(
        (await request(drive + "/content/" + specId, null, bob)).status,
        404,
      );
      assert.equal((await mf.dispatchFetch(preRevokeDl.url)).status, 404);
      const bobLibAfter = await (
        await request(drive + "/api/library", null, bob)
      ).json();
      assert.equal(bobLibAfter.sharedItems.length, 0);
    },
  );
  await t.test(
    "Drive Studio creates, edits and enforces ACLs on real .docx/.xlsx/.pptx/.md files and serves ArtCraft WASM from R2",
    async () => {
      const bucket = await mf.getR2Bucket("BUCKET");

      // 1. ArtCraft WASM R2 hosting: requires session, serves canonical assets, enforces craft CSP.
      await bucket.put("craft/wordcraft/index.html", "<html>WordCraft</html>");
      await bucket.put("craft/wordcraft/app-12345678.wasm", "raw-wasm");
      assert.equal(
        (await request(drive + "/_craft/wordcraft/")).status,
        401,
      );
      const craftHtml = await request(drive + "/_craft/wordcraft/", null, alice);
      assert.equal(craftHtml.status, 200);
      assert.match(
        craftHtml.headers.get("content-security-policy"),
        /'wasm-unsafe-eval'/,
      );
      const craftWasm = await request(
        drive + "/_craft/wordcraft/app-12345678.wasm",
        null,
        alice,
      );
      assert.equal(craftWasm.status, 200);
      assert.equal(craftWasm.headers.get("content-type"), "application/wasm");
      assert.equal(await craftWasm.text(), "raw-wasm");
      assert.equal(
        (await request(drive + "/_craft/wordcraft/..%2Fsecret", null, alice))
          .status,
        400,
      );
      const status = await (
        await request(drive + "/api/craft/status", null, alice)
      ).json();
      assert.equal(
        status.apps.find((a) => a.id === "wordcraft").installed,
        true,
      );
      assert.equal(
        status.apps.find((a) => a.id === "deckcraft").installed,
        false,
      );

      // 2. Create and round-trip real .docx, .xlsx, .pptx, and .md files.
      const docCreated = await (
        await request(
          drive + "/api/office/create",
          {
            kind: "docx",
            name: "Q4 Plan",
            data: {
              blocks: [
                { kind: "h1", text: "Q4 Launch Plan" },
                { kind: "p", text: "Ship Whagons Drive Studio." },
              ],
            },
          },
          alice,
        )
      ).json();
      assert.equal(docCreated.name, "Q4 Plan.docx");
      const rawDocx = new Uint8Array(
        await (
          await request(drive + "/content/" + docCreated.id, null, alice)
        ).arrayBuffer(),
      );
      const unzippedDocx = unzipSync(rawDocx);
      assert.ok(unzippedDocx["word/document.xml"]);

      const sheetCreated = await (
        await request(
          drive + "/api/office/create",
          {
            kind: "xlsx",
            name: "Budget",
            data: {
              name: "Q4",
              rows: [
                ["Item", "Cost"],
                ["Servers", "120"],
                ["Total", "=SUM(B2:B2)"],
              ],
            },
          },
          alice,
        )
      ).json();
      assert.equal(sheetCreated.name, "Budget.xlsx");
      const openedSheet = await (
        await request(drive + "/api/office/open/" + sheetCreated.id, null, alice)
      ).json();
      assert.equal(openedSheet.data.rows[2][1], "=SUM(B2:B2)");

      const deckCreated = await (
        await request(
          drive + "/api/office/create",
          {
            kind: "pptx",
            name: "Investor Deck",
            data: {
              slides: [
                { title: "Whagons Drive", body: "Cloud + Local Sync" },
                { title: "Security", body: "Private email sharing" },
              ],
            },
          },
          alice,
        )
      ).json();
      assert.equal(deckCreated.name, "Investor Deck.pptx");
      const openedDeck = await (
        await request(drive + "/api/office/open/" + deckCreated.id, null, alice)
      ).json();
      assert.equal(openedDeck.data.slides.length, 2);
      assert.equal(openedDeck.data.slides[1].title, "Security");

      // 3. ACLs: unshared Bob gets 404; viewer Bob can open but cannot save; editor Bob can save.
      assert.equal(
        (await request(drive + "/api/office/open/" + docCreated.id, null, bob))
          .status,
        404,
      );
      await request(
        drive + "/api/shares/add",
        { item: docCreated.id, email: "bob@example.org", role: "viewer" },
        alice,
      );
      const bobView = await (
        await request(drive + "/api/office/open/" + docCreated.id, null, bob)
      ).json();
      assert.equal(bobView.role, "viewer");
      assert.equal(
        (
          await request(
            drive + "/api/office/save/" + docCreated.id,
            { data: { blocks: [{ kind: "p", text: "unauthorized" }] } },
            bob,
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await request(
            drive + "/api/update/" + docCreated.id,
            new Uint8Array([1, 2, 3]),
            bob,
          )
        ).status,
        403,
      );

      // Upgrade Bob to editor -> can save in-place and bump revision!
      await request(
        drive + "/api/shares/add",
        { item: docCreated.id, email: "bob@example.org", role: "editor" },
        alice,
      );
      const bobSaved = await request(
        drive + "/api/office/save/" + docCreated.id,
        {
          data: {
            blocks: [
              { kind: "h1", text: "Q4 Launch Plan" },
              { kind: "p", text: "Updated by Bob." },
            ],
          },
        },
        bob,
      );
      assert.equal(bobSaved.status, 200);
      assert.equal((await bobSaved.json()).revision, 2);
      const afterEdit = await (
        await request(drive + "/api/office/open/" + docCreated.id, null, alice)
      ).json();
      assert.equal(afterEdit.data.blocks[1].text, "Updated by Bob.");

      // Raw binary update (ArtCraft WASM save path) bumps revision cleanly too.
      const binUp = await request(
        drive + "/api/update/" + docCreated.id,
        rawDocx,
        bob,
      );
      assert.equal(binUp.status, 200);
      assert.equal((await binUp.json()).revision, 3);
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
