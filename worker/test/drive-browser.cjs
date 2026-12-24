const { chromium } = require("playwright"),
  assert = require("node:assert/strict");
(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    args: ["--disable-gpu"],
  });
  const port = process.argv[2],
    base = "http://drive.localhost:" + port;
  try {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 940 },
    });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", (e) => {
      errors.push(e.message);
      console.error(e.message);
    });
    page.on("console", (m) => {
      if (m.type() === "error" && !m.text().includes("401"))
        console.error(m.text());
    });
    const cd = await page.context().newCDPSession(page);
    await cd.send("WebAuthn.enable");
    await cd.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    const b = (name, container = page) =>
      container.getByRole("button", { name, exact: true });
    const snap = async (name) => {
      await page.evaluate(() => document.fonts.ready);
      if (process.env.PAGEUP_SCREENSHOTS)
        await page.screenshot({
          path: process.env.PAGEUP_SCREENSHOTS + "/" + name + ".png",
        });
    };
    // Substitute only the popup provider in this ephemeral test browser.
    await page.route("https://www.gstatic.com/firebasejs/**", (route) =>
      route.fulfill({
        contentType: "text/javascript",
        body: route.request().url().endsWith("firebase-app.js")
          ? "export function getApps(){return []} export function initializeApp(){return {}}"
          : `export function getAuth(){return {}}
             export class GoogleAuthProvider {}
             export function signInWithPopup(){return {user:{getIdToken:()=>"alice"}}}
             export const inMemoryPersistence={};
             export function setPersistence(){}
             export function signOut(){}`,
      }),
    );
    await page.goto(base);
    await b("Continue with Google").waitFor();
    await snap("login");
    for (const [width, height] of [
      [390, 844],
      [1440, 940],
    ]) {
      await page.setViewportSize({ width, height });
      const box = await page.locator(".sign-in-card").boundingBox();
      assert.ok(Math.abs(box.x + box.width / 2 - width / 2) < 2);
      assert.ok(Math.abs(box.y + box.height / 2 - height / 2) < 2);
      if (width === 390) {
        await b("Appearance").click();
        await b("Dark mode").click();
        await page.waitForFunction(
          () => document.querySelector(".login-theme .ico").getBBox().width > 0,
        );
        for (const btn of await page.locator(".sign-in-card .btn").all()) {
          const [fg, bg] = await btn.evaluate((el) => {
            const style = getComputedStyle(el);
            return [style.color, style.backgroundColor].map((rgb) =>
              Number(rgb.match(/\d+/)[0]),
            );
          });
          assert.ok(Math.abs(fg - bg) > 140);
        }
        await snap("login-dark");
        await b("Appearance").click();
        await b("Use system theme").click();
      }
    }
    const uid = "alice";
    const api = async (path, body) =>
      page.evaluate(
        async ({ path, body }) => {
          let r = await fetch(path, {
            method: "POST",
            headers: { "X-Pageup-Drive": "1" },
            body: typeof body === "string" ? body : JSON.stringify(body),
          });
          if (!r.ok) throw Error(r.status + " " + (await r.text()));
          if (r.status !== 204) return r.json();
        },
        { path, body },
      );
    await b("Continue with Google").click();
    await b("Save a passkey").waitFor();
    await b("Not now").click();
    await b("Upload").waitFor();
    await snap("empty");
    await b("Account and passkeys").click();
    await b("Add passkey").click();
    await page
      .locator("dialog")
      .waitFor({ state: "hidden" })
      .catch(async (e) => {
        console.log(await page.locator("dialog").innerText());
        throw e;
      });
    await b("Account and passkeys").click();
    await b("Sign out").click();
    await b("Sign in with a passkey").click();
    await b("Upload")
      .waitFor()
      .catch(async (e) => {
        console.log(await page.locator("body").innerText());
        throw e;
      });
    console.log("passkey login OK");
    for (const name of [
      "Design assets",
      "Client work",
      "Reports",
      "Personal",
    ]) {
      await b("Create folder").click();
      await page.locator("#name").fill(name);
      await b("Create folder", page.locator("dialog")).click();
      await page.locator("dialog").waitFor({ state: "hidden" });
    }
    const records = [
      ["Autumn launch plan.html", "html"],
      ["Quarterly overview.pdf", "file"],
      ["Research notes.md", "file"],
      ["Brand kit.zip", "file"],
      ["Lake Civic dashboard.html", "html"],
      ["Team expenses.csv", "file"],
      ["Product walkthrough.mp4", "file"],
      ["Offsite photos.zip", "file"],
    ];
    for (const [name, kind] of records.reverse()) {
      const r = await api(
        "/api/upload?" + new URLSearchParams({ name, kind }),
        kind === "html"
          ? "<title>" +
              name.slice(0, -5) +
              "</title><style>body{margin:0;padding:100px;background:" +
              (name.startsWith("Lake") ? "#173653;color:white" : "#ffbc87;color:#493110") +
              ";font:48px system-ui}</style><h1>" +
              name.slice(0, -5) +
              "</h1>"
          : "Hello world\n".repeat(5000),
      );
      const id = (kind === "html" ? "p-" : "f-") + r.id;
      if (
        !name.startsWith("Quarterly") &&
        !name.startsWith("Product") &&
        !name.startsWith("Brand")
      )
        await api("/api/edit", { action: "share", value: true, ids: [id] });
      if (name.startsWith("Autumn") || name.startsWith("Research"))
        await api("/api/edit", { action: "star", value: true, ids: [id] });
    }
    await page.reload();
    await page.locator(".row").first().waitFor();
    await snap("desktop");
    await b("Appearance").click();
    await b("Dark mode").click();
    await page.reload();
    await page.locator(".row").first().waitFor();
    assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
    await snap("dark");
    await page.goto(base + "/#sites");
    const ready = (selector) =>
      page.frameLocator(selector).first().locator("h1").waitFor();
    const gallery = ".site-gallery .page-shot iframe";
    await ready(gallery);
    assert.equal(await page.locator(gallery).count(), 2);
    assert.equal(await page.locator(gallery).first().getAttribute("sandbox"), "");
    await snap("sites");
    await page.locator(".site-card").first().click({ position: { x: 100, y: 70 } });
    await ready("dialog iframe");
    await b("Close").click();
    await b("List view").click();
    await page.reload();
    await ready(".row .page-shot iframe");
    await snap("sites-list");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator(".row .open small").filter({ hasText: "Shared" }).first().waitFor();
    await ready(".row .page-shot iframe");
    await snap("sites-list-phone");
    await b("Grid view").click();
    await ready(gallery);
    await snap("sites-phone");
    assert(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
    await page.setViewportSize({ width: 1440, height: 940 });
    await page.goto(base + "/");
    await page.locator(".row").first().waitFor();
    await b("Appearance").click();
    await b("Use system theme").click();
    assert.equal(await page.locator("html").getAttribute("data-theme"), null);
    await b("Grid view").click();
    await page.waitForLoadState("networkidle");
    await snap("grid");
    await b("List view").click();
    for (const width of [390, 320, 820, 1100]) {
      await page.setViewportSize({ width, height: 844 });
      await snap("m" + width);
      assert(
        await page.evaluate(() => document.body.scrollWidth <= innerWidth),
        "overflow " + width,
      );
    }
    await page.setViewportSize({ width: 1300, height: 900 });
    await b("Organize with Jev").click();
    await b("Suggest folders").click();
    await b("Move 8 files").waitFor();
    await snap("review");
    await page.setViewportSize({ width: 390, height: 844 });
    await snap("review-phone");
    assert(
      await page
        .locator("dialog")
        .evaluate((el) => el.scrollWidth <= el.clientWidth),
    );
    await b("Cancel").click();
    assert.equal(await page.locator(".row").count(), 8);
    await page.setViewportSize({ width: 1300, height: 900 });
    await b("Organize with Jev").click();
    await b("Suggest folders").click();
    await b("Move 8 files").waitFor();
    const choices = page.locator(".choice-line select");
    for (const choice of await choices.all()) {
      if (
        (await choice.getAttribute("aria-label")) !==
        "Folder for Quarterly overview.pdf"
      )
        await choice.selectOption("");
    }
    await b("Move one file").click();
    await page.locator("dialog").waitFor({ state: "hidden" });
    assert.equal(await page.locator(".row").count(), 7);
    console.log("Jev preview, cancel, manual override and apply OK");
    await b("More options for Autumn launch plan").click();
    await b("Set subdomain").click();
    if (await page.locator("select#alias").count())
      await page.locator("#alias").selectOption(uid);
    else await page.locator("#alias").fill(uid);
    await b("Save subdomain").click();
    await page
      .locator(".row")
      .getByText(uid + ".sites.localhost", { exact: true })
      .waitFor();
    const pub = await page.request.get(
      "http://" + uid + ".sites.localhost:" + port + "/",
    );
    assert.equal(pub.status(), 200);
    await b("More options for Research notes.md").click();
    await b("Move to…").click();
    const dest = await page
      .locator("#parent option")
      .nth(1)
      .getAttribute("value");
    await page.locator("#parent").selectOption(dest);
    await b("Move").click();
    await page
      .locator(".row")
      .getByText("Research notes.md")
      .waitFor({ state: "hidden" });
    await page.locator("#search").fill("Research notes");
    await page.locator(".row").getByText("Research notes.md").click();
    await page
      .locator("pre")
      .getByText(/Hello world/)
      .first()
      .waitFor();
    await b("Close").click();
    await page.locator("#search").fill("");
    assert.match(await page.title(), /Whagons Drive/);
    assert.match(await page.locator("#sidebar .brand").innerText(), /Whagons Drive/);
    // Verify video preview cleans up <video> playback and DOM when modal closes.
    await page.locator(".row").getByText("Product walkthrough.mp4").click();
    await page.locator("dialog video").waitFor();
    await b("Close").click();
    await page.locator("dialog").waitFor({ state: "hidden" });
    assert.equal(await page.locator("dialog video").count(), 0);
    assert.equal(await page.evaluate(() => document.querySelector("dialog").children.length), 0);
    await page.locator(".row").getByText("Product walkthrough.mp4").click();
    await page.locator("dialog video").waitFor();
    await page.keyboard.press("Escape");
    await page.locator("dialog").waitFor({ state: "hidden" });
    assert.equal(await page.locator("dialog video").count(), 0);
    await b("Upload").click();
    const picker = page.waitForEvent("filechooser");
    await b("Files or HTML pages").click();
    await (
      await picker
    ).setFiles({
      name: "Hello.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("uploaded"),
    });
    await page
      .locator(".row")
      .getByText("Hello.txt", { exact: true })
      .waitFor();
    await b("More options for Hello.txt").click();
    await b("Sharing & links").click();
    await b("Share by link").click();
    const url = await page.locator("#link").inputValue();
    assert.equal(await (await page.request.get(url)).text(), "uploaded");
    await b("Make private").click();
    await b("Share by link").waitFor();
    assert.equal((await page.request.get(url)).status(), 404);
    await b("Close").click();
    await b("More options for Hello.txt").click();
    await b("Move to trash").click();
    await b("Move to trash", page.locator("dialog")).click();
    await page
      .locator(".row")
      .getByText("Hello.txt", { exact: true })
      .waitFor({ state: "hidden" });
    await page.getByText("Trash", { exact: true }).click();
    await b("Restore").click();
    await page.getByText("Trash is empty").waitFor();
    await page.goto(base);
    await b("Upload").click();
    const dirPicker = page.waitForEvent("filechooser");
    await b("Upload folder").click();
    const fs = require("node:fs"),
      path = require("node:path");
    const dir = fs.mkdtempSync(path.resolve("drive-browser-test-"));
    try {
      fs.mkdirSync(path.join(dir, "Nested"));
      fs.writeFileSync(path.join(dir, "Nested", "imported.txt"), "notes");
      await (await dirPicker).setFiles(dir);
      await page.getByText("Uploaded privately", { exact: true }).waitFor();
      await page.locator("#search").fill("imported.txt");
      await page.locator(".row").getByText("imported.txt").waitFor();
      assert((await page.locator(".row").innerText()).includes("Nested"));
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
    await page.goto(base + "/auth");
    await page.getByLabel("Device code").waitFor();
    await b("Close").click();
    await b("Account and passkeys").click();
    await b("Remove").click();
    await b("Remove", page.locator("dialog")).click();
    await b("Add passkey").waitFor();
    assert.equal(await b("Remove").count(), 0);
    if (process.env.PAGEUP_LARGE_TEST) {
      await b("Sign out").click();
      await b("Continue with Google").waitFor();
      await api("/auth/google", { token: "bob" });
      await page.goto(base);
      await page.getByText("Recent files", { exact: false }).first().waitFor();
      assert.equal(await page.locator(".row").count(), 12);
      assert.equal(await page.locator(".folder").count(), 8);
      await snap("organized");
      const proof=page.locator(".row").getByText("after-list.png");
      assert.equal(await proof.count(),0);
      for (const name of ["Recent","Shared links"]) {
        await page.getByRole("link",{name,exact:true}).click();
        await page.getByRole("heading",{name,exact:true}).waitFor();
        assert.equal(await proof.count(),0);
      }
      await page.getByRole("link",{name:"PR artifacts"}).click();
      await proof.waitFor();
      await page.getByRole("link",{name:"My drive",exact:true}).first().click();
      await page.getByText("Recent files",{exact:false}).first().waitFor();
      const query =
        "https://retired.example.org/f/019aa111-0000-7111-8111-000000004000/old.txt";
      await page.locator("#search").fill(query);
      await b("More options for Meeting notes 4000.txt").click();
      await b("Show in folder").click();
      await page.getByText("Page 9 of 9").waitFor();
      assert.equal(
        await page.evaluate(
          () => document.activeElement.innerText.split("\n")[0],
        ),
        "Meeting notes 4000.txt",
      );
      await b("Previous page").click();
      await page.getByText("Page 8 of 9").waitFor();
      await b("Next page").click();
      await b("More options for Meeting notes 4000.txt").click();
      await b("Rename").click();
      await page.locator("#name").fill("Old meeting summary");
      await b("Save").click();
      await page.locator("#search").fill("Old meeting summary");
      await page.locator(".row").getByText("Old meeting summary").waitFor();
      await page.locator("#search").fill("Autumn launch plan");
      await page.getByText("No matches").waitFor();
      console.log(
        "4000-item library, old URL search, pagination and account switch OK",
      );
    }
    for (let n = 0; n < 24; n++) {
      await api("/api/upload?kind=html&name=site-" + n + ".html", "<h1>Example " + n + "</h1>");
    }
    await page.goto(base + "/#sites");
    await page.reload();
    const cards = page.locator(".site-card");
    await cards.first().locator("iframe").waitFor();
    assert(await cards.count() >= 24);
    assert.equal(await cards.last().locator("iframe").count(), 0);
    await cards.last().scrollIntoViewIfNeeded();
    await cards.last().locator("iframe").waitFor();
    await cards.first().locator("iframe").waitFor({ state: "detached" });

    // Seed WebP thumbnails for a site and a video, and verify cached <img>
    // thumbnails never reload when scrolling down and back up or selecting.
    const webpBase64 = "UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=";
    const uploadThumb = async (id) =>
      page.evaluate(
        async ({ id, b64 }) => {
          const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
          const r = await fetch("/api/thumb/" + id, {
            method: "POST",
            headers: { "Content-Type": "image/webp", "X-Pageup-Drive": "1" },
            body: bin,
          });
          if (!r.ok) throw Error("thumb " + r.status);
        },
        { id, b64: webpBase64 },
      );
    const thumbSite = await api(
      "/api/upload?kind=html&name=cached-site.html",
      "<h1>Cached Site</h1>",
    );
    const thumbSiteId = "p-" + thumbSite.id;
    await uploadThumb(thumbSiteId);
    const thumbVid = await api(
      "/api/upload?kind=file&name=cached-clip.mp4",
      "video bytes",
    );
    const thumbVidId = "f-" + thumbVid.id;
    await uploadThumb(thumbVidId);

    const thumbFetches = [];
    page.on("request", (req) => {
      if (req.url().includes("/thumb/" + thumbSiteId)) thumbFetches.push(req.url());
    });
    await page.goto(base + "/#sites");
    await page.reload();
    const cachedCard = page.locator('.site-card[data-id="' + thumbSiteId + '"]');
    await cachedCard.locator(".page-shot img").waitFor();
    assert.equal(await cachedCard.locator("iframe").count(), 0);
    await cards.last().scrollIntoViewIfNeeded();
    await cachedCard.scrollIntoViewIfNeeded();
    await cachedCard.locator(".page-shot img").waitFor();
    await cachedCard.locator('input[data-action="select"]').click();
    assert.equal(await cachedCard.locator(".page-shot img").count(), 1);
    assert.equal(thumbFetches.length, 1);

    await page.goto(base + "/#recent");
    await b("Grid view").click();
    const vidCard = page.locator('.tile[data-id="' + thumbVidId + '"]');
    await vidCard.locator(".visual img").waitFor();
    assert.equal(await vidCard.locator(".play-badge").count(), 1);
    assert.deepEqual(errors, []);
    console.log(
      "layout, upload, share, unshare, alias, search, preview, move, trash and restore OK",
    );
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
