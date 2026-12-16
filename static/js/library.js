// The bookshelf: covers on oak shelves, a "continue reading" stand, uploads and book actions.

import { api } from "./api.js";
import {
  $, h, icon, clamp, debounce, toast, ask, showMenu, popover, setRadio, wireRadioGroup,
  formatDuration, percentLabel, quote, clothFor, fold, titleKey, authorKey,
} from "./util.js";
import { inspectBook } from "./pdfkit.js";
import { phoneSummary } from "./phone.js";

const isPdfFile = (file) => file.type === "application/pdf" || /\.pdf$/i.test(file.name);

export class Shelf {
  constructor(store, { onAppearance, onPhone }) {
    this.store = store;
    this.onAppearance = onAppearance;
    this.onPhone = onPhone;
    this.root = $("#library");
    this.shelvesEl = $("#shelves");
    this.nowEl = $("#now-reading");
    this.emptyEl = $("#empty-state");
    this.noResults = $("#no-results");
    this.searchInput = $("#lib-search");
    this.sortSelect = $("#lib-sort");
    this.fileInput = $("#file-input");
    this.query = "";
    this.dirty = true;
    this.inspectQueue = new Set();
    this.inspected = new Set();
    this.inspecting = false;

    this.wire();
    store.listeners.add(() => {
      this.dirty = true;
      if (this.visible) this.renderSoon();
    });
  }

  get visible() {
    return !this.root.hidden;
  }

  wire() {
    this.renderSoon = debounce(() => this.render(), 30);
    this.searchInput.addEventListener("input", debounce(() => {
      this.query = this.searchInput.value;
      this.render();
    }, 60));
    this.searchInput.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this.searchInput.value) {
        e.preventDefault();
        this.searchInput.value = "";
        this.query = "";
        this.render();
      }
    });
    this.sortSelect.addEventListener("change", () => {
      const sort = this.sortSelect.value;
      this.store.prefs.sort = sort;
      this.render();
      api.updatePrefs({ sort }).catch((err) => toast(err.message, { error: true }));
    });

    const pick = () => this.fileInput.click();
    $("#add-books").addEventListener("click", pick);
    this.root.addEventListener("click", (e) => {
      if (e.target.closest("[data-action=add-books]")) pick();
    });
    this.fileInput.addEventListener("change", () => {
      const files = Array.from(this.fileInput.files || []);
      this.fileInput.value = "";
      if (files.length) this.addFiles(files);
    });

    window.addEventListener("resize", debounce(() => { if (this.visible) this.render(); }, 120));
    const bar = $(".lib-bar", this.root);
    window.addEventListener("scroll", () => bar.classList.toggle("scrolled", window.scrollY > 4), { passive: true });

    document.addEventListener("keydown", (e) => {
      if (!this.visible || document.getElementById("dialog").open) return;
      const typing = e.target.closest?.("input, textarea, select");
      if (((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") || (e.key === "/" && !typing)) {
        e.preventDefault();
        this.searchInput.focus();
        this.searchInput.select();
      }
    });

    this.installDropTarget();
    this.wireSettings();
  }

  wireSettings() {
    const panel = $("#lib-settings");
    this.settings = popover($("#lib-settings-btn"), panel, {
      onOpen: () => {
        setRadio($('[data-pref="appearance"]', panel), this.store.prefs.appearance);
        $("#lib-path").textContent = this.store.libraryPath || "";
        $("#lib-version").textContent = `Folio ${this.store.version}`;
        if (this.store.local) {
          phoneSummary().then((text) => {
            if (text) $("#phone-summary").textContent = text === "Off"
              ? "Open your shelf on your phone over Wi-Fi, with your place kept in sync."
              : text;
          });
        }
      },
    });
    wireRadioGroup($('[data-pref="appearance"]', panel), (value) => {
      this.store.prefs.appearance = value;
      setRadio($('[data-pref="appearance"]', panel), value);
      this.onAppearance();
      api.updatePrefs({ appearance: value }).catch((err) => toast(err.message, { error: true }));
    });
    panel.addEventListener("click", async (e) => {
      const action = e.target.closest("[data-action]")?.dataset.action;
      if (action === "phone") {
        this.settings.close();
        this.onPhone?.();
      } else if (action === "reveal-library") {
        api.reveal().catch((err) => toast(err.message, { error: true }));
      } else if (action === "stop-server") {
        this.settings.close();
        const ok = await ask({
          title: "Stop Folio?",
          message: "Your place in every book is already saved. Open the Folio app whenever you want to read again.",
          ok: "Stop Folio",
        });
        if (!ok) return;
        try {
          await api.shutdown();
        } catch { /* it may already be gone */ }
        document.body.replaceChildren(h("main", { class: "stopped" },
          h("h1", null, "Folio has stopped"),
          h("p", null, "Open the Folio app to start it again. You can close this window.")));
        document.body.classList.add("is-stopped");
      }
    });
  }

  installDropTarget() {
    const overlay = $("#drop-overlay");
    let depth = 0;
    const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes("Files");
    window.addEventListener("dragenter", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth += 1;
      overlay.hidden = false;
    });
    window.addEventListener("dragover", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    });
    window.addEventListener("dragleave", (e) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) overlay.hidden = true;
    });
    window.addEventListener("drop", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      overlay.hidden = true;
      const files = Array.from(e.dataTransfer.files || []);
      if (files.length) this.addFiles(files);
    });
  }

  show() {
    this.root.hidden = false;
    this.sortSelect.value = this.store.prefs.sort || "recent";
    this.render();
  }

  hide() {
    this.root.hidden = true;
    this.settings.close();
  }

  // ------------------------------------------------------------------ rendering

  sorted(books) {
    const sort = this.store.prefs.sort || "recent";
    const byTitle = (a, b) => titleKey(a.title).localeCompare(titleKey(b.title), undefined, { numeric: true });
    const list = [...books];
    if (sort === "title") list.sort(byTitle);
    else if (sort === "author") list.sort((a, b) => authorKey(a.author).localeCompare(authorKey(b.author)) || byTitle(a, b));
    else if (sort === "added") list.sort((a, b) => b.addedAt - a.addedAt);
    else if (sort === "progress") {
      const rank = (b) => (b.finished ? 2 : b.progress > 0 ? 0 : 1);
      list.sort((a, b) => rank(a) - rank(b) || b.progress - a.progress || byTitle(a, b));
    } else {
      list.sort((a, b) => (b.lastOpenedAt || 0) - (a.lastOpenedAt || 0) || b.addedAt - a.addedAt);
    }
    return list;
  }

  render() {
    this.dirty = false;
    const all = [...this.store.books.values()];
    const empty = all.length === 0;
    this.emptyEl.hidden = !empty;
    this.shelvesEl.hidden = empty;
    if (empty) {
      this.nowEl.hidden = true;
      this.noResults.hidden = true;
      this.renderEmptyShelf();
      return;
    }
    const q = fold(this.query.trim());
    const list = this.sorted(all).filter((b) => !q || fold(`${b.title} ${b.author} ${b.fileName}`).includes(q));
    this.renderNow(all, Boolean(q));
    this.noResults.hidden = list.length > 0;
    if (!list.length) this.noResults.textContent = `Nothing on your shelf matches ${quote(this.query.trim())}.`;
    this.renderShelves(list);
  }

  metrics(width) {
    if (width >= 1100) return { coverH: 212, gap: 30, pad: 30 };
    if (width >= 820) return { coverH: 192, gap: 28, pad: 28 };
    if (width >= 560) return { coverH: 168, gap: 22, pad: 18 };
    return { coverH: 142, gap: 18, pad: 14 };
  }

  coverSize(book, coverH) {
    const aspect = clamp(book.aspect || 0.667, 0.45, 2.2);
    const w = Math.round(coverH * Math.min(aspect, 1.3));
    const ch = aspect > 1.3 ? Math.round(w / aspect) : coverH;
    return { w, h: ch };
  }

  renderShelves(list) {
    const width = this.shelvesEl.clientWidth || this.root.clientWidth - 64;
    const { coverH, gap, pad } = this.metrics(width);
    this.shelvesEl.style.setProperty("--cover-h", `${coverH}px`);
    this.shelvesEl.style.setProperty("--book-gap", `${gap}px`);
    this.shelvesEl.style.setProperty("--shelf-pad", `${pad}px`);
    const avail = Math.max(120, width - 2 * pad);
    const rows = [];
    let row = [];
    let used = 0;
    for (const book of list) {
      const size = this.coverSize(book, coverH);
      const add = row.length ? gap + size.w : size.w;
      if (row.length && used + add > avail) {
        rows.push(row);
        row = [];
        used = 0;
      }
      used += row.length ? gap + size.w : size.w;
      row.push({ book, size });
    }
    if (row.length) rows.push(row);
    this.shelvesEl.replaceChildren(...rows.map((items) => h("div", { class: "shelf" },
      h("div", { class: "shelf-books", role: "list" }, items.map(({ book, size }) => this.bookEl(book, size, coverH))),
      h("div", { class: "plank", "aria-hidden": "true" }))));
  }

  renderEmptyShelf() {
    if (this.emptyEl.querySelector(".empty-shelf")) return;
    const shelf = h("div", { class: "empty-shelf shelves", style: { "--cover-h": "150px" }, "aria-hidden": "true" },
      h("div", { class: "shelf" }, h("div", { class: "plank" })));
    this.emptyEl.append(shelf);
  }

  coverEl(book, size) {
    const style = { width: `${size.w}px`, height: `${size.h}px`, "--cloth": clothFor(book.id) };
    if (book.coverUrl) {
      return h("span", { class: "cover", style },
        h("img", { src: book.coverUrl, alt: "", loading: "lazy", decoding: "async", draggable: "false" }));
    }
    style["--gen-size"] = `${clamp(Math.round(size.w / 8.5), 11, 18)}px`;
    return h("span", { class: "cover generated", style },
      h("span", null, h("span", { class: "gen-title" }, book.title), h("span", { class: "gen-rule" })),
      h("span", { class: "gen-author" }, book.author || ""));
  }

  bookEl(book, size, coverH) {
    const inProgress = !book.finished && book.lastOpenedAt && book.progress > 0;
    const label = `${book.title}${book.author ? `, by ${book.author}` : ""}${book.finished ? ", finished" : inProgress ? `, ${percentLabel(book)} read` : ""}`;
    const hit = h("button", {
      type: "button", class: "book-hit", "aria-label": label, title: book.missing ? "The PDF is missing from the library folder" : null,
      onclick: () => this.open(book),
    }, this.coverEl(book, size), inProgress ? h("span", { class: "ribbon", style: { left: `${Math.round(size.w * 0.7)}px` } }) : null);

    let sub;
    if (book.missing) sub = h("div", { class: "book-sub" }, "File missing");
    else if (book.finished) sub = h("div", { class: "book-sub" }, icon("check"), "Finished");
    else if (inProgress) {
      sub = h("div", { class: "book-sub" },
        h("span", { class: "mini", "aria-hidden": "true" }, h("span", { style: { width: `${Math.round(book.progress * 100)}%` } })),
        percentLabel(book));
    } else sub = h("div", { class: "book-sub" }, book.author || "");

    const more = h("button", {
      type: "button", class: "book-more", "aria-label": `More options for ${book.title}`, "aria-haspopup": "menu", "aria-expanded": "false",
      style: { top: `${coverH - size.h + 8}px` },
      onclick: (e) => { e.stopPropagation(); this.menuFor(book, { anchor: e.currentTarget }); },
    }, icon("more"));

    const el = h("div", {
      class: `book${book.missing ? " missing" : ""}`, role: "listitem", dataset: { id: book.id },
      oncontextmenu: (e) => { e.preventDefault(); this.menuFor(book, { x: e.clientX, y: e.clientY }); },
    }, hit, more, h("div", { class: "book-caption", style: { width: `${size.w}px` } }, h("p", { class: "book-title" }, book.title), sub));
    return el;
  }

  renderNow(all, searching) {
    const current = all
      .filter((b) => b.lastOpenedAt && !b.finished && !b.missing)
      .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)[0];
    if (!current || searching) {
      this.nowEl.hidden = true;
      return;
    }
    const coverH = window.innerWidth < 560 ? 190 : 248;
    const size = this.coverSize(current, coverH);
    const pct = percentLabel(current);
    const spp = current.pagesRead >= 5 && current.readSeconds > 30
      ? current.readSeconds / current.pagesRead
      : this.store.stats?.secondsPerPage;
    const left = spp && current.pages ? formatDuration((current.pages - current.page) * spp) : "";
    const meta = current.pages
      ? `Page ${current.page.toLocaleString()} of ${current.pages.toLocaleString()}${left ? `, about ${left} left` : ""}`
      : "";
    this.nowEl.replaceChildren(
      h("div", { class: "now-stand", style: { "--cover-h": `${coverH}px` } },
        h("button", {
          type: "button", class: "book-hit", "aria-label": `Continue reading ${current.title}`,
          onclick: () => this.open(current),
        }, this.coverEl(current, size), h("span", { class: "ribbon", style: { left: `${Math.round(size.w * 0.7)}px` } })),
        h("div", { class: "plank", "aria-hidden": "true" })),
      h("div", { class: "now-text" },
        h("h1", { class: "now-title" }, current.title),
        current.author ? h("p", { class: "now-author" }, current.author) : null,
        current.chapter ? h("p", { class: "now-chapter" }, current.chapter) : null,
        h("div", { class: "now-progress" },
          h("div", { class: "bar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(Math.round(current.progress * 100)), "aria-label": "Progress" },
            h("span", { style: { width: `${current.progress * 100}%` } })),
          h("span", { class: "now-pct" }, pct)),
        meta ? h("p", { class: "now-meta" }, meta) : h("div", { style: { height: "16px" } }),
        h("button", { type: "button", class: "btn primary large", onclick: () => this.open(current) },
          icon("open"), h("span", null, "Continue reading"))),
    );
    this.nowEl.hidden = false;
  }

  // ------------------------------------------------------------------ actions

  open(book) {
    if (book.missing) {
      toast(`The PDF for ${quote(book.title)} is missing from the library folder.`, { error: true });
      return;
    }
    location.hash = `#/read/${book.id}`;
  }

  menuFor(book, position) {
    const started = book.finished || book.progress > 0 || book.lastOpenedAt;
    const items = [
      { label: "Open", icon: "open", action: () => this.open(book) },
      { label: "Edit details…", icon: "pencil", action: () => this.editDetails(book) },
      book.finished
        ? { label: "Mark as unread", icon: "undo", action: () => this.update(book, { reset: true }, `Marked ${quote(book.title)} as unread.`) }
        : { label: "Mark as finished", icon: "check", action: () => this.update(book, { finished: true }, `Marked ${quote(book.title)} as finished.`) },
    ];
    if (started && !book.finished) {
      items.push({ label: "Start over", icon: "undo", action: () => this.update(book, { reset: true }, `${quote(book.title)} will open at the first page.`) });
    }
    if (this.store.local) {
      items.push({ label: "Show in Finder", icon: "folder", action: () => api.reveal(book.id).catch((err) => toast(err.message, { error: true })) });
    }
    items.push("-", { label: "Remove from shelf…", icon: "trash", danger: true, action: () => this.remove(book) });
    showMenu(items, position);
  }

  async update(book, patch, message) {
    try {
      const { book: updated } = await api.updateBook(book.id, patch);
      if (patch.reset) {
        try { localStorage.removeItem(`folio:pos:${book.id}`); } catch { /* ignore */ }
      }
      this.store.upsert(updated);
      if (message) toast(message, { duration: 2400 });
    } catch (err) {
      toast(err.message, { error: true });
    }
  }

  async editDetails(book) {
    const values = await ask({
      title: "Edit details",
      fields: [
        { name: "title", label: "Title", value: book.title, required: true },
        { name: "author", label: "Author", value: book.author, placeholder: "Unknown" },
      ],
      ok: "Save",
    });
    if (!values) return;
    const title = values.title.trim();
    if (!title) {
      toast("A book needs a title.", { error: true });
      return;
    }
    await this.update(book, { title, author: values.author.trim(), needsMeta: false });
  }

  async remove(book) {
    const ok = await ask({
      title: `Remove ${quote(book.title)}?`,
      message: "Folio deletes its copy of the PDF along with your place and bookmarks. The original file you added isn't touched.",
      ok: "Remove",
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteBook(book.id);
      try { localStorage.removeItem(`folio:pos:${book.id}`); } catch { /* ignore */ }
      this.store.remove(book.id);
      toast(`Removed ${quote(book.title)}.`, { duration: 2600 });
    } catch (err) {
      toast(err.message, { error: true });
    }
  }

  // ------------------------------------------------------------------ adding books

  async addFiles(files) {
    const pdfs = files.filter(isPdfFile);
    const skipped = files.filter((f) => !isPdfFile(f));
    if (skipped.length === 1) toast(`${quote(skipped[0].name)} isn't a PDF, so it wasn't added.`, { error: true });
    else if (skipped.length > 1) toast(`${skipped.length} files weren't PDFs, so they weren't added.`, { error: true });
    if (!pdfs.length) return;
    const total = pdfs.length;
    const t = toast(total === 1 ? `Adding ${quote(pdfs[0].name)}` : `Adding ${total} books`, { duration: 0 }).progress(0);
    const added = [];
    const already = [];
    const failed = [];
    for (const [i, file] of pdfs.entries()) {
      if (total > 1) t.update(`Adding ${i + 1} of ${total}: ${quote(file.name)}`);
      try {
        const { book, duplicate } = await api.uploadBook(file, (p) => t.progress((i + p) / total));
        this.store.upsert(book);
        if (duplicate) already.push(book);
        else {
          added.push(book);
          this.queueInspect(book.id);
        }
      } catch (err) {
        failed.push({ file, err });
        if (err.status === 0) break; // the server is gone; don't keep trying
      }
    }
    const parts = [];
    if (added.length === 1) parts.push(`Added ${quote(added[0].title)}.`);
    else if (added.length > 1) parts.push(`Added ${added.length} books.`);
    if (already.length === 1) parts.push(`${quote(already[0].title)} is already on your shelf.`);
    else if (already.length > 1) parts.push(`${already.length} were already on your shelf.`);
    if (parts.length) t.done(parts.join(" "));
    else t.dismiss();
    for (const { file, err } of failed) {
      toast(`Couldn't add ${quote(file.name)}. ${err.message}`, { error: true, duration: 7000 });
    }
  }

  /** Read covers, page counts and metadata for books that don't have them yet. */
  scanForInspection() {
    for (const b of this.store.books.values()) {
      if (!b.missing && (b.needsMeta || !b.hasCover || !b.pages)) this.queueInspect(b.id);
    }
  }

  queueInspect(id) {
    if (this.inspected.has(id)) return;
    this.inspectQueue.add(id);
    this.runInspect();
  }

  async runInspect() {
    if (this.inspecting) return;
    this.inspecting = true;
    try {
      while (this.inspectQueue.size) {
        const id = this.inspectQueue.values().next().value;
        this.inspectQueue.delete(id);
        if (this.inspected.has(id)) continue;
        this.inspected.add(id);
        const book = this.store.books.get(id);
        if (!book || book.missing) continue;
        try {
          const info = await inspectBook(book);
          const patch = { pages: info.pages, aspect: info.aspect, pageSize: info.pageSize, needsMeta: false };
          if (info.bodyPt) patch.bodyPt = info.bodyPt;
          if (book.needsMeta) {
            if (info.title) patch.title = info.title;
            if (info.author && !book.author) patch.author = info.author;
          }
          let updated = (await api.updateBook(id, patch)).book;
          if (info.cover && !book.hasCover) updated = (await api.putCover(id, info.cover)).book;
          this.store.upsert(updated);
        } catch (err) {
          // Password-protected books get their cover and details the first time you unlock them.
          if (err?.name === "PasswordException") continue;
          console.warn(`Folio: couldn't read ${book.title}`, err);
          if (book.needsMeta) {
            api.updateBook(id, { needsMeta: false }).then((r) => this.store.upsert(r.book)).catch(() => {});
          }
        }
      }
    } finally {
      this.inspecting = false;
    }
  }
}
