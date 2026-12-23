// Drive Studio: Embedded ArtCraft WASM host (WordCraft, GridCraft, DeckCraft, PdfCraft)
// with zero-dependency built-in Document (.docx), Spreadsheet (.xlsx), Presentation (.pptx),
// and Markdown (.md) editors that read/write real Office files directly in Whagons Drive.

const esc = (v) =>
  String(v ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );

const icon = (name) =>
  `<svg aria-hidden="true" class="ico"><use href="/icons.svg#${name}"></use></svg>`;

const EXT_TO_KIND = {
  docx: "docx",
  xlsx: "xlsx",
  pptx: "pptx",
  md: "md",
  txt: "md",
  pdf: "pdf",
};

const KIND_META = {
  docx: { label: "Document", ext: "docx", craft: "wordcraft", icon: "file-text", tone: "#2563eb" },
  xlsx: { label: "Spreadsheet", ext: "xlsx", craft: "gridcraft", icon: "file-spreadsheet", tone: "#16a34a" },
  pptx: { label: "Presentation", ext: "pptx", craft: "deckcraft", icon: "file-box", tone: "#ea580c" },
  md: { label: "Note", ext: "md", craft: "wordcraft", icon: "file-code", tone: "#6366f1" },
  pdf: { label: "PDF", ext: "pdf", craft: "pdfcraft", icon: "file-text", tone: "#dc2626" },
};

export function officeKindOf(name) {
  const ext = String(name || "").split(".").pop().toLowerCase();
  return EXT_TO_KIND[ext] || null;
}

export function canEditInStudio(item) {
  if (!item || item.kind !== "file" || item.trashed) return false;
  const k = officeKindOf(item.name);
  return k === "docx" || k === "xlsx" || k === "pptx" || k === "md";
}

export function autoOpenInStudio(item) {
  if (!canEditInStudio(item)) return false;
  const ext = String(item.name || "").split(".").pop().toLowerCase();
  return ext === "docx" || ext === "xlsx" || ext === "pptx";
}

function colLetter(i) {
  let n = i + 1;
  let s = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function colIndex(letters) {
  let n = 0;
  for (let i = 0; i < letters.length; i++) n = n * 26 + (letters.charCodeAt(i) - 64);
  return n - 1;
}

function evalCell(rows, raw, depth = 0) {
  const s = String(raw ?? "");
  if (!s.startsWith("=") || depth > 8) return s;
  const expr = s.slice(1).trim();
  const getVal = (ref) => {
    const m = /^([A-Z]+)(\d+)$/i.exec(ref);
    if (!m) return 0;
    const c = colIndex(m[1].toUpperCase());
    const r = Number(m[2]) - 1;
    const v = evalCell(rows, rows[r]?.[c] ?? "", depth + 1);
    const num = Number(v);
    return Number.isFinite(num) ? num : 0;
  };
  const rangeVals = (a, b) => {
    const m1 = /^([A-Z]+)(\d+)$/i.exec(a);
    const m2 = /^([A-Z]+)(\d+)$/i.exec(b);
    if (!m1 || !m2) return [];
    const c1 = Math.min(colIndex(m1[1].toUpperCase()), colIndex(m2[1].toUpperCase()));
    const c2 = Math.max(colIndex(m1[1].toUpperCase()), colIndex(m2[1].toUpperCase()));
    const r1 = Math.min(Number(m1[2]) - 1, Number(m2[2]) - 1);
    const r2 = Math.max(Number(m1[2]) - 1, Number(m2[2]) - 1);
    const out = [];
    for (let r = r1; r <= r2; r++) {
      for (let c = c1; c <= c2; c++) {
        const v = evalCell(rows, rows[r]?.[c] ?? "", depth + 1);
        if (v !== "" && Number.isFinite(Number(v))) out.push(Number(v));
      }
    }
    return out;
  };
  try {
    const fn = /^(SUM|AVERAGE|AVG|MIN|MAX|COUNT)\(([A-Z]+\d+):([A-Z]+\d+)\)$/i.exec(expr);
    if (fn) {
      const vals = rangeVals(fn[2], fn[3]);
      const op = fn[1].toUpperCase();
      if (op === "COUNT") return String(vals.length);
      if (!vals.length) return "0";
      if (op === "SUM") return String(vals.reduce((a, b) => a + b, 0));
      if (op === "AVERAGE" || op === "AVG") {
        return String(Number((vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(4)));
      }
      if (op === "MIN") return String(Math.min(...vals));
      if (op === "MAX") return String(Math.max(...vals));
    }
    const expanded = expr.replace(/\b([A-Z]+\d+)\b/gi, (_, ref) => String(getVal(ref)));
    if (/^[0-9+\-*/().\s]+$/.test(expanded)) {
      const val = Function(`"use strict"; return (${expanded});`)();
      if (typeof val === "number" && Number.isFinite(val)) return String(Number(val.toFixed(6)));
    }
    return "#ERR";
  } catch {
    return "#ERR";
  }
}

export async function openStudio({
  item,
  craftApps = [],
  forceQuick = false,
  api,
  refresh,
  toast,
}) {
  const root = document.getElementById("studio");
  const kind = officeKindOf(item.name);
  const meta = KIND_META[kind] || KIND_META.docx;
  const readOnly = !!item.sharedWithMe && item.accessRole !== "editor";
  const craftApp =
    !forceQuick &&
    craftApps.find((a) => a.id === meta.craft && a.installed && a.entryUrl);

  let dirty = false;
  let saving = false;
  let currentMode = craftApp ? "craft" : "quick";
  let cleanup = () => {};

  const close = async () => {
    cleanup();
    root.hidden = true;
    root.replaceChildren();
    document.body.classList.remove("studio-open");
    await refresh();
  };

  const setStatus = (text, tone = "") => {
    const el = root.querySelector(".studio-status");
    if (!el) return;
    el.textContent = text;
    el.dataset.tone = tone;
  };

  root.hidden = false;
  document.body.classList.add("studio-open");

  if (currentMode === "craft") {
    mountCraftFrame();
  } else {
    await mountQuickEditor();
  }

  function renderHeader(extraButtons = "") {
    const switcher = craftApp
      ? `<button class="btn" data-studio="switch">${currentMode === "craft" ? "Quick editor" : `Open in ${esc(craftApp.name)}`}</button>`
      : "";
    return `
      <header class="studio-bar">
        <div class="studio-left">
          <button class="icon" data-studio="close" title="Back to Drive" aria-label="Back to Drive">${icon("chevron-left")}</button>
          <span class="studio-badge" style="--tone:${meta.tone}">${icon(meta.icon)}</span>
          <strong class="cut">${esc(item.name)}</strong>
          <span class="studio-status" data-tone="">${readOnly ? "View only" : "Saved"}</span>
        </div>
        <div class="studio-right">
          ${extraButtons}
          ${switcher}
          <a class="btn" href="/content/${encodeURIComponent(item.id)}?download" download="${esc(item.name)}">${icon("download")}Download</a>
          ${readOnly ? "" : `<button class="btn primary" data-studio="save">${icon("check")}Save</button>`}
        </div>
      </header>
    `;
  }

  function bindCommonHeader(onSave) {
    root.querySelector('[data-studio="close"]')?.addEventListener("click", () => {
      if (dirty && !confirm("Close without saving your latest changes?")) return;
      close();
    });
    root.querySelector('[data-studio="save"]')?.addEventListener("click", () => onSave());
    root.querySelector('[data-studio="switch"]')?.addEventListener("click", async () => {
      if (dirty && !confirm("Switch editor? Unsaved changes will be discarded.")) return;
      cleanup();
      currentMode = currentMode === "craft" ? "quick" : "craft";
      if (currentMode === "craft") mountCraftFrame();
      else await mountQuickEditor();
    });
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (!readOnly) onSave();
      } else if (e.key === "Escape" && root.classList.contains("presenting")) {
        root.classList.remove("presenting");
      }
    };
    window.addEventListener("keydown", onKey);
    const prevCleanup = cleanup;
    cleanup = () => {
      prevCleanup();
      window.removeEventListener("keydown", onKey);
    };
  }

  // ---------- Embedded ArtCraft WASM mode (same postMessage protocol as Whagons Lite) ----------
  function mountCraftFrame() {
    cleanup = () => {};
    root.innerHTML = `${renderHeader()}<div class="studio-frame-wrap"><iframe class="studio-frame" src="${esc(craftApp.entryUrl)}" title="${esc(craftApp.name)}"></iframe></div>`;
    const frame = root.querySelector("iframe");
    const appSlug = craftApp.id;
    let ready = false;

    const triggerSave = () => {
      if (!ready || !frame?.contentWindow || readOnly) return;
      setStatus("Saving…");
      frame.contentWindow.postMessage(
        { type: `${appSlug}:api`, id: "save-" + Date.now(), method: "execute", command: "file.save" },
        location.origin,
      );
    };

    const onMessage = async (e) => {
      if (e.origin !== location.origin || e.source !== frame.contentWindow) return;
      const d = e.data;
      if (!d || typeof d !== "object" || typeof d.type !== "string") return;
      if (!d.type.startsWith(appSlug + ":")) return;
      const ev = d.type.slice(appSlug.length + 1);
      if (ev === "ready") {
        ready = true;
        setStatus("Loading file…");
        const res = await fetch(`/content/${encodeURIComponent(item.id)}?v=${item.revision}`);
        if (!res.ok) {
          setStatus("Could not load file", "err");
          return;
        }
        const bytes = await res.arrayBuffer();
        frame.contentWindow.postMessage(
          { type: `${appSlug}:open`, name: item.name, bytes },
          location.origin,
          [bytes],
        );
        setStatus(readOnly ? "View only" : "Ready");
      } else if (ev === "dirty") {
        dirty = !!d.dirty;
        setStatus(dirty ? "Unsaved changes" : "Saved");
      } else if (ev === "save" && !readOnly) {
        const buf =
          d.bytes instanceof ArrayBuffer
            ? new Uint8Array(d.bytes)
            : ArrayBuffer.isView(d.bytes)
              ? new Uint8Array(d.bytes.buffer, d.bytes.byteOffset, d.bytes.byteLength)
              : null;
        if (!buf) return;
        saving = true;
        setStatus("Saving…");
        try {
          const res = await fetch(`/api/update/${encodeURIComponent(item.id)}`, {
            method: "POST",
            headers: { "X-Pageup-Drive": "1" },
            body: buf,
          });
          if (!res.ok) throw new Error("Save failed");
          const out = await res.json();
          item.revision = out.revision;
          dirty = false;
          setStatus("Saved");
          toast("Saved to Drive");
        } catch {
          setStatus("Save failed", "err");
        } finally {
          saving = false;
        }
      }
    };
    window.addEventListener("message", onMessage);
    cleanup = () => window.removeEventListener("message", onMessage);
    bindCommonHeader(triggerSave);
  }

  // ---------- Built-in Lightweight Drive Studio (works instantaneously with real OOXML) ----------
  async function mountQuickEditor() {
    cleanup = () => {};
    root.innerHTML = `${renderHeader()}<div class="studio-body studio-loading"><p class="muted">Opening ${esc(item.name)}…</p></div>`;
    let payload;
    try {
      payload = await api(`/api/office/open/${encodeURIComponent(item.id)}`);
    } catch (err) {
      root.innerHTML = `${renderHeader()}<div class="studio-body studio-loading"><p>${esc(err.message)}</p></div>`;
      bindCommonHeader(() => {});
      return;
    }

    let state = payload.data;
    const markDirty = () => {
      if (readOnly) return;
      dirty = true;
      setStatus("Unsaved changes");
    };

    const saveNow = async () => {
      if (readOnly || saving) return;
      saving = true;
      setStatus("Saving…");
      try {
        const out = await api(`/api/office/save/${encodeURIComponent(item.id)}`, {
          data: state,
        });
        item.revision = out.revision;
        dirty = false;
        setStatus("Saved");
        toast("Saved to Drive");
      } catch (err) {
        setStatus(err.message || "Save failed", "err");
      } finally {
        saving = false;
      }
    };

    if (payload.kind === "docx") {
      renderDocxEditor(state, saveNow, markDirty);
    } else if (payload.kind === "xlsx") {
      renderXlsxEditor(state, saveNow, markDirty);
    } else if (payload.kind === "pptx") {
      renderPptxEditor(state, saveNow, markDirty);
    } else {
      renderMarkdownEditor(state, saveNow, markDirty);
    }
  }

  function renderDocxEditor(state, saveNow, markDirty) {
    if (!Array.isArray(state.blocks) || !state.blocks.length) {
      state.blocks = [{ kind: "h1", text: "" }, { kind: "p", text: "" }];
    }
    const draw = () => {
      const blocksHtml = state.blocks
        .map(
          (b, idx) => `
        <div class="doc-block" data-idx="${idx}">
          ${
            readOnly
              ? ""
              : `<div class="doc-block-tools">
                  <select class="doc-kind" data-idx="${idx}" aria-label="Block style">
                    <option value="h1" ${b.kind === "h1" ? "selected" : ""}>Title</option>
                    <option value="h2" ${b.kind === "h2" ? "selected" : ""}>Heading</option>
                    <option value="p" ${b.kind === "p" ? "selected" : ""}>Paragraph</option>
                    <option value="li" ${b.kind === "li" ? "selected" : ""}>Bullet</option>
                  </select>
                  <button class="icon" data-del="${idx}" title="Remove block" aria-label="Remove block">${icon("x")}</button>
                </div>`
          }
          <textarea class="doc-input doc-${b.kind}" data-idx="${idx}" rows="1" ${readOnly ? "readonly" : ""} placeholder="${b.kind === "h1" ? "Document title" : b.kind === "h2" ? "Section heading" : b.kind === "li" ? "List item" : "Start typing…"}">${esc(b.text)}</textarea>
        </div>`,
        )
        .join("");

      const addButtons = readOnly
        ? ""
        : `<div class="doc-add-row">
            <button class="btn" data-add="p">${icon("plus")}Paragraph</button>
            <button class="btn" data-add="h2">${icon("plus")}Heading</button>
            <button class="btn" data-add="li">${icon("plus")}Bullet</button>
          </div>`;

      root.innerHTML = `${renderHeader()}<div class="studio-body studio-doc-wrap"><article class="doc-sheet">${blocksHtml}${addButtons}</article></div>`;
      bindCommonHeader(saveNow);

      const autosize = (ta) => {
        ta.style.height = "auto";
        ta.style.height = ta.scrollHeight + "px";
      };
      root.querySelectorAll(".doc-input").forEach((ta) => {
        autosize(ta);
        ta.addEventListener("input", () => {
          state.blocks[Number(ta.dataset.idx)].text = ta.value;
          autosize(ta);
          markDirty();
        });
      });
      root.querySelectorAll(".doc-kind").forEach((sel) => {
        sel.addEventListener("change", () => {
          state.blocks[Number(sel.dataset.idx)].kind = sel.value;
          markDirty();
          draw();
        });
      });
      root.querySelectorAll("[data-del]").forEach((btn) => {
        btn.addEventListener("click", () => {
          if (state.blocks.length <= 1) state.blocks = [{ kind: "p", text: "" }];
          else state.blocks.splice(Number(btn.dataset.del), 1);
          markDirty();
          draw();
        });
      });
      root.querySelectorAll("[data-add]").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.blocks.push({ kind: btn.dataset.add, text: "" });
          markDirty();
          draw();
          const inputs = root.querySelectorAll(".doc-input");
          inputs[inputs.length - 1]?.focus();
        });
      });
    };
    draw();
  }

  function renderXlsxEditor(state, saveNow, markDirty) {
    if (!Array.isArray(state.rows)) state.rows = [];
    let rowCount = Math.max(20, state.rows.length + 5);
    let colCount = Math.max(10, ...state.rows.map((r) => r.length + 2));
    const ensureDims = () => {
      while (state.rows.length < rowCount) state.rows.push([]);
      for (let r = 0; r < rowCount; r++) {
        while (state.rows[r].length < colCount) state.rows[r].push("");
      }
    };
    ensureDims();
    let activeR = 0;
    let activeC = 0;

    const draw = () => {
      ensureDims();
      const headCols = Array.from(
        { length: colCount },
        (_, c) => `<th>${colLetter(c)}</th>`,
      ).join("");
      const bodyRows = Array.from({ length: rowCount }, (_, r) => {
        const tds = Array.from({ length: colCount }, (_, c) => {
          const raw = state.rows[r][c] || "";
          const shown = raw.startsWith("=") ? evalCell(state.rows, raw) : raw;
          const active = r === activeR && c === activeC;
          return `<td class="${active ? "cell-active" : ""}" data-r="${r}" data-c="${c}">${
            active && !readOnly
              ? `<input class="cell-edit" value="${esc(raw)}" data-r="${r}" data-c="${c}">`
              : `<span class="cell-val">${esc(shown)}</span>`
          }</td>`;
        }).join("");
        return `<tr><th class="row-num">${r + 1}</th>${tds}</tr>`;
      }).join("");

      const extra = readOnly
        ? ""
        : `<button class="btn" data-sheet="add-row">${icon("plus")}Row</button><button class="btn" data-sheet="add-col">${icon("plus")}Col</button>`;
      root.innerHTML = `${renderHeader(extra)}
        <div class="sheet-formula">
          <span class="sheet-ref">${colLetter(activeC)}${activeR + 1}</span>
          <input class="field sheet-fx" value="${esc(state.rows[activeR]?.[activeC] || "")}" ${readOnly ? "readonly" : ""} placeholder="Value or formula (e.g. =SUM(C2:C10), =A2*B2)">
        </div>
        <div class="studio-body studio-sheet-wrap">
          <table class="sheet-grid"><thead><tr><th class="row-num"></th>${headCols}</tr></thead><tbody>${bodyRows}</tbody></table>
        </div>`;
      bindCommonHeader(saveNow);

      const fx = root.querySelector(".sheet-fx");
      const cellInput = root.querySelector(".cell-edit");
      const commit = (val) => {
        state.rows[activeR][activeC] = val;
        markDirty();
      };
      if (fx && !readOnly) {
        fx.addEventListener("input", () => {
          commit(fx.value);
          if (cellInput) cellInput.value = fx.value;
        });
        fx.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            activeR = Math.min(rowCount - 1, activeR + 1);
            draw();
          }
        });
      }
      if (cellInput) {
        cellInput.focus();
        cellInput.setSelectionRange(cellInput.value.length, cellInput.value.length);
        cellInput.addEventListener("input", () => {
          commit(cellInput.value);
          if (fx) fx.value = cellInput.value;
        });
        cellInput.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            activeR = Math.min(rowCount - 1, activeR + 1);
            draw();
          } else if (e.key === "Tab") {
            e.preventDefault();
            activeC = (activeC + (e.shiftKey ? -1 : 1) + colCount) % colCount;
            draw();
          }
        });
      }
      root.querySelectorAll("td[data-r]").forEach((td) => {
        td.addEventListener("mousedown", (e) => {
          if (e.target.classList.contains("cell-edit")) return;
          activeR = Number(td.dataset.r);
          activeC = Number(td.dataset.c);
          draw();
        });
      });
      root.querySelector('[data-sheet="add-row"]')?.addEventListener("click", () => {
        rowCount += 10;
        draw();
      });
      root.querySelector('[data-sheet="add-col"]')?.addEventListener("click", () => {
        colCount += 4;
        draw();
      });
    };
    draw();
  }

  function renderPptxEditor(state, saveNow, markDirty) {
    if (!Array.isArray(state.slides) || !state.slides.length) {
      state.slides = [{ title: "Untitled presentation", body: "" }];
    }
    let idx = 0;

    const draw = () => {
      idx = Math.max(0, Math.min(idx, state.slides.length - 1));
      const slide = state.slides[idx];
      const thumbs = state.slides
        .map(
          (s, i) => `
          <button class="slide-thumb ${i === idx ? "active" : ""}" data-slide="${i}">
            <span class="slide-num">${i + 1}</span>
            <span class="slide-mini"><strong>${esc(s.title || "Untitled")}</strong><small>${esc((s.body || "").slice(0, 60))}</small></span>
          </button>`,
        )
        .join("");

      const extra = `<button class="btn" data-deck="present">${icon("eye")}Present</button>`;
      root.innerHTML = `${renderHeader(extra)}
        <div class="studio-body studio-deck-wrap">
          <aside class="slide-rail">
            <div class="slide-rail-head">
              <span>Slides (${state.slides.length})</span>
              ${readOnly ? "" : `<button class="icon" data-deck="add" title="Add slide" aria-label="Add slide">${icon("plus")}</button>`}
            </div>
            <div class="slide-list">${thumbs}</div>
            ${
              readOnly || state.slides.length <= 1
                ? ""
                : `<button class="btn danger-text" data-deck="delete">${icon("trash-2")}Delete slide</button>`
            }
          </aside>
          <div class="slide-stage-wrap">
            <div class="slide-stage">
              <input class="slide-title-input" value="${esc(slide.title)}" ${readOnly ? "readonly" : ""} placeholder="Slide title">
              <textarea class="slide-body-input" ${readOnly ? "readonly" : ""} placeholder="Add bullet points or slide content…">${esc(slide.body)}</textarea>
            </div>
            <div class="slide-present-bar">
              <button class="btn" data-deck="prev">${icon("chevron-left")}Prev</button>
              <span>${idx + 1} / ${state.slides.length}</span>
              <button class="btn" data-deck="next">Next${icon("chevron-right")}</button>
              <button class="btn" data-deck="exit-present">${icon("x")}Exit</button>
            </div>
          </div>
        </div>`;
      bindCommonHeader(saveNow);

      root.querySelectorAll("[data-slide]").forEach((b) => {
        b.addEventListener("click", () => {
          idx = Number(b.dataset.slide);
          draw();
        });
      });
      root.querySelector('[data-deck="add"]')?.addEventListener("click", () => {
        state.slides.splice(idx + 1, 0, { title: "New slide", body: "" });
        idx += 1;
        markDirty();
        draw();
      });
      root.querySelector('[data-deck="delete"]')?.addEventListener("click", () => {
        if (state.slides.length <= 1) return;
        state.slides.splice(idx, 1);
        idx = Math.max(0, idx - 1);
        markDirty();
        draw();
      });
      root.querySelector('[data-deck="present"]')?.addEventListener("click", () => {
        root.classList.toggle("presenting");
      });
      root.querySelector('[data-deck="exit-present"]')?.addEventListener("click", () => {
        root.classList.remove("presenting");
      });
      root.querySelector('[data-deck="prev"]')?.addEventListener("click", () => {
        idx = Math.max(0, idx - 1);
        draw();
      });
      root.querySelector('[data-deck="next"]')?.addEventListener("click", () => {
        idx = Math.min(state.slides.length - 1, idx + 1);
        draw();
      });
      root.querySelector(".slide-title-input")?.addEventListener("input", (e) => {
        state.slides[idx].title = e.target.value;
        markDirty();
      });
      root.querySelector(".slide-body-input")?.addEventListener("input", (e) => {
        state.slides[idx].body = e.target.value;
        markDirty();
      });
    };
    draw();
  }

  function renderMarkdownEditor(state, saveNow, markDirty) {
    root.innerHTML = `${renderHeader()}<div class="studio-body studio-doc-wrap"><textarea class="md-editor" ${readOnly ? "readonly" : ""} placeholder="Write Markdown or notes…">${esc(state.text || "")}</textarea></div>`;
    bindCommonHeader(saveNow);
    root.querySelector(".md-editor")?.addEventListener("input", (e) => {
      state.text = e.target.value;
      markDirty();
    });
  }
}
