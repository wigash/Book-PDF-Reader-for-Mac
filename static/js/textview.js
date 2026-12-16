// Text view: the book's words reflowed into one readable column, for phones and small windows.
//
// PDFs fix every line in place, so on a phone a whole page shrinks to tiny type. Here we read
// each page's text, rebuild lines and paragraphs (dropping running heads and page numbers,
// rejoining hyphenated words), and render them at a comfortable size. Pages load as you scroll,
// and the page you're on is reported back to the reader so your place is still saved.

import { h } from "./util.js";

const TERMINAL = /[.!?…:"”’)\]»]$/;
const PAGE_NUMBER = /^[\divxlcdm.\s\-–—|]+$/i;

function joinLines(a, b) {
  if (/[A-Za-zÀ-ÖØ-öø-ÿ]-$/.test(a) && /^[a-zà-öø-ÿ]/.test(b)) return a.slice(0, -1) + b;
  if (a.endsWith("­")) return a.slice(0, -1) + b;
  return `${a} ${b}`;
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((x, y) => x - y);
  return sorted[Math.floor(sorted.length / 2)];
}

function weightedMode(pairs) {
  const counts = new Map();
  for (const [key, weight] of pairs) counts.set(key, (counts.get(key) || 0) + weight);
  let best = null;
  let bestWeight = -1;
  for (const [key, weight] of counts) if (weight > bestWeight) { best = key; bestWeight = weight; }
  return best;
}

/** Turn PDF.js text items for one page into blocks: { type: "p"|"h"|"center", text, ... }. */
export function blocksFromText(items, view, bookBodyPt) {
  const [vx0, vy0, vx1, vy1] = view;
  const pageH = vy1 - vy0;

  // 1. Lines: group runs that share a baseline.
  const lines = [];
  let line = null;
  for (const item of items) {
    if (typeof item.str !== "string" || !item.transform) continue;
    const [a, b, c, d, x, y] = item.transform;
    const size = Math.hypot(c, d) || Math.hypot(a, b) || item.height || 10;
    const str = item.str.replace(/\s+/g, " ");
    if (str.trim()) {
      if (!line || Math.abs(y - line.y) > Math.max(size, line.size) * 0.55 || x < line.xEnd - line.size * 2) {
        line = { y, x, xEnd: x, size, text: "", weight: 0 };
        lines.push(line);
      }
      if (line.text && !/\s$/.test(line.text) && !/^\s/.test(str) && x - line.xEnd > size * 0.15) line.text += " ";
      line.text += str;
      line.xEnd = Math.max(line.xEnd, x + (item.width || 0));
      const run = str.trim().length;
      if (run > line.weight) { line.size = size; line.weight = run; }
    }
    if (item.hasEOL) line = null;
  }
  for (const ln of lines) ln.text = ln.text.replace(/\s+/g, " ").trim();
  let body = lines.filter((ln) => ln.text);
  if (!body.length) return [];

  // 2. Measure this page: body size, leading, margins.
  const size = bookBodyPt || weightedMode(body.map((ln) => [Math.round(ln.size * 2) / 2, ln.text.length])) || 10;
  const isBody = (ln) => Math.abs(ln.size - size) <= size * 0.15;
  const gaps = [];
  for (let i = 1; i < body.length; i++) {
    const dy = body[i - 1].y - body[i].y;
    if (isBody(body[i]) && isBody(body[i - 1]) && dy > 0 && dy < size * 3) gaps.push(dy);
  }
  const lead = median(gaps) || size * 1.3;
  const bodyLines = body.filter(isBody);
  const leftX = weightedMode(bodyLines.map((ln) => [Math.round(ln.x / 2) * 2, 1])) ?? vx0;
  const ends = bodyLines.map((ln) => ln.xEnd).sort((p, q) => p - q);
  const rightX = ends.length ? ends[Math.floor(ends.length * 0.85)] : vx1;

  // 3. Drop running heads and page numbers sitting apart from the text near the top or bottom.
  const band = pageH * 0.1;
  body = body.filter((ln, i) => {
    const nearTop = ln.y > vy1 - band;
    const nearBottom = ln.y < vy0 + band;
    if (!nearTop && !nearBottom) return true;
    if (PAGE_NUMBER.test(ln.text) && ln.text.length <= 12) return false;
    if (ln.size > size * 1.15) return true; // a chapter title, not a running head
    const neighbours = [body[i - 1], body[i + 1]].filter(Boolean);
    const isolated = neighbours.every((nb) => Math.abs(nb.y - ln.y) > lead * 1.6);
    return !(isolated && ln.text.length < 80);
  });

  // 4. Paragraphs.
  const blocks = [];
  let cur = null;
  let prev = null;
  for (const ln of body) {
    const big = ln.size >= size * 1.2 && ln.text.length <= 140;
    const small = ln.size <= size * 0.86;
    const indent = ln.x - leftX;
    const gap = prev ? prev.y - ln.y : 0;
    const centered = indent > size * 2 && rightX - ln.xEnd > size * 2 && Math.abs(indent - (rightX - ln.xEnd)) < size * 2.5;
    if (big) {
      if (cur?.type === "h" && prev && gap < ln.size * 2.2) cur.text = `${cur.text} ${ln.text}`;
      else blocks.push(cur = { type: "h", text: ln.text });
    } else if (centered && ln.text.length < 80 && !(cur?.type === "p" && !TERMINAL.test(cur.text) && gap < lead * 1.3)) {
      blocks.push(cur = { type: "center", text: ln.text });
    } else {
      const newPara = !cur || cur.type !== "p" || cur.small !== small
        || indent > size * 0.7
        || (prev && gap > lead * 1.45)
        || (prev && prev.xEnd < rightX - size * 2.5 && TERMINAL.test(prev.text));
      if (newPara) {
        blocks.push(cur = {
          type: "p",
          text: ln.text,
          small,
          noindent: indent <= size * 0.7,
          block: Boolean(prev && cur && gap > lead * 1.45 && indent <= size * 0.7),
        });
      } else {
        cur.text = joinLines(cur.text, ln.text);
      }
    }
    prev = ln;
  }
  if (blocks[0]?.type === "p" && blocks[0].noindent && !blocks[0].block) blocks[0].cont = true;
  return blocks;
}

export class TextView {
  constructor(reader) {
    this.reader = reader;
    this.el = document.getElementById("text-view");
    this.flow = document.getElementById("tv-flow");
    this.cache = new Map();
    this.first = 0;
    this.last = 0;
    this.active = false;
    this.loading = false;
    this.token = 0;
    this.reported = 0;
    this.chain = Promise.resolve();
    this.el.addEventListener("scroll", () => this.onScroll(), { passive: true });
  }

  /** Page loads run one at a time, in order, so two can't claim the same page. */
  queue(task) {
    const run = this.chain.then(task, task);
    this.chain = run.catch(() => {});
    return run;
  }

  get pageCount() {
    return this.reader.pageCount || 0;
  }

  reset() {
    this.cache.clear();
    this.hide();
  }

  setSize(px) {
    this.flow.style.setProperty("--tv-size", `${px}px`);
  }

  async show(page) {
    this.active = true;
    this.el.hidden = false;
    await this.renderAt(page);
  }

  hide() {
    this.active = false;
    this.token += 1;
    this.el.hidden = true;
    this.flow.replaceChildren();
    this.first = 0;
    this.last = 0;
  }

  section(page) {
    return this.flow.querySelector(`.tv-page[data-page="${page}"]`);
  }

  async renderAt(page) {
    const token = ++this.token;
    this.flow.replaceChildren();
    this.first = page;
    this.last = page - 1;
    await this.appendNext(token);
    while (token === this.token && this.last < this.pageCount && this.flow.offsetHeight < this.el.clientHeight * 2.2) {
      await this.appendNext(token);
    }
    if (token !== this.token) return;
    this.el.scrollTop = Math.max(0, (this.section(page)?.offsetTop ?? 0) - 16);
    this.reported = page;
    this.onScroll(); // load the neighbouring pages even if the scroll position didn't change
  }

  goTo(page) {
    if (!this.active) return;
    const sec = page >= this.first && page <= this.last ? this.section(page) : null;
    if (sec) {
      this.el.scrollTop = Math.max(0, sec.offsetTop - 16);
      this.reported = page;
    } else {
      this.renderAt(page);
    }
  }

  page(direction) {
    const smooth = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    this.el.scrollBy({ top: direction * (this.el.clientHeight - 56), behavior: smooth ? "smooth" : "auto" });
  }

  atEnd() {
    if (!this.active || this.last < this.pageCount) return false;
    const end = this.flow.querySelector(".tv-end");
    return Boolean(end) && end.offsetTop < this.el.scrollTop + this.el.clientHeight;
  }

  pageData(n) {
    if (!this.cache.has(n)) {
      this.cache.set(n, this.extract(n).catch((err) => {
        console.warn(`Folio: couldn't read the text of page ${n}`, err);
        return { blocks: [], failed: true };
      }));
    }
    return this.cache.get(n);
  }

  async extract(n) {
    const pdf = this.reader.pdf;
    const page = await pdf.getPage(n);
    const content = await page.getTextContent();
    const blocks = blocksFromText(content.items, page.view, this.reader.bodyPt);
    return { blocks };
  }

  build(n, data) {
    const sec = h("section", { class: "tv-page", dataset: { page: String(n) }, "aria-label": `Page ${n}` });
    if (!data.blocks.length) {
      sec.append(h("div", { class: "tv-note" },
        data.failed ? `Page ${n} couldn't be read.` : `Page ${n} has no text. It may be a picture or a scanned page.`,
        h("br"),
        h("button", { type: "button", class: "btn quiet small", onclick: () => this.reader.showPage(n) }, "Show this page")));
      return sec;
    }
    for (const b of data.blocks) {
      if (b.type === "h") sec.append(h("h2", null, b.text));
      else if (b.type === "center") sec.append(h("p", { class: "center" }, b.text));
      else {
        const cls = [b.cont && "cont", b.block && "block", b.small && "small", b.noindent && !b.cont && "noindent"].filter(Boolean).join(" ");
        sec.append(h("p", { class: cls || null }, b.text));
      }
    }
    return sec;
  }

  appendNext(token = this.token) {
    return this.queue(() => this.appendNow(token));
  }

  prependPrev(token = this.token) {
    return this.queue(() => this.prependNow(token));
  }

  async appendNow(token) {
    if (token !== this.token || this.last >= this.pageCount) return false;
    const n = this.last + 1;
    const data = await this.pageData(n);
    if (token !== this.token) return false;
    const sec = this.build(n, data);
    // Carry a paragraph across the page break instead of splitting it.
    const previous = this.flow.lastElementChild?.lastElementChild;
    const first = sec.firstElementChild;
    if (first?.classList.contains("cont") && previous?.tagName === "P" && !previous.classList.contains("center")
        && !TERMINAL.test(previous.textContent.trim())) {
      previous.textContent = joinLines(previous.textContent, first.textContent);
      first.remove();
    }
    this.flow.append(sec);
    this.last = n;
    if (n === this.pageCount) this.flow.append(h("p", { class: "tv-end" }, "End of the book"));
    return true;
  }

  async prependNow(token) {
    if (token !== this.token || this.first <= 1) return false;
    const n = this.first - 1;
    const data = await this.pageData(n);
    if (token !== this.token) return false;
    const before = this.el.scrollHeight;
    this.flow.prepend(this.build(n, data));
    this.el.scrollTop += this.el.scrollHeight - before;
    this.first = n;
    return true;
  }

  onScroll() {
    if (this.queued) return;
    this.queued = true;
    requestAnimationFrame(() => {
      this.queued = false;
      this.afterScroll();
    });
  }

  async afterScroll() {
    if (!this.active) return;
    const el = this.el;
    if (!this.loading) {
      this.loading = true;
      try {
        if (el.scrollTop + el.clientHeight > el.scrollHeight - el.clientHeight * 1.5) await this.appendNext();
        if (el.scrollTop < el.clientHeight * 0.8) await this.prependPrev();
      } finally {
        this.loading = false;
      }
    }
    const top = el.scrollTop + 28;
    let current = this.first;
    for (const sec of this.flow.children) {
      if (!sec.dataset.page) continue;
      current = Number(sec.dataset.page);
      if (sec.offsetTop + sec.offsetHeight > top) break;
    }
    if (current && current !== this.reported) {
      this.reported = current;
      this.reader.onTextPage(current);
    }
    if (this.atEnd()) this.reader.checkFinished();
  }
}
