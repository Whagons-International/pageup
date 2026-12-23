import { unzipSync, zipSync } from "fflate";
import {
  type Env,
  type Account,
  type Item,
  bytes,
  check,
  digest,
  fileName,
  found,
  input,
  iso,
  json,
  uuid,
  HttpError,
} from "./core";
import { entry, store } from "./content";
import { warmThumb } from "./thumbs";
import { authorizeItem } from "./shares";

const enc = new TextEncoder();
const dec = new TextDecoder();

function xmlEsc(s: string) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function xmlUnesc(s: string) {
  return s
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

// ---------- DOCX (WordprocessingML) ----------

export interface DocBlock {
  kind: "h1" | "h2" | "p" | "li";
  text: string;
}

export interface DocData {
  blocks: DocBlock[];
}

export function buildDocx(data: DocData): Uint8Array {
  const blocks =
    Array.isArray(data.blocks) && data.blocks.length
      ? data.blocks
      : [{ kind: "p" as const, text: "" }];

  const bodyXml = blocks
    .map((b) => {
      const text = xmlEsc(b.text || "");
      if (b.kind === "h1") {
        return `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="36"/></w:rPr><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
      }
      if (b.kind === "h2") {
        return `<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="28"/></w:rPr><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
      }
      if (b.kind === "li") {
        return `<w:p><w:pPr><w:ind w:left="360"/></w:pPr><w:r><w:t xml:space="preserve">• ${text}</w:t></w:r></w:p>`;
      }
      return `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
    })
    .join("");

  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": enc.encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
        `<Default Extension="xml" ContentType="application/xml"/>` +
        `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
        `<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>` +
        `</Types>`,
    ),
    "_rels/.rels": enc.encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
        `</Relationships>`,
    ),
    "word/_rels/document.xml.rels": enc.encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
        `</Relationships>`,
    ),
    "word/styles.xml": enc.encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
        `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:sz w:val="22"/></w:rPr></w:style>` +
        `<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:rPr><w:b/><w:sz w:val="36"/></w:rPr></w:style>` +
        `<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:rPr><w:b/><w:sz w:val="28"/></w:rPr></w:style>` +
        `</w:styles>`,
    ),
    "word/document.xml": enc.encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
        `<w:body>${bodyXml}<w:sectPr/></w:body></w:document>`,
    ),
  };
  return zipSync(files, { level: 6 });
}

export function parseDocx(raw: Uint8Array): DocData {
  try {
    const files = unzipSync(raw);
    const docXml = files["word/document.xml"];
    if (!docXml) return { blocks: [{ kind: "p", text: "" }] };
    const xml = dec.decode(docXml);
    const blocks: DocBlock[] = [];
    const pRe = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g;
    let m: RegExpExecArray | null;
    while ((m = pRe.exec(xml))) {
      const inner = m[1];
      const style = /<w:pStyle\b[^>]*w:val="([^"]+)"/.exec(inner)?.[1] || "";
      const texts: string[] = [];
      const tRe = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g;
      let tm: RegExpExecArray | null;
      while ((tm = tRe.exec(inner))) texts.push(xmlUnesc(tm[1]));
      const text = texts.join("");
      let kind: DocBlock["kind"] = "p";
      if (/Heading1|Title/i.test(style)) kind = "h1";
      else if (/Heading2|Subtitle/i.test(style)) kind = "h2";
      else if (text.startsWith("• ")) {
        blocks.push({ kind: "li", text: text.slice(2) });
        continue;
      }
      blocks.push({ kind, text });
    }
    return { blocks: blocks.length ? blocks : [{ kind: "p", text: "" }] };
  } catch {
    return { blocks: [{ kind: "p", text: "" }] };
  }
}

// ---------- XLSX (SpreadsheetML) ----------

export interface SheetData {
  name: string;
  rows: string[][];
}

function colLetter(index: number) {
  let n = index + 1;
  let s = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function colIndex(letters: string) {
  let n = 0;
  for (let i = 0; i < letters.length; i++) {
    n = n * 26 + (letters.charCodeAt(i) - 64);
  }
  return n - 1;
}

export function buildXlsx(data: SheetData): Uint8Array {
  const sheetName = (data.name || "Sheet1")
    .replace(/[\\/*?:[\]]/g, "")
    .slice(0, 31) || "Sheet1";
  const rows = Array.isArray(data.rows) ? data.rows : [];
  const rowsXml = rows
    .map((cells, rIdx) => {
      if (!Array.isArray(cells)) return "";
      const cellXml = cells
        .map((val, cIdx) => {
          const s = String(val ?? "");
          if (!s) return "";
          const ref = `${colLetter(cIdx)}${rIdx + 1}`;
          if (s.startsWith("=")) {
            return `<c r="${ref}"><f>${xmlEsc(s.slice(1))}</f></c>`;
          }
          if (/^-?\d+(?:\.\d+)?$/.test(s.trim())) {
            return `<c r="${ref}"><v>${s.trim()}</v></c>`;
          }
          return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(s)}</t></is></c>`;
        })
        .filter(Boolean)
        .join("");
      return cellXml ? `<row r="${rIdx + 1}">${cellXml}</row>` : "";
    })
    .filter(Boolean)
    .join("");

  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": enc.encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
        `<Default Extension="xml" ContentType="application/xml"/>` +
        `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
        `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
        `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
        `</Types>`,
    ),
    "_rels/.rels": enc.encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
        `</Relationships>`,
    ),
    "xl/workbook.xml": enc.encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
        `<sheets><sheet name="${xmlEsc(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    ),
    "xl/_rels/workbook.xml.rels": enc.encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
        `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
        `</Relationships>`,
    ),
    "xl/styles.xml": enc.encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
        `<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>` +
        `<fills count="1"><fill><patternFill patternType="none"/></fill></fills>` +
        `<borders count="1"><border/></borders>` +
        `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
        `<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>` +
        `</styleSheet>`,
    ),
    "xl/worksheets/sheet1.xml": enc.encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
        `<sheetData>${rowsXml}</sheetData></worksheet>`,
    ),
  };
  return zipSync(files, { level: 6 });
}

export function parseXlsx(raw: Uint8Array): SheetData {
  try {
    const files = unzipSync(raw);
    const shared: string[] = [];
    if (files["xl/sharedStrings.xml"]) {
      const ssXml = dec.decode(files["xl/sharedStrings.xml"]);
      const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
      let m: RegExpExecArray | null;
      while ((m = siRe.exec(ssXml))) {
        const parts: string[] = [];
        const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
        let tm: RegExpExecArray | null;
        while ((tm = tRe.exec(m[1]))) parts.push(xmlUnesc(tm[1]));
        shared.push(parts.join(""));
      }
    }
    const wbXml = files["xl/workbook.xml"]
      ? dec.decode(files["xl/workbook.xml"])
      : "";
    const name =
      xmlUnesc(/<sheet\b[^>]*name="([^"]+)"/.exec(wbXml)?.[1] || "Sheet1");
    const sheetBytes =
      files["xl/worksheets/sheet1.xml"] ||
      Object.entries(files).find(([k]) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k))?.[1];
    if (!sheetBytes) return { name, rows: [] };
    const xml = dec.decode(sheetBytes);
    const rows: string[][] = [];
    const cRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
    let m: RegExpExecArray | null;
    while ((m = cRe.exec(xml))) {
      const attrs = m[1];
      const inner = m[2];
      const ref = /r="([A-Z]+)(\d+)"/.exec(attrs);
      if (!ref) continue;
      const c = colIndex(ref[1]);
      const r = Number(ref[2]) - 1;
      if (r < 0 || r > 500 || c < 0 || c > 100) continue;
      while (rows.length <= r) rows.push([]);
      while (rows[r].length <= c) rows[r].push("");

      const t = /t="([^"]+)"/.exec(attrs)?.[1] || "";
      const f = /<f\b[^>]*>([\s\S]*?)<\/f>/.exec(inner)?.[1];
      if (f != null) {
        rows[r][c] = "=" + xmlUnesc(f);
      } else if (t === "inlineStr") {
        const parts: string[] = [];
        const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
        let tm: RegExpExecArray | null;
        while ((tm = tRe.exec(inner))) parts.push(xmlUnesc(tm[1]));
        rows[r][c] = parts.join("");
      } else {
        const v = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner)?.[1] || "";
        rows[r][c] =
          t === "s" ? shared[Number(v)] ?? "" : xmlUnesc(v);
      }
    }
    return { name, rows };
  } catch {
    return { name: "Sheet1", rows: [] };
  }
}

// ---------- PPTX (PresentationML) ----------

export interface SlideItem {
  title: string;
  body: string;
}

export interface DeckData {
  slides: SlideItem[];
}

function slideXml(slide: SlideItem) {
  const title = xmlEsc(slide.title || "");
  const bodyParas = String(slide.body || "")
    .split("\n")
    .map(
      (line) =>
        `<a:p><a:r><a:rPr lang="en-US" sz="2200"/><a:t>${xmlEsc(line)}</a:t></a:r></a:p>`,
    )
    .join("");
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
    `<p:cSld><p:spTree>` +
    `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
    `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
    `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="685800" y="548640"/><a:ext cx="10820400" cy="1143000"/></a:xfrm></p:spPr>` +
    `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="4000" b="1"/><a:t>${title}</a:t></a:r></a:p></p:txBody></p:sp>` +
    `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Content 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="685800" y="1828800"/><a:ext cx="10820400" cy="4343400"/></a:xfrm></p:spPr>` +
    `<p:txBody><a:bodyPr/><a:lstStyle/>${bodyParas}</p:txBody></p:sp>` +
    `</p:spTree></p:cSld></p:sld>`
  );
}

export function buildPptx(data: DeckData): Uint8Array {
  const slides =
    Array.isArray(data.slides) && data.slides.length
      ? data.slides
      : [{ title: "Untitled presentation", body: "" }];

  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": enc.encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
        `<Default Extension="xml" ContentType="application/xml"/>` +
        `<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>` +
        `<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>` +
        `<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>` +
        slides
          .map(
            (_, i) =>
              `<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
          )
          .join("") +
        `</Types>`,
    ),
    "_rels/.rels": enc.encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>` +
        `</Relationships>`,
    ),
    "ppt/presentation.xml": enc.encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
        `<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>` +
        `<p:sldIdLst>` +
        slides
          .map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`)
          .join("") +
        `</p:sldIdLst>` +
        `<p:sldSz cx="12192000" cy="6858000" type="screen16x9"/>` +
        `<p:notesSz cx="6858000" cy="9144000"/>` +
        `</p:presentation>`,
    ),
    "ppt/_rels/presentation.xml.rels": enc.encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>` +
        slides
          .map(
            (_, i) =>
              `<Relationship Id="rId${i + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i + 1}.xml"/>`,
          )
          .join("") +
        `</Relationships>`,
    ),
    "ppt/slideMasters/slideMaster1.xml": enc.encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
        `<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>` +
        `<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>` +
        `<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>` +
        `</p:sldMaster>`,
    ),
    "ppt/slideMasters/_rels/slideMaster1.xml.rels": enc.encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>` +
        `</Relationships>`,
    ),
    "ppt/slideLayouts/slideLayout1.xml": enc.encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="obj" preserve="1">` +
        `<p:cSld name="Title and Content"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>` +
        `</p:sldLayout>`,
    ),
    "ppt/slideLayouts/_rels/slideLayout1.xml.rels": enc.encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>` +
        `</Relationships>`,
    ),
  };

  slides.forEach((s, i) => {
    const n = i + 1;
    files[`ppt/slides/slide${n}.xml`] = enc.encode(slideXml(s));
    files[`ppt/slides/_rels/slide${n}.xml.rels`] = enc.encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>` +
        `</Relationships>`,
    );
  });

  return zipSync(files, { level: 6 });
}

export function parsePptx(raw: Uint8Array): DeckData {
  try {
    const files = unzipSync(raw);
    const slideEntries = Object.entries(files)
      .filter(([k]) => /^ppt\/slides\/slide\d+\.xml$/.test(k))
      .sort((a, b) => {
        const na = Number(/slide(\d+)\.xml$/.exec(a[0])?.[1] || 0);
        const nb = Number(/slide(\d+)\.xml$/.exec(b[0])?.[1] || 0);
        return na - nb;
      });
    const slides: SlideItem[] = slideEntries.map(([, buf]) => {
      const xml = dec.decode(buf);
      const spRe = /<p:sp\b[^>]*>([\s\S]*?)<\/p:sp>/g;
      const shapes: string[] = [];
      let m: RegExpExecArray | null;
      while ((m = spRe.exec(xml))) {
        const pRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g;
        const lines: string[] = [];
        let pm: RegExpExecArray | null;
        while ((pm = pRe.exec(m[1]))) {
          const parts: string[] = [];
          const tRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g;
          let tm: RegExpExecArray | null;
          while ((tm = tRe.exec(pm[1]))) parts.push(xmlUnesc(tm[1]));
          lines.push(parts.join(""));
        }
        shapes.push(lines.join("\n"));
      }
      return {
        title: (shapes[0] || "").trim(),
        body: shapes.slice(1).join("\n\n").trim(),
      };
    });
    return {
      slides: slides.length ? slides : [{ title: "", body: "" }],
    };
  } catch {
    return { slides: [{ title: "", body: "" }] };
  }
}

// ---------- Drive Office API routes ----------

type OfficeKind = "docx" | "xlsx" | "pptx" | "md";

function detectOfficeKind(name: string): OfficeKind | null {
  const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  if (ext === "docx") return "docx";
  if (ext === "xlsx") return "xlsx";
  if (ext === "pptx") return "pptx";
  if (ext === "md" || ext === "txt") return "md";
  return null;
}

function encodeOffice(kind: OfficeKind, data: unknown): Uint8Array {
  if (kind === "docx") {
    return buildDocx((data as DocData) || { blocks: [{ kind: "h1", text: "Untitled document" }, { kind: "p", text: "" }] });
  }
  if (kind === "xlsx") {
    return buildXlsx((data as SheetData) || { name: "Sheet1", rows: [["Item", "Notes", "Amount"], ["", "", ""]] });
  }
  if (kind === "pptx") {
    return buildPptx((data as DeckData) || { slides: [{ title: "Untitled presentation", body: "Add your key points here" }] });
  }
  const text =
    typeof (data as { text?: string })?.text === "string"
      ? (data as { text: string }).text
      : "# Untitled note\n\n";
  return enc.encode(text);
}

export async function officeCreate(
  r: Request,
  e: Env,
  u: Account,
  resolveDest: (
    e: Env,
    u: Account,
    parent: string,
  ) => Promise<{ targetAccount: string; ownerTag: string }>,
  ctx?: ExecutionContext,
) {
  const body = await input<{
    kind: OfficeKind;
    name: string;
    parent?: string;
    data?: unknown;
  }>(r, 2 << 20);
  check(
    ["docx", "xlsx", "pptx", "md"].includes(body.kind),
    400,
    "Choose a document, spreadsheet, presentation, or note.",
  );
  const ext = "." + body.kind;
  let name = (typeof body.name === "string" ? body.name.trim() : "") || "Untitled";
  if (!name.toLowerCase().endsWith(ext)) name += ext;
  check(fileName(name), 400, "Invalid file name.");
  const parent = typeof body.parent === "string" ? body.parent : "";
  const target = await resolveDest(e, u, parent);

  const payload = encodeOffice(body.kind, body.data);
  const item = entry(
    "f-" + uuid(),
    "file",
    name,
    target.targetAccount,
    target.ownerTag,
    parent,
  );
  item.sha = await digest(payload);
  const saved = await store(e, item, payload);
  warmThumb(e, saved, ctx);
  return json(
    {
      id: saved.id,
      name: saved.name,
      kind: body.kind,
      revision: saved.revision,
    },
    201,
  );
}

export async function officeOpen(e: Env, u: Account, id: string) {
  const { item, role } = await authorizeItem(e, u, id, "viewer");
  check(!item.trashed && item.kind === "file", 404, "Not found.");
  const kind = detectOfficeKind(item.name);
  check(kind, 400, "This file type cannot be opened in the quick editor.");
  const obj = found(await e.BUCKET.get(item.blob));
  const raw = new Uint8Array(await obj.arrayBuffer());
  const data =
    kind === "docx"
      ? parseDocx(raw)
      : kind === "xlsx"
        ? parseXlsx(raw)
        : kind === "pptx"
          ? parsePptx(raw)
          : { text: dec.decode(raw) };
  return json({
    id: item.id,
    name: item.name,
    kind,
    revision: item.revision,
    role,
    data,
  });
}

export async function officeSave(
  r: Request,
  e: Env,
  u: Account,
  id: string,
  ctx?: ExecutionContext,
) {
  const { item: old } = await authorizeItem(e, u, id, "editor");
  check(!old.trashed && old.kind === "file", 404, "Not found.");
  const kind = detectOfficeKind(old.name);
  check(kind, 400, "Unsupported document format.");
  const body = await input<{ data: unknown }>(r, 10 << 20);
  const payload = encodeOffice(kind, body.data);
  const next = entry(
    old.id,
    "file",
    old.name,
    old.account,
    old.owner,
    old.parent,
    !!old.shared,
  );
  next.sha = await digest(payload);
  next.updated = iso();
  const saved = await store(e, next, payload, old);
  warmThumb(e, saved, ctx);
  return json({ id: saved.id, revision: saved.revision, size: saved.size });
}

/**
 * In-place binary file update for embedded ArtCraft WASM editors (`wordcraft`,
 * `gridcraft`, `deckcraft`). Preserves item ID, parent, sharing, and alias.
 */
export async function updateBinary(
  r: Request,
  e: Env,
  u: Account,
  id: string,
  ctx?: ExecutionContext,
) {
  const { item: old } = await authorizeItem(e, u, id, "editor");
  check(!old.trashed && old.kind === "file", 404, "Not found.");
  const payload = await bytes(r, 16 << 20);
  if (!payload.length) {
    throw new HttpError(400, "Empty file content.");
  }
  const next = entry(
    old.id,
    "file",
    old.name,
    old.account,
    old.owner,
    old.parent,
    !!old.shared,
  );
  next.sha = await digest(payload);
  next.updated = iso();
  const saved = await store(e, next, payload, old);
  warmThumb(e, saved, ctx);
  return json({ id: saved.id, revision: saved.revision, size: saved.size });
}
