// "Ideal fit": choose how to lay out a book's pages for the current window.
//
// The idea: on a Mac's wide screen, an open book (two pages side by side) is the most
// natural way to read, as long as the text stays comfortably large. If it doesn't, show one
// page at a time; if even a single page would make the text too small (a big A4 or Letter
// document on a laptop), scroll pages at a comfortable text size instead.
//
// All sizes are CSS pixels. PDF.js draws a page at scale 1 at 96 px per inch, so one PDF
// point (1/72 in) is 4/3 px.

export const PX_PER_PT = 96 / 72;
export const MIN_TEXT_PX = 12; // smallest body text we'll accept for whole-page views on a Mac screen
export const SPREAD_TEXT_PX = 14; // a spread that costs text size must still leave it this large
export const IDEAL_TEXT_PX = 17; // what we aim for when we have room to choose
export const MAX_SCROLL_TEXT_PX = 21; // don't blow text up past this when fitting width

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Fallback body size for scanned books (no text layer): proportional to page height. */
export function guessBodyPt(pageHeightPt) {
  return clamp(pageHeightPt / 60, 9.5, 12);
}

export function marginsFor(width, height) {
  if (width < 600) return { v: 10, h: 6 }; // phones: every pixel of width counts
  return {
    v: Math.round(clamp(height * 0.045, 16, 52)),
    h: Math.round(clamp(width * 0.03, 16, 56)),
  };
}

/**
 * @param {object} p
 * @param {number} p.width   reading area width
 * @param {number} p.height  reading area height
 * @param {{w:number,h:number}} p.unit page size at scale 1 (CSS px)
 * @param {number} p.bodyPt  body text size in PDF points
 * @param {string} p.layout  "auto" | "single" | "spread" | "scroll"
 * @param {string|number} p.zoom "fit" | "width" | numeric scale
 * @param {number} [p.scrollbar] width taken by a vertical scrollbar in scroll mode
 */
export function decideLayout({ width, height, unit, bodyPt, layout = "auto", zoom = "fit", scrollbar = 0 }) {
  const m = marginsFor(width, height);
  const availW = Math.max(80, width - 2 * m.h);
  const availH = Math.max(80, height - 2 * m.v);
  const textPerScale = bodyPt * PX_PER_PT;
  const landscape = unit.w > unit.h * 1.05;

  const fitPage = (cols) => Math.min(availH / unit.h, availW / (cols * unit.w));
  const fitWidth = (cols) => availW / (cols * unit.w);
  const single = fitPage(1);
  const spread = fitPage(2);
  const scrollFitWidth = Math.max(80, width - 2 * m.h - scrollbar) / unit.w;

  let mode = layout;
  let why = "manual";
  if (layout === "auto") {
    const singleOk = single * textPerScale >= MIN_TEXT_PX;
    // Height usually limits the size on a wide Mac screen. When two pages fit at the same size
    // as one, show the open book; when a spread would shrink the pages, it must still read well.
    const spreadFree = spread >= single * 0.97;
    const spreadOk = spread * textPerScale >= SPREAD_TEXT_PX && spread >= single * 0.72;
    if (!landscape && singleOk && (spreadFree || spreadOk)) {
      mode = "spread";
      why = "spread-fits";
    } else if (singleOk) {
      mode = "single";
      why = landscape ? "landscape" : "single-fits";
    } else {
      mode = "scroll";
      why = "too-small";
    }
  }

  let scale;
  if (typeof zoom === "number") {
    scale = zoom;
  } else if (mode === "scroll") {
    if (zoom === "width") {
      scale = scrollFitWidth;
    } else {
      const comfy = (layout === "auto" ? IDEAL_TEXT_PX : MAX_SCROLL_TEXT_PX) / textPerScale;
      scale = Math.max(Math.min(scrollFitWidth, comfy), Math.min(single, scrollFitWidth));
    }
  } else {
    const cols = mode === "spread" ? 2 : 1;
    scale = zoom === "width" ? fitWidth(cols) : fitPage(cols);
  }
  scale = clamp(scale, 0.1, 10);

  return {
    mode,
    scale,
    why,
    margins: m,
    textPx: scale * textPerScale,
    landscape,
    singleText: single * textPerScale,
    spreadText: spread * textPerScale,
  };
}

// ------------------------------------------------------------------ labels

const RATIOS = [
  [1, 1], [2, 3], [3, 4], [4, 5], [5, 7], [5, 8], [3, 5], [9, 16], [10, 16], [7, 10], [8, 11],
];

/** "2:3", "1:√2", "16:9"… for a page's width/height. */
export function ratioLabel(w, h) {
  const portrait = w <= h;
  const r = portrait ? w / h : h / w;
  if (Math.abs(r - Math.SQRT1_2) < 0.006) return portrait ? "1:√2" : "√2:1";
  let best = null;
  for (const [a, b] of RATIOS) {
    const err = Math.abs(a / b - r) / r;
    if (err < 0.015 && (!best || err < best.err)) best = { a, b, err };
  }
  if (!best) {
    const k = (1 / r).toFixed(2);
    return portrait ? `1:${k}` : `${k}:1`;
  }
  return portrait ? `${best.a}:${best.b}` : `${best.b}:${best.a}`;
}

const NAMED = [
  [612, 792, "US Letter"], [612, 1008, "US Legal"], [595.28, 841.89, "A4"], [419.53, 595.28, "A5"], [498.9, 708.66, "B5"],
];

/** Human page size: "6 × 9 in", with the paper name when it's a standard one. */
export function sizeLabel(wPt, hPt) {
  const fmt = (pt) => {
    const inches = pt / 72;
    const quarter = Math.round(inches * 4) / 4;
    if (Math.abs(inches - quarter) < 0.012) return String(quarter);
    return String(Math.round(inches * 10) / 10);
  };
  const inches = `${fmt(wPt)} × ${fmt(hPt)} in`;
  const [a, b] = wPt <= hPt ? [wPt, hPt] : [hPt, wPt];
  const named = NAMED.find(([w, h]) => Math.abs(w - a) < 4 && Math.abs(h - b) < 4);
  return named ? `${inches} (${named[2]})` : inches;
}
