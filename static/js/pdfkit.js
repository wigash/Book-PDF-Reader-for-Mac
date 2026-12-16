// PDF.js setup plus the bits Folio needs from a book: metadata, a cover, and its body text size.

import * as pdfjsLib from "../vendor/pdfjs/build/pdf.min.mjs";

export { pdfjsLib };

const VENDOR = new URL("../vendor/pdfjs/", import.meta.url);
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL("build/pdf.worker.min.mjs", VENDOR).href;

export const DOC_OPTIONS = {
  cMapUrl: new URL("cmaps/", VENDOR).href,
  cMapPacked: true,
  standardFontDataUrl: new URL("standard_fonts/", VENDOR).href,
  wasmUrl: new URL("wasm/", VENDOR).href,
  iccUrl: new URL("iccs/", VENDOR).href,
};

let viewerModule = null;
export function loadViewerModule() {
  viewerModule ||= import("../vendor/pdfjs/web/pdf_viewer.min.mjs");
  return viewerModule;
}

export function openPdf(url, { onPassword } = {}) {
  const task = pdfjsLib.getDocument({ url, ...DOC_OPTIONS });
  if (onPassword) task.onPassword = onPassword;
  return task;
}

export const isPasswordError = (err) => err?.name === "PasswordException";

// ------------------------------------------------------------------ metadata

const JUNK_TITLE = [
  /^(untitled|unknown|document|title|book|layout|print|pdf|none|null)[\s\d_-]*$/i,
  /\.(docx?|rtf|pdf|indd|qxd|qxp|tex|txt|odt|pages|ps|dvi|html?|epub|mobi|xps)$/i,
  /^microsoft (word|powerpoint|excel)\b/i,
  /^[a-z]:\\|^\/|\\\\/i,
  /^[\w.-]*\d[\w.-]*$/, // single token containing digits: "978-0-12", "doc_0012"
];

export function goodTitle(title) {
  if (typeof title !== "string") return null;
  const t = title.replace(/\s+/g, " ").trim();
  if (t.length < 2 || t.length > 200) return null;
  if (JUNK_TITLE.some((re) => re.test(t))) return null;
  return t;
}

const JUNK_AUTHOR = /^(admin(istrator)?|user|owner|unknown( author)?|author|anonymous|anon|default|pc|mac|none|null|microsoft office user|[a-z]{1,2}\d*)$/i;

export function goodAuthor(author) {
  if (typeof author !== "string") return null;
  const a = author.replace(/\s+/g, " ").trim();
  if (a.length < 2 || a.length > 160 || JUNK_AUTHOR.test(a)) return null;
  return a;
}

function xmpValue(metadata, key) {
  try {
    const v = metadata?.get(key);
    if (Array.isArray(v)) return v.join(", ");
    return typeof v === "string" ? v : null;
  } catch {
    return null;
  }
}

/** Split "Title - Author" style file names when the author is already known. */
function splitTitle(current, author) {
  if (!author || !current.includes(" - ")) return null;
  const parts = current.split(" - ").map((s) => s.trim()).filter(Boolean);
  if (parts.length !== 2) return null;
  const a = author.toLowerCase();
  const surname = a.split(/[\s,]+/).filter((w) => w.length > 2).pop() || a;
  if (parts[1].toLowerCase().includes(surname)) return parts[0];
  if (parts[0].toLowerCase().includes(surname)) return parts[1];
  return null;
}

/**
 * Most common text size (in PDF points) across a few pages from the middle of the book,
 * weighted by character count. That's the body text. Returns null for image-only PDFs.
 */
export async function estimateBodyPt(pdf) {
  const n = pdf.numPages;
  const picks = n <= 4
    ? Array.from({ length: n }, (_, i) => i + 1)
    : [...new Set([0.3, 0.45, 0.6].map((f) => Math.min(n, Math.max(1, Math.round(n * f)))))];
  const counts = new Map();
  let total = 0;
  for (const num of picks) {
    let page;
    try {
      page = await pdf.getPage(num);
      const content = await page.getTextContent();
      for (const item of content.items) {
        const text = item.str?.trim();
        if (!text || !item.transform) continue;
        const [a, b, c, d] = item.transform;
        const size = Math.hypot(c, d) || Math.hypot(a, b);
        if (!(size >= 4 && size <= 60)) continue;
        const key = Math.round(size * 2) / 2;
        counts.set(key, (counts.get(key) || 0) + text.length);
        total += text.length;
      }
    } catch {
      /* unreadable page: skip it */
    } finally {
      page?.cleanup();
    }
  }
  if (total < 80) return null;
  let best = null;
  let bestCount = 0;
  for (const [size, count] of counts) {
    if (count > bestCount || (count === bestCount && size < best)) { best = size; bestCount = count; }
  }
  return best;
}

async function renderCover(page, height) {
  const base = page.getViewport({ scale: 1 });
  const scale = Math.min(height / base.height, 1400 / base.width);
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(viewport.width));
  canvas.height = Math.max(1, Math.round(viewport.height));
  const ctx = canvas.getContext("2d", { alpha: false });
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport, background: "#ffffff" }).promise;
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.84));
  canvas.width = canvas.height = 0;
  return blob;
}

/**
 * Collect what the shelf needs from an open document:
 * { pages, aspect, pageSize, title, author, bodyPt, cover }.
 */
export async function describePdf(pdf, book, { coverHeight = 560, withBodyPt = true } = {}) {
  const first = await pdf.getPage(1);
  const vp = first.getViewport({ scale: 1 });
  const out = {
    pages: pdf.numPages,
    aspect: vp.width / vp.height,
    pageSize: [Math.round(vp.width * 100) / 100, Math.round(vp.height * 100) / 100],
    title: null,
    author: null,
    bodyPt: null,
    cover: null,
  };
  try {
    const { info, metadata } = await pdf.getMetadata();
    out.author = goodAuthor(xmpValue(metadata, "dc:creator")) || goodAuthor(info?.Author);
    out.title = goodTitle(xmpValue(metadata, "dc:title")) || goodTitle(info?.Title);
  } catch {
    /* no metadata */
  }
  if (!out.title) out.title = splitTitle(book.title, out.author);
  try {
    out.cover = await renderCover(first, coverHeight);
  } catch (err) {
    console.warn("Folio: couldn't render a cover", err);
  }
  if (withBodyPt) out.bodyPt = await estimateBodyPt(pdf);
  return out;
}

/** Open a book just long enough to describe it. */
export async function inspectBook(book, options) {
  const task = openPdf(book.fileUrl);
  try {
    const pdf = await task.promise;
    return await describePdf(pdf, book, options);
  } finally {
    task.destroy();
  }
}
