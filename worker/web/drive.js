import { autoOpenInStudio, canEditInStudio, openStudio } from "./studio.js";

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const icon = (name) =>
  `<svg aria-hidden="true" class="ico"><use href="/icons.svg#${name}"></use></svg>`;
const tool = (a, g, t, extra = "") =>
  `<button class="icon ${extra}" data-action="${a}" title="${esc(t)}" aria-label="${esc(t)}">${icon(g)}</button>`;
const act = (a, g, t, extra = "") =>
  `<button class="btn ${extra}" data-action="${a}">${g ? icon(g) : ""}${esc(t)}</button>`;
const tones = {
  blue: "#5095f9",
  violet: "#9073f5",
  orange: "#ff9b54",
  teal: "#37bfa2",
  pink: "#f280a1",
  yellow: "#edb835",
};
const nav = {
  home: ["hard-drive", "My drive"],
  "shared-with-me": ["user-round", "Shared with me"],
  recent: ["clock-3", "Recent"],
  starred: ["star", "Starred"],
  sites: ["globe", "Sites"],
  shared: ["link-2", "Shared links"],
  trash: ["trash-2", "Trash"],
};
const modal = $("dialog"),
  menu = $("#menu"),
  search = $("#search");
const mobile = matchMedia("(max-width:700px)");
let data,
  items = new Map(),
  selected = new Set(),
  view = "home",
  folder = "",
  sort = "updated",
  asc = false,
  filter = "",
  page = 0,
  expanded = false,
  visible = [],
  grouped = new Map(),
  sharedGrouped = new Map(),
  archived = new Set(),
  totals = new Map(),
  menuID,
  menuScrollTop,
  dialogID,
  toastTimer,
  dragIDs,
  dragDepth = 0,
  loading = 0;
const perPage = 60;
const byName = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});
const byDate = (a, b) =>
  Date.parse(b.updated) - Date.parse(a.updated) || a.id.localeCompare(b.id);
const themeIcons = { system: "sun-moon", light: "sun", dark: "moon" };
function applyTheme(theme) {
  const root = document.documentElement;
  if (theme === "system") delete root.dataset.theme;
  else root.dataset.theme = theme;
  for (const b of $$('[data-action="theme"]'))
    b.innerHTML = icon(themeIcons[theme]);
}
applyTheme(document.documentElement.dataset.theme || "system");
const size = (n) => {
  let j = 0;
  while (n >= 1024 && j < 4) {
    j++;
    n /= 1024;
  }
  return (
    Number(n.toFixed(j === 0 ? 0 : 1)) + " " + ["B", "KB", "MB", "GB", "TB"][j]
  );
};
const date = (t) => {
  const d = new Date(t),
    now = new Date();
  return d.toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: d.getFullYear() !== now.getFullYear() ? "numeric" : undefined,
  });
};
const isSite = (i) => i.kind === "site" || i.kind === "html";
const ext = (i) => (i.original || i.name).split(".").pop().toLowerCase();
function type(i) {
  if (isSite(i)) return ["Sites", "globe", "#6654dd"];
  const mime = i.type || "";
  if (mime.startsWith("image/")) return ["Images", "image", "#198b75"];
  if (mime.startsWith("video/")) return ["Videos", "video", "#c7578e"];
  if (mime.startsWith("audio/")) return ["Audio", "music", "#9857dd"];
  if (mime === "application/pdf") return ["PDFs", "file-text", "#e05451"];
  if (/^(zip|gz|tgz|tar|rar|7z)$/.test(ext(i)))
    return ["Archives", "file-archive", "#c58018"];
  if (/^(csv|xlsx?|tsv|ods)$/.test(ext(i)))
    return ["Documents", "file-spreadsheet", "#308852"];
  if (/^(js|json|go|py|ts|css|tsx|html|yaml|sql)$/.test(ext(i)))
    return ["Code", "file-code", "#516cc7"];
  if (mime.startsWith("text/") || /^(docx?|rtf|pptx?)$/.test(ext(i)))
    return ["Documents", "file-text", "#407de9"];
  return ["Other", "file", "#717994"];
}
const media = (i) => /^image\/(png|jpg|jpeg|gif|avif|webp|bmp)$/.test(i.type);
const content = (i) => "/content/" + i.id + "?v=" + i.revision;
const thumbURL = (i) => "/thumb/" + i.id + "?v=" + i.revision;
const failedThumbs = new Set();
const link = (i) =>
  i.alias ? "https://" + i.alias + "." + data.domain + "/" : i.url;
const current = () => items.get(folder);
const children = (id) =>
  (id && items.get(id)?.sharedWithMe
    ? sharedGrouped.get(id)
    : grouped.get(id)) || [];
function crumbs(id) {
  const parts = [];
  while (id && items.has(id) && parts.length <= items.size) {
    const i = items.get(id);
    parts.unshift(i);
    id = i.parent;
  }
  return parts;
}
const locationName = (id) =>
  ["My drive", ...crumbs(id).map((i) => i.name)].join(" / ");
function toast(message) {
  clearTimeout(toastTimer);
  const el = $("#toast");
  el.textContent = message;
  el.hidden = false;
  toastTimer = setTimeout(() => (el.hidden = true), 3500);
}
function error(err) {
  if (err.name === "NotAllowedError")
    err = new Error("Passkey sign-in was cancelled or timed out.");
  if (modal.open) {
    $(".dialog-error").textContent = err.message;
  } else if (!$("#signin").hidden) $("#login-error").textContent = err.message;
  else toast(err.message);
}
async function api(path, body) {
  const res = await fetch(
    path,
    body == null
      ? {}
      : {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Pageup-Drive": "1",
          },
          body: JSON.stringify(body),
        },
  );
  if (res.status === 401) {
    signedOut();
    throw new Error("Sign in to continue.");
  }
  if (res.status === 204) return;
  const value = await res
    .json()
    .catch(() => ({ error: "Could not reach Whagons Drive." }));
  if (!res.ok || value.error)
    throw new Error(value.error || "Request failed. Please try again.");
  return value;
}
function signedOut() {
  loading++;
  data = null;
  search.value = "";
  document.title = "Whagons Drive";
  $("#account").removeAttribute("title");
  items.clear();
  grouped.clear();
  sharedGrouped.clear();
  selected.clear();
  failedThumbs.clear();
  modal.close();
  menu.hidePopover();
  $("#app").hidden = true;
  $("#signin").hidden = false;
  $("#loading").hidden = true;
  previews.disconnect();
  $("#content").replaceChildren();
  $("#folder-section").replaceChildren();
  $("#folders").replaceChildren();
}
async function refresh() {
  const seq = ++loading;
  const d = await api("/api/library");
  if (seq !== loading) return;
  data = d;
  const sharedList = data.sharedItems || [];
  items = new Map([
    ...data.items.map((i) => [i.id, i]),
    ...sharedList.map((i) => [i.id, i]),
  ]);
  grouped = new Map();
  for (const i of data.items)
    if (!i.trashed) {
      const p = i.parent || "";
      if (!grouped.has(p)) grouped.set(p, []);
      grouped.get(p).push(i);
    }
  sharedGrouped = new Map();
  for (const i of sharedList) {
    const p = i.parent || "";
    if (!sharedGrouped.has(p)) sharedGrouped.set(p, []);
    sharedGrouped.get(p).push(i);
  }
  archived = new Set();
  const pending = d.archive ? [d.archive] : [];
  while (pending.length) {
    const id = pending.pop();
    if (archived.has(id)) continue;
    archived.add(id);
    for (const child of children(id)) pending.push(child.id);
  }
  totals = new Map();
  for (const i of items.values())
    if (i.kind !== "folder" && !i.trashed) {
      for (const p of crumbs(i.parent))
        totals.set(p.id, (totals.get(p.id) || 0) + 1);
    }
  $("#app").hidden = false;
  $("#signin").hidden = true;
  $("#loading").hidden = true;
  $("#account").innerHTML =
    `<span class="avatar">${esc(data.email.slice(0, 1).toUpperCase())}</span>${icon("chevron-down")}`;
  $("#account").title = data.email;
  render();
  if (location.pathname === "/auth") {
    const code = new URLSearchParams(location.search).get("code");
    history.replaceState(null, "", "/");
    deviceDialog(code);
  } else if (location.pathname === "/cubby/auth/login") {
    const p = new URLSearchParams(location.search);
    const params = {
      app_redirect: p.get("app_redirect") || "",
      state: p.get("state") || "",
      code_challenge: p.get("code_challenge") || "",
      code_challenge_method: p.get("code_challenge_method") || "S256",
    };
    history.replaceState(null, "", "/");
    cubbyLoginDialog(params);
  }
}
function cubbyLoginDialog(params) {
  dialog(
    "Connect Whagons Drive Desktop",
    `<p>Sign in to the desktop app as <strong>${esc(data.email)}</strong> to browse and sync local folders on Mac, Linux, or Windows.</p>`,
    "Connect desktop app",
    async () => {
      const result = await api("/cubby/auth/approve", params);
      location.href = result.redirect;
    },
  );
}
function deviceDialog(code = "") {
  dialog(
    "Connect a device",
    '<p>Enter the code from your CLI. Only connect a device you recognize.</p><label for="device">Device code</label><input class="field" name="code" id="device" required placeholder="XXXX-XXXX" maxlength="12" value="' +
      esc(code) +
      '">',
    "Continue",
    async (f) => {
      const result = await api("/api/device", { code: f.get("code") });
      dialog(
        "Allow uploads?",
        `<p><strong>${esc(result.name)}</strong> will be able to publish files and pages to ${esc(data.email)}. Confirm the code matches your terminal.</p><h2>${esc(result.code)}</h2>`,
        "Allow device",
        async () => {
          await api("/api/device", { code: result.code, confirm: result.key });
          toast("Device connected. You can return to your terminal.");
        },
      );
    },
  );
}
function navigate() {
  view = location.hash.slice(1) || "home";
  folder = view.startsWith("d-") ? view : "";
  search.value = "";
  expanded = false;
  filter = "";
  selected.clear();
  page = 0;
  document.body.classList.remove("nav-open");
  window.scrollTo(0, 0);
  if (data) render();
}
function compare(a, b) {
  const value =
    sort === "size"
      ? a.size - b.size
      : sort === "updated"
        ? Date.parse(a.updated) - Date.parse(b.updated)
        : byName.compare(a.name, b.name);
  return (asc ? 1 : -1) * (value || a.id.localeCompare(b.id));
}
function layoutKey() {
  return view === "sites" ? "pageupSitesLayout" : "pageupLayout";
}
const gridColumns = () => (mobile.matches ? 2 : innerWidth <= 1160 ? 3 : 4);
let lastColumns = gridColumns();
function renderTools(docs, results, dir, types, layout, q, showLatest) {
  const tools = $("#tools");
  tools.classList.toggle("selected", !!selected.size);
  tools.hidden = !docs.length;
  tools.innerHTML = selected.size
    ? `<div class="control">${tool("unselect", "x", "Clear selection")}<b>${selected.size} selected</b></div><div class="control">${view === "trash" ? act("restore", "undo-2", "Restore") : tool("move", "folder-input", "Move") + tool("star", "star", "Star or unstar") + tool("trash", "trash-2", "Move to trash")}</div>`
    : `<h2>${showLatest ? "Recent files" : view === "recent" ? "Latest updates" : view === "sites" ? "Pages and sites" : "Files"} <span class="counter">${results.length}</span></h2><div class="control"><button class="plain ${filter ? "active" : ""}" aria-label="Filter by type" data-action="filter">${icon("list-filter")}<span>${filter || "Type"}</span>${icon("chevron-down")}</button><button class="plain" aria-label="Sort files" data-action="sort">${icon("arrow-down-up")}<span>${{ updated: "Modified", name: "Name", size: "Size" }[sort]}</span></button><div class="segment">${tool("list", "list", "List view", layout === "list" ? "chosen" : "")}${tool("grid", "layout-grid", "Grid view", layout === "grid" ? "chosen" : "")}</div></div>`;
  // Offer cleanup only for loose, top-level files. A manually filed item stays put.
  if (
    data.suggestLimit &&
    !q &&
    view === "home" &&
    !folder &&
    !showLatest &&
    dir.some((d) => d.name !== "Archive") &&
    visible.length
  ) {
    const organize =
      selected.size || mobile.matches
        ? tool("organize", "folder-tree", "Organize with Jev")
        : `<button class="plain" title="Organize with Jev" aria-label="Organize with Jev" data-action="organize">${icon("folder-tree")}<span>Organize</span></button>`;
    tools
      .querySelector(".control:last-child")
      ?.insertAdjacentHTML("afterbegin", organize);
  }
  tools.dataset.types = types.join(",");
}
let lastToolsState = null;
function syncSelection() {
  for (const el of $$("#content [data-id]")) {
    const picked = selected.has(el.dataset.id);
    el.classList.toggle("picked", picked);
    const box = el.querySelector('input[data-action="select"]');
    if (box) box.checked = picked;
  }
  const allBox = $('[data-action="select-all"]');
  if (allBox) {
    allBox.checked = visible.length > 0 && visible.every((i) => selected.has(i.id));
    allBox.indeterminate =
      !allBox.checked && visible.some((i) => selected.has(i.id));
  }
  if (lastToolsState) renderTools(...lastToolsState);
}
function render() {
  const gallery = view === "sites";
  const layout = localStorage[layoutKey()] || (gallery ? "grid" : "list");
  if (!data) return;
  lastColumns = gridColumns();
  if (
    (folder &&
      (!current() || current().trashed || current().kind !== "folder")) ||
    (!folder && !Object.hasOwn(nav, view))
  ) {
    location.hash = "home";
    return;
  }
  const query = search.value.toLowerCase().trim();
  const q =
    query.match(
      /[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}/,
    )?.[0] || query;
  const active = data.items.filter((i) => !i.trashed);
  const all = active.filter((i) => !archived.has(i.id));
  const inArchive = archived.has(folder);
  const searchable = inArchive
    ? active.filter(i => archived.has(i.id) && i.id !== data.archive)
    : q.length === 36 && items.has("f-" + q) ? active : all;
  const folders = all.filter((i) => i.kind === "folder");
  const files = all.filter((i) => i.kind !== "folder");
  const sharedList = data.sharedItems || [];
  const inShared = view === "shared-with-me" || !!current()?.sharedWithMe;
  const scope = {
    home: children("").filter(i => i.id !== data.archive),
    "shared-with-me": sharedGrouped.get("") || [],
    recent: files,
    starred: all.filter((i) => i.star),
    sites: files.filter(isSite),
    shared: files.filter((i) => i.shared),
    trash: data.items.filter((i) => i.trashed),
  };
  const sharedRootCount = scope["shared-with-me"].length;
  let list = q
    ? (view === "trash"
        ? scope.trash
        : inShared
          ? sharedList
          : [...searchable, ...sharedList]
      ).filter((i) =>
        [i.name, i.original, i.id, i.alias, i.url, i.ownerEmail, i.alias && link(i)].some(
          (v) => v && v.toLowerCase().includes(q),
        ),
      )
    : folder
      ? children(folder)
      : scope[view];
  const dir = list
    .filter((i) => i.kind === "folder")
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const rootFiles = list.filter((i) => i.kind !== "folder");
  const showLatest =
    !q &&
    view === "home" &&
    dir.length > 0 &&
    !rootFiles.length &&
    files.length;
  const docs = showLatest ? files.slice().sort(byDate).slice(0, 12) : rootFiles;
  const title = q ? "Search results" : current()?.name || nav[view][1];
  document.title = title + " · Whagons Drive";
  $("#views").innerHTML = Object.entries(nav)
    .map(
      ([id, [g, t]]) =>
        `<a href="#${id}" class="${!q && (id === view || (id === "shared-with-me" && current()?.sharedWithMe)) ? "current" : ""}" ${id === "home" ? 'data-folder=""' : ""}>${icon(g)}${t}${id === "sites" && scope.sites.length ? `<span class="num">${scope.sites.length}</span>` : id === "shared-with-me" && sharedRootCount ? `<span class="num">${sharedRootCount}</span>` : ""}</a>`,
    )
    .join("");
  if (data.archive) {
    const archive = items.get(data.archive);
    $("#views").insertAdjacentHTML("beforeend",
      `<a href="#${archive.id}" data-folder="${archive.id}" class="${inArchive ? "current" : ""}">${icon("archive")}${esc(archive.name)}</a>`);
  }
  $("#folders").innerHTML =
    folders
      .filter((i) => !i.parent)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(
        (i) =>
          `<a href="#${i.id}" class="${i.id === folder ? "current" : ""}" data-folder="${i.id}" title="${esc(i.name)}"><span class="dot" style="--tone:${tones[i.color]}"></span><span class="cut">${esc(i.name)}</span></a>`,
      )
      .join("") ||
    '<button class="plain" data-action="folder">Create a folder</button>';
  const total = data.items.reduce((n, i) => n + i.size, 0);
  const usage = [
    ["Sites", (i) => isSite(i)],
    ["Media", (i) => /^(image|audio|video)\//.test(i.type)],
    ["Other files", () => true],
  ];
  const amounts = [0, 0, 0];
  for (const i of data.items)
    amounts[usage.findIndex(([, fn]) => fn(i))] += i.size;
  $("#storage").innerHTML =
    `<button class="btn" style="width:100%;justify-content:center;margin-bottom:12px" data-action="desktop">${icon("laptop")}Get desktop app</button><div class="storage-title">${icon("cloud")}Storage</div><div class="bar">${amounts.map((n, k) => (n ? `<i title="${usage[k][0]} · ${size(n)}" style="--tone:${["#8368ec", "#55bba6", "#91b6fb"][k]};flex:${n}"></i>` : "")).join("")}</div><b>${size(total)}</b> used<small>${esc(data.storage)} · ${active.filter(i => i.kind !== "folder").length.toLocaleString()} files</small>`;
  const parents = crumbs(folder).slice(0, -1);
  const rootCrumb = current()?.sharedWithMe
    ? `<a href="#shared-with-me">Shared with me</a>`
    : `<a href="#home" data-folder="">My drive</a>`;
  $("#location").innerHTML =
    (folder && !q
      ? `<div class="crumbs">${rootCrumb}${parents.map((i) => icon("chevron-right") + `<a href="#${i.id}" data-folder="${i.id}">${esc(i.name)}</a>`).join("")}${icon("chevron-right")}</div>`
      : "") + `<h1>${esc(title)}</h1>`;
  const readOnlyShared =
    view === "shared-with-me" ||
    (current()?.sharedWithMe && current().accessRole !== "editor");
  $(".actions").hidden = !!q || view === "trash" || readOnlyShared;
  const columns = lastColumns;
  const cap = mobile.matches ? 4 : columns * 2;
  $("#folder-section").innerHTML = dir.length
    ? `<div class="section-head"><h2>Folders <span class="counter">${dir.length}</span></h2>${dir.length > cap ? `<button class="text" data-action="expand">${expanded ? "Show less" : "View all"}</button>` : ""}</div><div class="folder-grid">${dir
        .slice(0, expanded ? undefined : cap)
        .map(folderCard)
        .join("")}</div>`
    : "";
  if (!q && view === "home" && !dir.length && scope.sites.length >= 2) {
    const latest = scope.sites
      .slice()
      .sort(
        (a, b) =>
          Number(!!b.star) - Number(!!a.star) ||
          Date.parse(b.updated) - Date.parse(a.updated),
      );
    $("#folder-section").innerHTML =
      `<div class="section-head"><h2>Quick access</h2><a class="text" href="#sites">All sites</a></div><div class="quick">${latest
        .slice(0, mobile.matches ? 2 : Math.min(4, columns))
        .map((i) => tile(i, true))
        .join("")}</div>`;
  }
  const types = [...new Set(docs.map((i) => type(i)[0]))].sort();
  if (!types.includes(filter)) filter = "";
  const results = docs
    .filter((i) => !filter || type(i)[0] === filter)
    .sort(compare);
  const pages = Math.max(1, Math.ceil(results.length / perPage));
  page = Math.min(page, pages - 1);
  visible = results.slice(page * perPage, (page + 1) * perPage);
  lastToolsState = [docs, results, dir, types, layout, q, showLatest];
  renderTools(...lastToolsState);
  previews.disconnect();
  $("#content").className = layout === "grid" && visible.length
    ? (gallery ? "tiles site-gallery" : "tiles") : "";
  $("#content").innerHTML = visible.length
    ? (layout === "list" ? listHeader() : "") +
      visible.map((i) => (layout === "list" ? row(i) : tile(i))).join("")
    : empty(q, dir.length);
  $$(".page-shot:not(:has(img))").forEach((el) => previews.observe(el));
  const allBox = $('[data-action="select-all"]');
  if (allBox) {
    allBox.checked = visible.every((i) => selected.has(i.id));
    allBox.indeterminate =
      !allBox.checked && visible.some((i) => selected.has(i.id));
  }
  $("#pager").innerHTML =
    pages > 1
      ? `${page ? tool("back", "chevron-left", "Previous page") : ""}Page ${page + 1} of ${pages}${page + 1 < pages ? tool("next", "chevron-right", "Next page") : ""}`
      : "";
}
function empty(q, dirs) {
  if (dirs && (q || (view !== "home" && !folder))) return "";
  const [g, t, p] = q
    ? [
        "folder-search",
        "No matches",
        "Try a different name, extension or link.",
      ]
    : {
        starred: [
          "star",
          "Nothing starred yet",
          "Star a file or folder to keep it close.",
        ],
        trash: [
          "trash-2",
          "Trash is empty",
          "Items you move here will stop sharing.",
        ],
        sites: [
          "globe",
          "No sites yet",
          "Upload an HTML page or a ZIP with an index.html file.",
        ],
        shared: [
          "link-2",
          "No public links",
          "Share a file to make it available by link.",
        ],
        "shared-with-me": [
          "user-round",
          "Nothing shared with you yet",
          "Files and folders teammates share with your email appear here.",
        ],
      }[view] || [
        "cloud-upload",
        folder ? "Add files to this folder" : "Drop your files here",
        "New uploads stay private until you share a link.",
      ];
  return `<div class="empty">${icon(g)}<h2>${t}</h2><p>${p}</p>${q ? act("clear", "", "Clear search") : g === "cloud-upload" || g === "globe" ? act("upload", "upload", "Upload files") : ""}</div>`;
}
function folderCard(i) {
  const count = totals.get(i.id) || 0;
  const people = i.sharedWith?.length || 0;
  const meta = i.trashed
    ? "Restore folder"
    : i.sharedWithMe
      ? `${i.ownerEmail} · ${i.accessRole === "editor" ? "Can edit" : "Can view"}`
      : count.toLocaleString() +
        " file" +
        (count === 1 ? "" : "s") +
        (people ? ` · Shared (${people})` : "") +
        (i.star ? " · Starred" : "");
  return `<article class="folder" style="--tone:${tones[i.color]}" data-id="${i.id}" data-folder="${i.id}" draggable="${!i.trashed && !i.sharedWithMe}"><a href="#${i.id}" ${i.trashed ? 'data-action="restore"' : ""} title="${esc(i.name)}"><span class="folder-art"><i></i><b></b></span><strong class="cut">${esc(i.name)}</strong><small>${esc(meta)}</small></a>${tool("more", "ellipsis", "More options for " + i.name)}</article>`;
}
function listHeader() {
  const head = (field, t) =>
    `<button data-action="sort-${field}">${t}${sort === field ? icon(asc ? "arrow-up" : "arrow-down") : ""}</button>`;
  return `<div class="list-header"><div class="label"><input class="box" type="checkbox" aria-label="Select all on this page" data-action="select-all">${head("name", "Name")}</div><span class="muted">Access</span><span class="date-cell">${head("updated", "Modified")}</span><span class="size-cell">${head("size", "Size")}</span><span></span></div>`;
}
const check = (i) =>
  `<input type="checkbox" class="box" aria-label="Select ${esc(i.name)}" data-action="select" ${selected.has(i.id) ? "checked" : ""}>`;
const thumbnail = (i) => !i.trashed && (media(i) || !!i.thumb);
const thumb = (i, iconOnly = false) => {
  const src = thumbURL(i);
  const showImage = !iconOnly && thumbnail(i) && !failedThumbs.has(src);
  return `<span class="thumb" style="--tone:${type(i)[2]}">${showImage ? `<img loading="lazy" decoding="async" src="${src}" alt="">` : icon(type(i)[1])}</span>`;
};
const star = (i) =>
  i.sharedWithMe
    ? ""
    : i.trashed
      ? tool("restore", "undo-2", "Restore")
      : tool(
          "star",
          "star",
          i.star ? "Unstar" : "Star",
          i.star ? "favorite" : "star-idle",
        );
const access = (i) => {
  if (i.sharedWithMe) {
    return `<span class="access live" title="${esc("Shared by " + i.ownerEmail)}">${icon("user-round")}${i.accessRole === "editor" ? "Can edit" : "Can view"}</span>`;
  }
  const people = i.sharedWith?.length || 0;
  if (i.shared) {
    return `<span class="access live">${icon("link-2")}Anyone with link${people ? ` (+${people})` : ""}</span>`;
  }
  if (people) {
    return `<span class="access live">${icon("user-round")}Shared (${people})</span>`;
  }
  return `<span class="access">${icon("lock-keyhole")}Private</span>`;
};
function label(i, grid = false) {
  const info = i.sharedWithMe
    ? "Shared by " + i.ownerEmail
    : i.alias
      ? i.alias + "." + data.domain
      : search.value || (!folder && i.parent)
        ? locationName(i.parent)
        : grid || mobile.matches
          ? size(i.size) +
            " · " +
            date(i.updated) +
            (mobile.matches ? (i.shared ? " · Shared" : " · Private") : "")
          : "";
  return `<button data-action="${i.trashed ? "restore" : "open"}" class="open" title="${esc(i.name)}"><strong class="cut">${esc(i.name)}</strong>${info ? `<small class="cut">${esc(info)}</small>` : ""}</button>`;
}
// Mount fallback iframes only close to the viewport when a site thumbnail
// is unavailable. Cached WebP thumbnails render directly as lightweight images.
const previews = new IntersectionObserver((entries) => {
  for (const { target, isIntersecting } of entries) {
    if (!target.isConnected) continue;
    if (!isIntersecting) {
      if (target.firstElementChild?.tagName === "IFRAME") target.replaceChildren();
      continue;
    }
    if (target.firstChild) continue;
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "");
    frame.tabIndex = -1;
    frame.title = "Page preview";
    frame.src = target.dataset.src;
    target.append(frame);
  }
}, { rootMargin: "240px 0px" });
const pageShot = (i) => {
  const shot = thumbURL(i);
  const useImg = (i.thumb || data.siteThumbs) && !failedThumbs.has(shot);
  const img = useImg
    ? `<img loading="lazy" decoding="async" src="${shot}" alt="">`
    : "";
  return `<span class="page-shot" aria-hidden="true" inert data-src="${content(i)}" data-thumb="${shot}">${img}</span>`;
};
document.addEventListener(
  "error",
  (e) => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement)) return;
    const shot = img.closest(".page-shot");
    if (shot) {
      if (shot.dataset.thumb) failedThumbs.add(shot.dataset.thumb);
      img.remove();
      previews.observe(shot);
      return;
    }
    const wrap = img.closest(".thumb, .visual");
    const card = img.closest("[data-id]");
    const item = card && items.get(card.dataset.id);
    if (wrap && item) {
      failedThumbs.add(thumbURL(item));
      if (wrap.classList.contains("thumb")) {
        wrap.innerHTML = icon(type(item)[1]);
      } else {
        wrap.innerHTML = thumb(item, true);
      }
    }
  },
  true,
);
function row(i) {
  return `<article data-id="${i.id}" class="row ${selected.has(i.id) ? "picked" : ""}" draggable="${!i.trashed && !i.sharedWithMe}"><div class="label">${i.sharedWithMe ? "" : check(i)}${view === "sites" && isSite(i) ? pageShot(i) : thumb(i)}${label(i)}</div>${i.trashed || i.sharedWithMe ? access(i) : `<button data-action="share" title="Manage sharing" class="access-button">${access(i)}</button>`}<span class="date-cell muted" title="${new Date(i.updated).toLocaleString()}">${date(i.updated)}</span><span class="size-cell muted">${size(i.size)}</span><span class="row-end">${star(i)}${tool("more", "ellipsis", "More options for " + i.name)}</span></article>`;
}
function tile(i, quick = false) {
  if (view === "sites" && isSite(i)) {
    const subtitle = i.alias ? i.alias + "." + data.domain : i.shared ? "Anyone with link" : "Private";
    return `<article class="tile site-card ${selected.has(i.id) ? "picked" : ""}" draggable="true" data-id="${i.id}">
      ${pageShot(i)}
      <div class="label">${check(i)}
        <button class="open" data-action="open" title="${esc(i.name)}">
          <strong>${esc(i.name)}</strong>
          <small class="cut">${esc(subtitle)} · ${date(i.updated)}</small>
        </button>
        ${star(i)}${tool("more", "ellipsis", "More options for " + i.name)}
      </div></article>`;
  }
  const hasVisualThumb = thumbnail(i) && !failedThumbs.has(thumbURL(i));
  const art =
    !i.trashed && isSite(i)
      ? pageShot(i)
      : hasVisualThumb
        ? `<img loading="lazy" decoding="async" src="${thumbURL(i)}" alt="">` +
          (i.type?.startsWith("video/")
            ? `<span class="play-badge" aria-hidden="true">${icon("video")}</span>`
            : "")
        : thumb(i, true);
  return `<article class="tile ${selected.has(i.id) ? "picked" : ""}" draggable="${!i.trashed}" data-id="${i.id}"><div class="visual" style="--tone:${type(i)[2]}">${art}</div>${quick ? "" : check(i)}${tool("more", "ellipsis", "More options for " + i.name)}<div class="label">${thumb(i, hasVisualThumb)}${label(i, true)}${star(i)}</div></article>`;
}
function popup(target, rows, id = "") {
  menuID = id;
  menuScrollTop = scrollY;
  menu.innerHTML = rows
    .filter(Boolean)
    .map(([a, g, label, active]) =>
      a === "-"
        ? "<hr>"
        : `<button class="menu-row ${a === "trash" ? "danger" : ""} ${active ? "active" : ""}" data-action="${a}">${icon(g)}${esc(label)}</button>`,
    )
    .join("");
  menu.showPopover();
  const r = target.getBoundingClientRect();
  menu.style.left =
    Math.max(
      8,
      Math.min(innerWidth - menu.offsetWidth - 8, r.right - menu.offsetWidth),
    ) + "px";
  menu.style.top =
    Math.max(
      8,
      Math.min(
        innerHeight - menu.offsetHeight - 8,
        r.bottom + 5 + menu.offsetHeight > innerHeight &&
          r.top > menu.offsetHeight
          ? r.top - menu.offsetHeight - 5
          : r.bottom + 5,
      ),
    ) + "px";
  menu.querySelector("button")?.focus({ preventScroll: true });
}
function more(el, i) {
  const file = i.kind !== "folder";
  if (i.sharedWithMe) {
    popup(
      el,
      [
        ["open", file ? "eye" : "folder-open", file ? "Preview" : "Open folder"],
        canEditInStudio(i) && [
          "edit-doc",
          "pencil",
          i.accessRole === "editor" ? "Edit document" : "Open in viewer",
        ],
        file && ["download", "download", "Download"],
        i.accessRole === "editor" && !i.sharedRoot && ["rename", "pencil", "Rename"],
        i.sharedRoot && ["-"],
        i.sharedRoot && ["leave-share", "log-out", "Leave share"],
      ],
      i.id,
    );
    return;
  }
  popup(
    el,
    i.trashed
      ? [["restore", "undo-2", "Restore"]]
      : [
          [
            "open",
            file ? "eye" : "folder-open",
            file ? "Preview" : "Open folder",
          ],
          canEditInStudio(i) && ["edit-doc", "pencil", "Edit document"],
          file && i.shared && ["visit", "external-link", "Open public link"],
          file && i.shared && ["copy", "copy", "Copy link"],
          ["share", "share-2", file ? "Sharing & links" : "Share with people"],
          file &&
            isSite(i) &&
            data.domain &&
            (!data.domains || data.domains.length) && [
              "alias",
              "globe",
              "Set subdomain",
            ],
          file && ["download", "download", "Download"],
          file &&
            (search.value ||
              (i.parent && !folder) ||
              (view !== "home" && !folder)) && [
              "locate",
              "folder-open",
              "Show in folder",
            ],
          ["-"],
          ["star", "star", i.star ? "Remove star" : "Add star"],
          ["rename", "pencil", "Rename"],
          ["move", "folder-input", "Move to…"],
          ["-"],
          ["trash", "trash-2", "Move to trash"],
        ],
    i.id,
  );
}
let saveDialog;
function stopModalMedia() {
  for (const mediaEl of modal.querySelectorAll("video, audio")) {
    mediaEl.pause();
    mediaEl.removeAttribute("src");
    mediaEl.load();
  }
}
function clearModal() {
  stopModalMedia();
  modal.replaceChildren();
  saveDialog = null;
  dialogID = "";
}
function closeModal() {
  clearModal();
  if (modal.open) modal.close();
}
modal.addEventListener("cancel", clearModal);
modal.addEventListener("close", clearModal);
modal.addEventListener("click", (e) => {
  if (!modal.open || !modal.classList.contains("preview") || e.target !== modal)
    return;
  const r = modal.getBoundingClientRect();
  if (
    e.clientX < r.left ||
    e.clientX > r.right ||
    e.clientY < r.top ||
    e.clientY > r.bottom
  ) {
    closeModal();
  }
});
function dialog(title, body, submit, save, id = "", wide = false) {
  stopModalMedia();
  dialogID = id;
  saveDialog = save;
  modal.className = wide ? "preview" : "";
  modal.innerHTML = `<form><div class="dialog-head"><h2 id="dt">${esc(title)}</h2>${tool("close", "x", "Close")}</div>${body}<div class="dialog-error" role="alert"></div>${submit ? `<footer>${act("close", "", "Cancel")}<button type="submit" class="btn primary">${esc(submit)}</button></footer>` : ""}</form>`;
  modal.setAttribute("aria-labelledby", "dt");
  modal
    .querySelectorAll("button[data-action]")
    .forEach((b) => (b.type = "button"));
  modal.querySelector("form").onsubmit = async (e) => {
    e.preventDefault();
    if (!save) return;
    const button = modal.querySelector("button[type=submit]");
    button.disabled = true;
    try {
      await save(new FormData(e.target));
      if (save === saveDialog) modal.close();
    } catch (err) {
      error(err);
    } finally {
      button.disabled = false;
    }
  };
  if (!modal.open) modal.showModal();
  modal.querySelector("input:not([readonly])")?.select();
}
async function edit(action, ids, fields = {}, message = "Changes saved") {
  await api("/api/edit", { action, ids, ...fields });
  selected.clear();
  await refresh();
  toast(message);
}
function nameDialog(i) {
  const creating = !i;
  dialog(
    creating ? "New folder" : "Rename",
    `<label for="name">Name</label><input id="name" class="field" name="name" maxlength="180" required placeholder="Folder name" value="${esc(i?.name)}">${
      creating
        ? `<label>Folder color</label><div class="swatches">${Object.entries(
            tones,
          )
            .map(
              ([k, v], index) =>
                `<input type="radio" name="color" value="${k}" aria-label="${k}" style="--tone:${v}" ${index === children(folder).filter((i) => i.kind === "folder").length % 6 ? "checked" : ""}>`,
            )
            .join("")}</div>`
        : ""
    }`,
    creating ? "Create folder" : "Save",
    async (f) => {
      const name = f.get("name").trim();
      if (creating) {
        await edit(
          "folder",
          [],
          { parent: folder, name, color: f.get("color") },
          "Folder created",
        );
        if (!folder && view !== "home") location.hash = "home";
        expanded = true;
        render();
      } else await edit("rename", [i.id], { name }, "Renamed");
    },
  );
}
function organizeDialog() {
  const files = (
    selected.size ? [...selected].map((id) => items.get(id)) : visible
  ).filter((i) => i && !i.trashed && !i.parent && i.kind !== "folder");
  if (!files.length) return toast("Choose files in My drive first.");
  if (selected.size > data.suggestLimit)
    return toast("Select up to " + data.suggestLimit + " files at a time.");
  const batch = files.slice(0, data.suggestLimit);
  const start = async () => {
    const btn = modal.querySelector("button[type=submit]");
    btn.textContent = "Finding folders…";
    try {
      const { suggestions } = await api("/api/organize/suggest", {
        ids: batch.map((i) => i.id),
      });
      if (!modal.open || saveDialog !== start) return;
      reviewMoves(batch, new Map(suggestions.map((s) => [s.id, s.parent])));
    } finally {
      btn.textContent = "Suggest folders";
    }
  };
  return dialog(
    "Organize with Jev",
    `<p>Suggest folders for ${batch.length === 1 ? "one file" : (files.length > batch.length ? "the first " : "") + batch.length + " files"} in My drive. Review every move before you apply it.</p><p>Jev receives cleaned-up file names, titles, types and top-level folder names. File contents stay in your drive.</p>`,
    "Suggest folders",
    start,
  );
}
function reviewMoves(files, suggestions) {
  const folders = data.items
    .filter((i) => i.kind === "folder" && !i.trashed)
    .map((i) => [
      i.id,
      crumbs(i.id)
        .map((d) => d.name)
        .join(" / "),
    ])
    .sort((a, b) => byName.compare(a[1], b[1]));
  const lines = files
    .map((i) => {
      const target = suggestions.get(i.id);
      return `<label class="choice-line"><span class="cut" title="${esc(i.name)}">${esc(i.name)}</span><select aria-label="Folder for ${esc(i.name)}" name="${i.id}"><option value="">Leave in My drive</option>${folders.map(([id, name]) => `<option value="${id}" ${id === target ? "selected" : ""}>${esc(name)}</option>`).join("")}</select></label>`;
    })
    .join("");
  dialog(
    "Review folders",
    `<p>Change a destination or leave the file where it is. Links and sharing stay the same.</p><div class="choices">${lines}</div>`,
    "Move files",
    async (form) => {
      const moves = files
        .map(({ id, revision, name }) => ({
          id,
          revision,
          name,
          parent: form.get(id),
        }))
        .filter((m) => m.parent);
      if (!moves.length) return;
      await api("/api/organize/apply", { moves });
      selected.clear();
      await refresh();
      toast(
        moves.length === 1
          ? "Moved one file"
          : "Moved " + moves.length + " files",
      );
    },
  );
  modal.className = "organize-dialog";
  const submit = modal.querySelector("button[type=submit]");
  const update = () => {
    const n = [...modal.querySelectorAll("select")].filter(
      (select) => select.value,
    ).length;
    submit.disabled = !n;
    submit.textContent = n === 1 ? "Move one file" : "Move " + n + " files";
  };
  modal.querySelector(".choices").addEventListener("change", update);
  update();
}
function moveDialog(ids) {
  const dirs = data.items
    .filter(
      (i) =>
        i.kind === "folder" &&
        !i.trashed &&
        !crumbs(i.id).some((p) => ids.includes(p.id)),
    )
    .map((i) => [i.id, locationName(i.id)])
    .sort((a, b) => a[1].localeCompare(b[1]));
  dialog(
    "Move to…",
    `<p>${esc(ids.length === 1 ? items.get(ids[0]).name : ids.length + " items")}</p><label for="parent">Destination</label><select id="parent" name="parent"><option value="">My drive</option>${dirs.map(([id, name]) => `<option value="${id}">${esc(name)}</option>`).join("")}</select>`,
    "Move",
    (f) => edit("move", ids, { parent: f.get("parent") }, "Moved"),
  );
}
function sharing(i, alias = false) {
  const isFolder = i.kind === "folder";
  const people = i.sharedWith || [];
  const peopleRows = people.length
    ? people
        .map(
          (p) =>
            `<div class="line">${icon("user-round")}<span class="cut" style="flex:1">${esc(p.email)}</span><small class="muted">${p.role === "editor" ? "Can edit" : "Can view"}</small><button class="text danger" data-action="share-remove" data-email="${esc(p.email)}">Remove</button></div>`,
        )
        .join("")
    : `<p class="muted">Not shared privately with anyone yet.</p>`;
  const peopleBlock = alias
    ? ""
    : `<h3>Share privately with Whagons users</h3><p>Only signed-in Whagons Drive accounts you add here can access this ${isFolder ? "folder and its contents" : "item"}. No public link is created.</p><div class="line"><input class="field" id="share-email" name="share_email" type="email" placeholder="teammate@whagons.com" autocomplete="email" style="flex:1"><select class="field" id="share-role" name="share_role" style="width:auto"><option value="viewer">Can view</option><option value="editor">Can edit</option></select><button type="button" class="btn primary" data-action="share-add">Share</button></div>${peopleRows}`;

  const form =
    !isFolder &&
    isSite(i) &&
    data.domain &&
    (!data.domains || data.domains.length);
  const aliasControl = data.domains
    ? `<select class="field" name="alias" id="alias"><option value="">No subdomain</option>${data.domains.map((name) => `<option value="${esc(name)}" ${name === i.alias ? "selected" : ""}>${esc(name + "." + data.domain)}</option>`).join("")}</select>`
    : `<input class="field" id="alias" name="alias" maxlength="63" placeholder="project" value="${esc(i.alias)}"><span>.${esc(data.domain)}</span>`;
  const publicLink = i.shared
    ? `<label for="link">Public link</label><div class="line"><input class="field" id="link" value="${esc(link(i))}" readonly>${act("copy", "copy", "Copy")}</div>`
    : "";
  const custom =
    form && i.shared
      ? `<label for="alias">Subdomain</label><div class="line">${aliasControl}</div><small>Anyone can visit this address. Your original link will still work.${i.alias ? " Choose no subdomain to remove it." : ""}</small>`
      : "";
  const publicBlock = isFolder
    ? ""
    : `${alias ? "" : "<hr><h3>Public link</h3>"}<div class="line">${access(i)}<button class="text" data-action="toggle-share">${i.shared ? "Make private" : "Share by link"}</button></div>${i.shared ? publicLink : "<p>Public link is off. Sharing by link lets anyone with the URL open this item.</p>"}${custom}`;

  dialog(
    alias
      ? "Site subdomain"
      : isFolder
        ? "Share folder"
        : "Sharing & links",
    `<p><strong>${esc(i.name)}</strong></p>${peopleBlock}${publicBlock}`,
    custom ? "Save subdomain" : "",
    custom
      ? (f) =>
          edit("alias", [i.id], { alias: f.get("alias") }, "Subdomain updated")
      : null,
    i.id,
  );
}
function desktopDialog() {
  const ua = navigator.userAgent || "";
  const preferred = /Mac/i.test(ua)
    ? "macos"
    : /Win/i.test(ua)
      ? "windows"
      : "linux";
  const downloads = data.desktopDownloads || [];
  const sorted = [...downloads].sort(
    (a, b) =>
      Number(b.platform.startsWith(preferred)) -
      Number(a.platform.startsWith(preferred)),
  );
  const rows = sorted.length
    ? sorted
        .map(
          (d, idx) =>
            `<div class="line">${icon("laptop")}<div style="flex:1;min-width:0"><strong>${esc(d.label)}</strong><small class="muted" style="display:block">${esc(d.file)} · ${size(d.size)}</small></div><a class="btn ${idx === 0 ? "primary" : ""}" href="${esc(d.url)}" download="${esc(d.file)}">${icon("download")}Download</a></div>`,
        )
        .join("")
    : `<p class="muted">Desktop installers for macOS, Windows, and Linux have not been published to this Drive bucket yet. Build from <code>desktop/</code> or run the <strong>Desktop Release</strong> GitHub workflow and upload to R2 <code>desktop/</code>.</p>`;
  dialog(
    "Whagons Drive Desktop",
    `<p>Keep a real local folder on your Mac, Windows PC, or Linux desktop synced two-way with Whagons Drive — including your <strong>Shared with me</strong> folders.</p>${rows}<hr><h3>Quick setup</h3><p>1. Open <strong>Whagons Drive</strong> and click <strong>Sign in to Whagons Drive</strong>.<br>2. Click <strong>Link a local folder</strong> in the sidebar (e.g. <code>~/Whagons Drive</code>).<br>3. Enable <strong>Start sync on login</strong> to keep files synced in the background.</p>`,
  );
}
function download(i) {
  const a = document.createElement("a");
  a.href = content(i) + "&download";
  a.download = i.name;
  a.click();
}
async function preview(i) {
  const url = content(i);
  const text = /^(text\/|application\/(json|x-ndjson))/.test(i.type);
  const mediaTag = i.type?.startsWith("video/")
    ? "video"
    : i.type?.startsWith("audio/")
      ? "audio"
      : "";
  const body = isSite(i)
    ? `<iframe sandbox title="Static preview" src="${url}"></iframe>`
    : media(i)
      ? `<img src="${url}" alt="${esc(i.name)}">`
      : mediaTag
        ? `<${mediaTag} controls src="${url}"></${mediaTag}>`
        : text
          ? "<pre>Loading…</pre>"
          : i.type === "application/pdf"
            ? `<iframe title="PDF" src="${url}"></iframe>`
            : thumb(i);
  dialog(
    i.name,
    `<div class="viewer">${body}</div><footer><small>${isSite(i) ? "Static preview · " : ""}${size(i.size)} · ${date(i.updated)} · ${i.shared ? "Shared" : "Private"}</small>${tool("download", "download", "Download")}${act("share", "share-2", "Share")}${i.shared ? act("visit", "arrow-up-right", "Open", "primary") : ""}</footer>`,
    "",
    null,
    i.id,
    true,
  );
  if (text && !isSite(i)) {
    const pre = $(".viewer pre");
    if (!i.size) {
      pre.textContent = "Empty file";
      return;
    }
    const r = await fetch(url, { headers: { Range: "bytes=0-131071" } });
    pre.textContent = r.ok
      ? (await r.text()) + (i.size > 131072 ? "\n… Download to read more." : "")
      : "Preview unavailable.";
  }
}
function account() {
  dialog(
    "Your account",
    `<div class="line"><span class="avatar">${esc(data.email[0].toUpperCase())}</span><strong>${esc(data.email)}</strong></div><hr><h3>Passkeys</h3><p>Sign in with your fingerprint, face or device PIN.</p>${data.keys.map((k, n) => `<div class="line">${icon("fingerprint")}Passkey ${n + 1} · ${date(k.created)}<button class="text danger" data-action="remove-${n}">Remove</button></div>`).join("")}${act("register", "plus", "Add passkey")}<hr><div class="line">${act("desktop", "download", "Desktop app")}${act("device", "laptop", "Connect CLI")}</div><footer>${act("logout", "log-out", "Sign out")}</footer>`,
  );
}
async function google() {
  const [
    { initializeApp, getApps },
    {
      getAuth,
      GoogleAuthProvider,
      signInWithPopup,
      setPersistence,
      inMemoryPersistence,
      signOut,
    },
  ] = await Promise.all(
    ["app", "auth"].map(
      (m) =>
        import(
          "https://www.gstatic.com/firebasejs/11.6.1/firebase-" + m + ".js"
        ),
    ),
  );
  const app =
    getApps()[0] ||
    initializeApp({
      apiKey: "AIzaSyAD1bLLRlRUoS2rEg3ZKqGQ3bE1chfySSY",
      authDomain: "whagons-5.firebaseapp.com",
      projectId: "whagons-5",
      appId: "1:578623964983:web:6d30a61ae7997530dbfcb2",
    });
  const auth = getAuth(app);
  await setPersistence(auth, inMemoryPersistence);
  const result = await signInWithPopup(auth, new GoogleAuthProvider());
  try {
    await api("/auth/google", { token: await result.user.getIdToken() });
  } finally {
    await signOut(auth);
  }
  await refresh();
  if (
    !modal.open &&
    !data.keys.length &&
    window.PublicKeyCredential &&
    Date.now() > Number(localStorage["skip-" + data.email] || 0)
  ) {
    dialog(
      "Save a passkey?",
      `<p>Next time, use your fingerprint, face or device PIN to sign in as ${esc(data.email)}. You can still use Google.</p><footer>${act("skip", "", "Not now")}${act("register", "fingerprint", "Save a passkey", "primary")}</footer>`,
    );
  }
}
const decode = (s) =>
  Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) =>
    c.charCodeAt(0),
  );
const encode = (buf) =>
  buf
    ? btoa(String.fromCharCode(...new Uint8Array(buf)))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "")
    : null;
async function passkey(which) {
  if (!window.PublicKeyCredential)
    throw new Error("Passkeys need HTTPS and a compatible browser.");
  const create = which === "register";
  const { publicKey: pk } = await api("/auth/" + which + "/options", {});
  pk.challenge = decode(pk.challenge);
  if (create) {
    pk.user.id = decode(pk.user.id);
    for (const c of pk.excludeCredentials || []) c.id = decode(c.id);
  }
  const c = await navigator.credentials[create ? "create" : "get"]({
    publicKey: pk,
  });
  const a = c.response;
  const response = {
    clientDataJSON: encode(a.clientDataJSON),
    ...(create
      ? {
          attestationObject: encode(a.attestationObject),
          transports: a.getTransports?.(),
        }
      : {
          authenticatorData: encode(a.authenticatorData),
          signature: encode(a.signature),
          userHandle: encode(a.userHandle),
        }),
  };
  await api("/auth/" + which + "/finish", {
    id: c.id,
    rawId: encode(c.rawId),
    type: c.type,
    response,
    clientExtensionResults: c.getClientExtensionResults(),
    authenticatorAttachment: c.authenticatorAttachment,
  });
  modal.close();
  await refresh();
  if (create) toast("Passkey saved");
}
function showUpload() {
  dialog(
    "Upload to " + (current()?.name || "My drive"),
    `<p>Uploads start private. Share a link when you’re ready.</p><button class="menu-row" data-action="pick">${icon("files")}Files or HTML pages</button><small>Any file up to ${size(data.maxFile)}. HTML pages up to ${size(data.maxPage)}.</small><hr><button class="menu-row" data-action="pick-folder">${icon("folder")}Upload folder</button><small>Keep files in their original folders.</small><hr><button class="menu-row" data-action="zip">${icon("globe")}Multi-page site</button><small>ZIP of HTML files with index.html at the root. Up to ${size(data.maxPage)} of HTML.</small><hr><button class="menu-row" data-action="raw">${icon("file")}Store as ordinary files</button><small>Keep HTML as downloadable files.</small>`,
  );
}
let uploadMode = "",
  busy = false,
  failedUploads = [];
function captureVideoThumb(file) {
  if (
    !(
      file.type?.startsWith("video/") ||
      /\.(mp4|webm|mov|m4v)$/i.test(file.name)
    )
  )
    return Promise.resolve(null);
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement("video");
    let done = false;
    const finish = (blob = null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(url);
      resolve(blob);
    };
    const timer = setTimeout(() => finish(null), 4000);
    video.muted = true;
    video.playsInline = true;
    video.preload = "metadata";
    video.onerror = () => finish(null);
    video.onloadedmetadata = () => {
      const target =
        Number.isFinite(video.duration) && video.duration > 0
          ? Math.min(1, video.duration / 4)
          : 0;
      try {
        video.currentTime = target;
      } catch {
        finish(null);
      }
    };
    video.onseeked = () => {
      const vw = video.videoWidth,
        vh = video.videoHeight;
      if (!vw || !vh) return finish(null);
      const w = Math.min(640, vw),
        h = Math.min(400, Math.round((w * 400) / 640));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const scale = Math.max(w / vw, h / vh);
      const sw = w / scale,
        sh = h / scale;
      canvas
        .getContext("2d")
        ?.drawImage(video, (vw - sw) / 2, (vh - sh) / 2, sw, sh, 0, 0, w, h);
      canvas.toBlob((blob) => finish(blob), "image/webp", 0.75);
    };
    video.src = url;
  });
}
const UPLOAD_CONCURRENCY = 6;
function createPool(limit) {
  let active = 0;
  const queue = [];
  return async function run(fn) {
    if (active >= limit) {
      await new Promise((resolve) => queue.push(resolve));
    }
    active++;
    try {
      return await fn();
    } finally {
      active--;
      const next = queue.shift();
      if (next) next();
    }
  };
}
function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds < 1) return "";
  const s = Math.ceil(seconds);
  if (s < 60) return s + "s left";
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return m < 60 ? `${m}m ${rem}s left` : `${Math.floor(m / 60)}h ${m % 60}m left`;
}
function uploadVideoThumbBackground(itemId, thumbPromise) {
  if (!itemId || !thumbPromise) return;
  thumbPromise
    .then((blob) => {
      if (!blob || blob.type !== "image/webp" || blob.size > 256 * 1024) return;
      return fetch("/api/thumb/" + encodeURIComponent(itemId), {
        method: "POST",
        headers: { "Content-Type": "image/webp", "X-Pageup-Drive": "1" },
        body: blob,
      });
    })
    .catch(() => {});
}
async function transfer(file, kind, parent, notify, pool) {
  const thumbPromise = kind === "file" ? captureVideoThumb(file) : null;
  if (kind !== "file" || !data.partBytes || file.size <= data.partBytes) {
    const res = await pool(() =>
      streamUpload(
        file,
        "/api/upload?" + new URLSearchParams({ name: file.name, kind, parent }),
        notify,
      ),
    );
    notify(file.size);
    if (kind === "file" && res?.id)
      uploadVideoThumbBackground("f-" + res.id, thumbPromise);
    return res;
  }
  const { id, itemId, partBytes: serverPartBytes } = await api(
    "/api/parts/start",
    {
      name: file.name,
      parent,
      size: file.size,
    },
  );
  const partSize = serverPartBytes || data.partBytes;
  const partCount = Math.ceil(file.size / partSize);
  const parts = new Array(partCount);
  const partLoaded = new Float64Array(partCount);
  const activeXhrs = new Set();
  let aborted = false;
  let nextPart = 0;
  const report = () => {
    let sum = 0;
    for (let i = 0; i < partCount; i++) sum += partLoaded[i];
    notify(Math.min(file.size, sum));
  };
  const uploadPart = async (index) => {
    const start = index * partSize;
    const chunk = file.slice(start, Math.min(file.size, start + partSize));
    const path =
      "/api/parts/put?" + new URLSearchParams({ id, part: index + 1 });
    for (let attempt = 0; ; attempt++) {
      if (aborted) throw new Error("Upload aborted.");
      try {
        parts[index] = await pool(() => {
          if (aborted) throw new Error("Upload aborted.");
          return streamUpload(
            chunk,
            path,
            (loaded) => {
              partLoaded[index] = loaded;
              report();
            },
            activeXhrs,
          );
        });
        partLoaded[index] = chunk.size;
        report();
        return;
      } catch (err) {
        partLoaded[index] = 0;
        report();
        if (aborted || attempt >= 2) throw err;
        await new Promise((r) => setTimeout(r, 400 * 2 ** attempt));
      }
    }
  };
  try {
    const workers = Array.from(
      { length: Math.min(partCount, UPLOAD_CONCURRENCY) },
      async () => {
        while (!aborted) {
          const index = nextPart++;
          if (index >= partCount) return;
          await uploadPart(index);
        }
      },
    );
    await Promise.all(workers);
    await api("/api/parts/finish?id=" + id, { parts });
    notify(file.size);
    if (itemId) uploadVideoThumbBackground(itemId, thumbPromise);
  } catch (err) {
    aborted = true;
    for (const xhr of activeXhrs) xhr.abort();
    await api("/api/parts/abort?id=" + id, {}).catch(() => {});
    throw err;
  }
}
function streamUpload(file, path, notify, activeXhrs = null) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    if (activeXhrs) activeXhrs.add(xhr);
    const done = () => activeXhrs?.delete(xhr);
    xhr.open("POST", path);
    xhr.setRequestHeader("X-Pageup-Drive", "1");
    xhr.upload.onprogress = (e) => notify(e.loaded);
    xhr.responseType = "json";
    xhr.onload = () => {
      done();
      xhr.status >= 200 && xhr.status < 300
        ? resolve(xhr.response)
        : reject(
            new Error(
              xhr.response?.error || "Upload failed (" + xhr.status + ").",
            ),
          );
    };
    xhr.onerror = () => {
      done();
      reject(new Error("Connection lost."));
    };
    xhr.onabort = () => {
      done();
      reject(new Error("Upload aborted."));
    };
    xhr.send(file);
  });
}
async function send(
  files,
  mode = "",
  parent = folder,
  paths = new Map(),
  destinations = null,
) {
  if (!files.length) return;
  if (busy) throw new Error("Wait for the current upload to finish.");
  busy = true;
  failedUploads = [];
  const progress = $("#progress");
  progress.hidden = false;
  const failures = [];
  try {
    if (!destinations && paths.size) {
      const dirs = [...new Set(paths.values())].filter(Boolean);
      progress.textContent = "Preparing folders…";
      if (dirs.length)
        destinations = await api("/api/folders", { parent, paths: dirs });
    }
    const totalBytes = files.reduce((sum, f) => sum + (f.size || 0), 0);
    const fileLoaded = new Float64Array(files.length);
    const startedAt = performance.now();
    let completedCount = 0;
    let currentLabel = files[0].name;
    let lastDraw = 0;
    progress.innerHTML = `<b class="upload-head"></b><span class="cut upload-name"></span><progress value="0" max="${totalBytes || files.length}"></progress><small class="upload-meta"></small>`;
    const headEl = progress.querySelector(".upload-head");
    const nameEl = progress.querySelector(".upload-name");
    const barEl = progress.querySelector("progress");
    const metaEl = progress.querySelector(".upload-meta");
    const destLabel = locationName(parent);
    const drawProgress = (force = false) => {
      const now = performance.now();
      if (!force && now - lastDraw < 100) return;
      lastDraw = now;
      let loaded = 0;
      for (let i = 0; i < fileLoaded.length; i++) loaded += fileLoaded[i];
      const elapsed = Math.max(0.05, (now - startedAt) / 1000);
      const speed = loaded / elapsed;
      const pct = totalBytes > 0 ? Math.min(100, Math.round((loaded / totalBytes) * 100)) : 0;
      const eta = speed > 0 && totalBytes > loaded ? formatEta((totalBytes - loaded) / speed) : "";
      headEl.textContent =
        files.length === 1
          ? `Uploading${totalBytes ? ` · ${pct}%` : ""}`
          : `Uploading ${Math.min(completedCount + 1, files.length)} of ${files.length}${totalBytes ? ` · ${pct}%` : ""}`;
      nameEl.textContent = currentLabel;
      barEl.value = totalBytes > 0 ? loaded : completedCount;
      const stats = [
        speed > 1024 ? size(speed) + "/s" : "",
        eta,
        "Private · " + destLabel,
      ].filter(Boolean);
      metaEl.textContent = stats.join(" · ");
    };
    drawProgress(true);
    const pool = createPool(UPLOAD_CONCURRENCY);
    let nextFile = 0;
    const fileWorkers = Array.from(
      { length: Math.min(files.length, UPLOAD_CONCURRENCY) },
      async () => {
        while (true) {
          const n = nextFile++;
          if (n >= files.length) return;
          const file = files[n];
          currentLabel = file.name;
          drawProgress(true);
          const destination = destinations?.[paths.get(file) || ""] ?? parent;
          const kind = mode || (/\.html?$/i.test(file.name) ? "html" : "file");
          try {
            if (
              kind !== "site" &&
              file.size > (kind === "html" ? data.maxPage : data.maxFile)
            )
              throw new Error(
                "Above the " +
                  size(kind === "html" ? data.maxPage : data.maxFile) +
                  " upload limit.",
              );
            await transfer(
              file,
              kind,
              destination,
              (v) => {
                fileLoaded[n] = v;
                drawProgress();
              },
              pool,
            );
            fileLoaded[n] = file.size || 0;
          } catch (err) {
            failedUploads.push(file);
            failures.push(file.name + " · " + err.message);
          } finally {
            completedCount++;
            drawProgress(true);
          }
        }
      },
    );
    await Promise.all(fileWorkers);
    progress.hidden = true;
    if (files.length > failures.length) {
      location.hash = parent || "home";
      navigate();
      sort = "updated";
      asc = false;
      await refresh();
    }
    if (failures.length) {
      dialog(
        "Some uploads failed",
        failures.map((t) => "<p>" + esc(t) + "</p>").join(""),
        "Retry failed files",
        async () => {
          modal.close();
          await send(failedUploads, mode, parent, paths, destinations);
        },
      );
    } else
      toast(
        files.length === 1
          ? "Uploaded privately"
          : files.length + " files uploaded privately",
      );
  } finally {
    busy = false;
    progress.hidden = true;
    progress.replaceChildren();
  }
}
async function action(a, el) {
  const id = el.closest("#menu")
    ? menuID
    : el.closest("dialog")
      ? dialogID
      : el.closest("[data-id]")?.dataset.id;
  const i = items.get(id),
    ids = id ? [id] : [...selected];
  menu.hidePopover();
  if (a === "menu" || a === "close-nav") {
    document.body.classList.toggle("nav-open", a === "menu");
    return;
  }
  if (a === "close") {
    closeModal();
    return;
  }
  if (a === "theme") {
    const currentTheme = document.documentElement.dataset.theme || "system";
    return popup(
      el,
      Object.entries(themeIcons).map(([k, v]) => [
        "appearance-" + k,
        v,
        { system: "Use system theme", light: "Light mode", dark: "Dark mode" }[
          k
        ],
        currentTheme === k,
      ]),
    );
  }
  if (a.startsWith("appearance-")) {
    const theme = a.slice(11);
    applyTheme(theme);
    try {
      localStorage.pageupTheme = theme;
    } catch {}
    return;
  }
  if (a === "account") return account();
  if (a === "desktop") return desktopDialog();
  if (a === "device") return deviceDialog();
  if (["google", "login", "register"].includes(a)) {
    el.disabled = true;
    $("#login-error").textContent = "";
    try {
      if (a === "google") await google();
      else await passkey(a);
    } finally {
      el.disabled = false;
    }
    return;
  }
  if (a === "logout") {
    await api("/auth/logout", {});
    location.replace("/");
    return;
  }
  if (a === "skip") {
    localStorage["skip-" + data.email] = Date.now() + 30 * 86400000;
    modal.close();
    return;
  }
  if (a.startsWith("remove-")) {
    const key = data.keys[Number(a.slice(7))];
    return dialog(
      "Remove passkey?",
      "<p>You can still sign in with Google.</p>",
      "Remove",
      async () => {
        await api("/auth/remove", { id: key.id });
        await refresh();
        account();
      },
    );
  }
  if (a === "refresh") {
    await refresh();
    toast("Drive refreshed");
    return;
  }
  if (a === "new-menu") {
    return popup(el, [
      ["new-docx", "file-text", "New Document (.docx)"],
      ["new-xlsx", "file-spreadsheet", "New Spreadsheet (.xlsx)"],
      ["new-pptx", "file-box", "New Presentation (.pptx)"],
      ["new-md", "file-code", "New Note (.md)"],
      ["-"],
      ["folder", "folder-plus", "New folder"],
      ["upload", "upload", "Upload files"],
    ]);
  }
  if (a.startsWith("new-")) {
    const kind = a.slice(4);
    const defaults = {
      docx: ["New Document", "Untitled document"],
      xlsx: ["New Spreadsheet", "Untitled spreadsheet"],
      pptx: ["New Presentation", "Untitled presentation"],
      md: ["New Note", "Untitled note"],
    }[kind];
    if (!defaults) return;
    return dialog(
      defaults[0],
      `<label for="doc-name">Name</label><input class="field" id="doc-name" name="name" required maxlength="160" value="${esc(defaults[1])}">`,
      "Create",
      async (f) => {
        const created = await api("/api/office/create", {
          kind,
          name: f.get("name"),
          parent: folder || "",
        });
        await refresh();
        const createdItem = items.get(created.id);
        if (createdItem) {
          await openStudio({
            item: createdItem,
            craftApps: data.craftApps || [],
            api,
            refresh,
            toast,
          });
        }
      },
    );
  }
  if (a === "edit-doc" && i) {
    await openStudio({
      item: i,
      craftApps: data.craftApps || [],
      api,
      refresh,
      toast,
    });
    return;
  }
  if (a === "folder") {
    document.body.classList.remove("nav-open");
    return nameDialog();
  }
  if (a === "rename") return nameDialog(i);
  if (a === "upload") return showUpload();
  if (a === "pick-folder") {
    modal.close();
    $("#folder-picker").click();
    return;
  }
  if (a === "pick" || a === "raw" || a === "zip") {
    uploadMode = a === "raw" ? "file" : a === "zip" ? "site" : "";
    modal.close();
    $(a === "zip" ? "#site-picker" : "#picker").click();
    return;
  }
  if (a === "more") return more(el, i);
  if (a === "open") {
    if (i.kind === "folder") location.hash = id;
    else if (autoOpenInStudio(i)) {
      await openStudio({
        item: i,
        craftApps: data.craftApps || [],
        api,
        refresh,
        toast,
      });
    } else await preview(i);
    return;
  }
  if (a === "visit") {
    window.open(link(i), "_blank", "noopener,noreferrer");
    return;
  }
  if (a === "locate") {
    const target = i.parent || "home";
    history.pushState(null, "", "#" + target);
    navigate();
    const index = children(i.parent || "")
      .filter((j) => j.kind !== "folder")
      .sort(compare)
      .findIndex((j) => j.id === i.id);
    page = Math.max(0, Math.floor(index / perPage));
    render();
    const found = $("#content [data-id='" + i.id + "'] .open");
    found?.focus();
    found?.scrollIntoView({ block: "center" });
    return;
  }
  if (a === "download") return download(i);
  if (a === "share" || a === "alias") return sharing(i, a === "alias");
  if (a === "share-add") {
    const emailInput = $("#share-email");
    const roleSelect = $("#share-role");
    const email = emailInput?.value.trim() || "";
    const role = roleSelect?.value || "viewer";
    if (!email) {
      error(new Error("Enter a teammate's email address."));
      return;
    }
    el.disabled = true;
    try {
      await api("/api/shares/add", { item: id, email, role });
      await refresh();
      toast(`Shared with ${email}`);
      sharing(items.get(id));
    } finally {
      el.disabled = false;
    }
    return;
  }
  if (a === "share-remove") {
    const email = el.dataset.email || "";
    await api("/api/shares/remove", { item: id, email });
    await refresh();
    toast(`Removed ${email}`);
    return sharing(items.get(id));
  }
  if (a === "leave-share") {
    await api("/api/shares/remove", { item: id });
    await refresh();
    toast("Removed from Shared with me");
    return;
  }
  if (a === "toggle-share") {
    await edit(
      "share",
      [id],
      { value: !i.shared },
      i.shared ? "Sharing stopped" : "Link created",
    );
    return sharing(items.get(id));
  }
  if (a === "copy") {
    try {
      await navigator.clipboard.writeText(link(i));
      if (modal.open) el.textContent = "Copied";
      else toast("Link copied");
    } catch {
      sharing(i);
      $("#link").select();
    }
    return;
  }
  if (a === "organize") return organizeDialog();
  if (a === "move") return moveDialog(ids);
  if (a === "star") {
    const value = !ids.every((v) => items.get(v)?.star);
    return edit(
      "star",
      ids,
      { value },
      value ? "Added to Starred" : "Removed from Starred",
    );
  }
  if (a === "trash")
    return dialog(
      "Move to trash?",
      `<p>${esc(ids.length === 1 ? i?.name || items.get(ids[0]).name : ids.length + " items")} will stop sharing immediately. You can restore items as private files.</p>`,
      "Move to trash",
      () => edit("trash", ids, {}, "Moved to trash"),
    );
  if (a === "restore") return edit("restore", ids, {}, "Restored privately");
  if (a === "filter")
    return popup(
      el,
      ["", ...$("#tools").dataset.types.split(",")].map((t) => [
        "type-" + t,
        t === filter ? "check" : "files",
        t || "All types",
        t === filter,
      ]),
    );
  if (a === "sort")
    return popup(
      el,
      [
        ["updated", "Modified"],
        ["name", "Name"],
        ["size", "Size"],
      ].map(([k, t]) => [
        "sort-" + k,
        k === sort ? (asc ? "arrow-up" : "arrow-down") : "arrow-down-up",
        t,
        k === sort,
      ]),
    );
  if (a.startsWith("sort-")) {
    const k = a.slice(5);
    asc = sort === k ? !asc : k === "name";
    sort = k;
    page = 0;
  }
  if (a.startsWith("type-")) {
    filter = a.slice(5);
    page = 0;
    selected.clear();
  }
  if (a === "list" || a === "grid") localStorage[layoutKey()] = a;
  if (a === "clear") {
    search.value = "";
    page = 0;
  }
  if (a === "expand") expanded = !expanded;
  if (a === "unselect") {
    selected.clear();
    return syncSelection();
  }
  if (a === "select") {
    selected.has(id) ? selected.delete(id) : selected.add(id);
    return syncSelection();
  }
  if (a === "select-all") {
    const all = visible.every((i) => selected.has(i.id));
    visible.forEach((i) => (all ? selected.delete(i.id) : selected.add(i.id)));
    return syncSelection();
  }
  if (a === "back" || a === "next") {
    page += a === "next" ? 1 : -1;
    $("#tools").scrollIntoView();
  }
  render();
}
document.addEventListener("click", (e) => {
  const el = e.target.closest("[data-action]");
  if (el) {
    if (el.tagName === "A") e.preventDefault();
    action(el.dataset.action, el).catch(error);
    return;
  }
  if (e.target.closest('a[href^="#"]')) {
    document.body.classList.remove("nav-open");
    if (e.target.closest("a").hash === location.hash) navigate();
    return;
  }
  const row = e.target.closest(".row,.tile");
  if (row)
    action(
      selected.size
        ? "select"
        : items.get(row.dataset.id).trashed
          ? "restore"
          : "open",
      row,
    ).catch(error);
});
$("#folder-picker").onchange = (e) => {
  const files = [...e.target.files];
  const paths = new Map(
    files.map((f) => [
      f,
      f.webkitRelativePath.split("/").slice(0, -1).join("/"),
    ]),
  );
  send(files, "", folder, paths).catch(error);
  e.target.value = "";
};
async function dropFolders(entries, parent) {
  const paths = new Map();
  async function visit(entry, dir) {
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) =>
        entry.file(resolve, reject),
      );
      paths.set(file, dir);
      return;
    }
    const reader = entry.createReader();
    while (true) {
      const batch = await new Promise((resolve, reject) =>
        reader.readEntries(resolve, reject),
      );
      if (!batch.length) break;
      for (const child of batch)
        await visit(child, dir ? dir + "/" + entry.name : entry.name);
    }
  }
  for (const entry of entries) await visit(entry, "");
  if (!paths.size) throw new Error("No files found in this folder.");
  await send([...paths.keys()], "", parent, paths);
}
for (const input of [$("#picker"), $("#site-picker")])
  input.onchange = () => {
    send([...input.files], uploadMode).catch(error);
    input.value = "";
  };
search.oninput = () => {
  selected.clear();
  page = 0;
  expanded = true;
  render();
};
document.addEventListener("keydown", (e) => {
  if (modal.open || menu.matches(":popover-open")) return;
  if (
    e.key === "/" &&
    !e.ctrlKey &&
    !e.metaKey &&
    data &&
    document.activeElement !== search
  ) {
    e.preventDefault();
    search.focus();
  }
  if (e.key === "Escape") {
    document.body.classList.remove("nav-open");
    selected.clear();
    if (search.value) {
      search.value = "";
      search.blur();
    }
    render();
  }
});
document.addEventListener("dragstart", (e) => {
  const i = e.target.closest("[data-id]");
  if (!i || !data) return;
  dragIDs = selected.has(i.dataset.id) ? [...selected] : [i.dataset.id];
  e.dataTransfer.setData("text/plain", items.get(i.dataset.id).name);
  e.dataTransfer.effectAllowed = "move";
});
function clearDrop() {
  dragDepth = 0;
  dragIDs = null;
  $("#drop").hidden = true;
  $$(".drop-target").forEach((el) => el.classList.remove("drop-target"));
}
document.addEventListener("dragend", clearDrop);
document.addEventListener("dragenter", (e) => {
  if (!data || modal.open) return;
  dragDepth++;
  if (
    e.dataTransfer.types.includes("Files") &&
    !e.target.closest("[data-folder]")
  )
    $("#drop").hidden = false;
});
document.addEventListener("dragleave", () => {
  if (--dragDepth <= 0) {
    dragDepth = 0;
    $("#drop").hidden = true;
  }
});
document.addEventListener("dragover", (e) => {
  if (!data || modal.open) return;
  e.preventDefault();
  const target = e.target.closest("[data-folder]");
  $$(".drop-target").forEach((el) => {
    if (el !== target) el.classList.remove("drop-target");
  });
  if (target) {
    target.classList.add("drop-target");
    $("#drop").hidden = true;
  }
});
document.addEventListener("drop", (e) => {
  e.preventDefault();
  const target = e.target.closest("[data-folder]"),
    ids = dragIDs;
  clearDrop();
  if (!data || modal.open) return;
  const entries = [...e.dataTransfer.items]
    .map((item) => item.webkitGetAsEntry?.())
    .filter(Boolean);
  if (entries.some((entry) => entry.isDirectory))
    dropFolders(entries, target?.dataset.folder ?? folder).catch(error);
  else if (e.dataTransfer.files.length)
    send([...e.dataTransfer.files], "", target?.dataset.folder ?? folder).catch(
      error,
    );
  else if (ids && target)
    edit("move", ids, { parent: target.dataset.folder }, "Moved").catch(error);
});
window.addEventListener("hashchange", navigate);
mobile.addEventListener("change", render);
let resizeTimer;
window.addEventListener("resize", () => {
  menu.hidePopover();
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    search.placeholder =
      innerWidth < 380 ? "Search drive" : "Search files and folders";
    if (!modal.open && gridColumns() !== lastColumns) render();
  }, 160);
});
if (innerWidth < 380) search.placeholder = "Search drive";
window.addEventListener(
  "scroll",
  () => {
    if (menuScrollTop !== scrollY && menu.matches(":popover-open"))
      menu.hidePopover();
  },
  { passive: true },
);
$$("[data-icon]").forEach((el) => (el.outerHTML = icon(el.dataset.icon)));
navigate();
refresh().catch((err) => {
  if ($("#signin").hidden) {
    signedOut();
    error(err);
  }
});
