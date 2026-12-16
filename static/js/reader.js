// The reading view: PDF.js viewer, ideal-fit layout, page memory, contents, bookmarks, find.

import { api } from "./api.js";
import {
  $, $$, h, icon, clamp, debounce, toast, ask, popover, setRadio, wireRadioGroup,
  formatDuration, quote, isPhone,
} from "./util.js";
import { openPdf, loadViewerModule, pdfjsLib, isPasswordError, estimateBodyPt, describePdf } from "./pdfkit.js";
import { decideLayout, guessBodyPt, ratioLabel, sizeLabel, MIN_TEXT_PX } from "./fit.js";
import { TextView } from "./textview.js";

const SAVE_DELAY = 700;
const HIDE_DELAY = 2600;
const IDLE_LIMIT = 4 * 60 * 1000;
const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];
const DEFAULT_SETTINGS = { layout: "auto", zoom: "fit", coverAlone: true };

const reduceMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export class Reader {
  constructor(store) {
    this.store = store;
    this.root = $("#reader");
    this.container = $("#viewerContainer");
    this.viewerEl = $("#viewer");
    this.loading = $("#rd-loading");
    this.loadingText = $("#rd-loading-text");
    this.titleEl = $("#rd-book-title");
    this.chapterEl = $("#rd-chapter");
    this.stChapter = $("#st-chapter");
    this.pageInput = $("#rd-page-input");
    this.pageTotal = $("#rd-page-total");
    this.pctEl = $("#st-pct");
    this.leftEl = $("#st-left");
    this.scrub = $("#rd-scrub");
    this.scrubTip = $("#scrub-tip");
    this.ticks = $("#scrub-ticks");
    this.markBtn = $("#rd-mark-btn");
    this.fullBtn = $("#rd-full-btn");
    this.side = $("#rd-side");
    this.tocBtn = $("#rd-toc-btn");
    this.tocPanel = $("#toc-panel");
    this.marksPanel = $("#marks-panel");
    this.findBar = $("#rd-find");
    this.findInput = $("#find-input");
    this.findStatus = $("#find-status");
    this.displayBtn = $("#rd-display-btn");
    this.displayPop = $("#rd-display");
    this.turnPrev = $("#turn-prev");
    this.turnNext = $("#turn-next");
    this.textHint = $("#rd-text-hint");

    this.active = false;
    this.book = null;
    this.pdf = null;
    this.task = null;
    this.viewer = null;
    this.settings = { ...DEFAULT_SETTINGS };
    this.decision = null;
    this.chapters = [];
    this.tocRows = [];
    this.labels = null;
    this.pendingSeconds = 0;
    this.pendingPages = 0;
    this.highWater = 1;
    this.lastPage = 1;
    this.restoring = false;
    this.sequentialTurn = false;
    this.activityAt = Date.now();
    this.wheelState = { last: 0, accum: 0, used: false };
    this.pinch = 1;
    this.saveSettings = debounce(() => this.persistSettings(), 500);
    this.saveTextSize = debounce((size) => api.updatePrefs({ textSize: size }).catch((err) => toast(err.message, { error: true })), 400);
    this.openToken = 0;
    this.textView = new TextView(this);
    this.lastLocalChange = 0;
    this.touch = null;
    this.lastTouchAt = 0;
    this.pinchAccum = 1;
    if (!(document.fullscreenEnabled || document.webkitFullscreenEnabled)) this.fullBtn.hidden = true;

    this.wire();
    this.wireTouch();
  }

  // ------------------------------------------------------------------ setup

  async ensureViewer() {
    if (this.viewer) return;
    const mod = await loadViewerModule();
    this.mod = mod;
    const { EventBus, PDFLinkService, PDFFindController, PDFViewer, LinkTarget } = mod;
    this.eventBus = new EventBus();
    this.linkService = new PDFLinkService({
      eventBus: this.eventBus,
      externalLinkTarget: LinkTarget.BLANK,
      externalLinkRel: "noopener noreferrer nofollow",
      ignoreDestinationZoom: true,
    });
    this.findController = new PDFFindController({ eventBus: this.eventBus, linkService: this.linkService });
    this.viewer = new PDFViewer({
      container: this.container,
      viewer: this.viewerEl,
      eventBus: this.eventBus,
      linkService: this.linkService,
      findController: this.findController,
      removePageBorders: true,
      textLayerMode: 1,
      annotationMode: pdfjsLib.AnnotationMode.ENABLE,
    });
    this.linkService.setViewer(this.viewer);

    const bus = this.eventBus;
    bus.on("pagesinit", () => this.onPagesInit());
    bus.on("pagechanging", (e) => this.onPageChanging(e));
    bus.on("scalechanging", () => {
      this.syncZoomReadout();
      requestAnimationFrame(() => this.updateTouchAction());
    });
    bus.on("updatefindmatchescount", (e) => this.onFindCount(e.matchesCount));
    bus.on("updatefindcontrolstate", (e) => this.onFindState(e));
  }

  wire() {
    this.turnPrev.addEventListener("click", () => this.prev());
    this.turnNext.addEventListener("click", () => this.next());
    this.tocBtn.addEventListener("click", () => this.toggleSide());
    $("#tab-toc").addEventListener("click", () => this.showTab("toc"));
    $("#tab-marks").addEventListener("click", () => this.showTab("marks"));
    this.markBtn.addEventListener("click", () => this.toggleBookmark());
    this.fullBtn.addEventListener("click", () => this.toggleFullscreen());

    $("#rd-find-btn").addEventListener("click", () => this.openFind());
    $("#find-close").addEventListener("click", () => this.closeFind());
    $("#find-next").addEventListener("click", () => this.find("again", false));
    $("#find-prev").addEventListener("click", () => this.find("again", true));
    this.findInput.addEventListener("input", () => this.find(""));
    this.findInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); this.find("again", e.shiftKey); }
      else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); this.closeFind(); }
    });

    this.display = popover(this.displayBtn, this.displayPop, {
      onOpen: () => { this.syncDisplay(); this.showChrome(); },
      onClose: () => this.showChrome(),
    });
    wireRadioGroup($('[data-setting="layout"]', this.displayPop), (v) => this.setSetting({ layout: v }));
    wireRadioGroup($('[data-setting="zoom"]', this.displayPop), (v) => this.setSetting({ zoom: v }));
    wireRadioGroup($('[data-pref="readerTheme"]', this.displayPop), (v) => this.setTheme(v));
    $("#cover-alone").addEventListener("change", (e) => this.setSetting({ coverAlone: e.target.checked }));
    $("#zoom-in").addEventListener("click", () => this.zoomStep(1));
    $("#zoom-out").addEventListener("click", () => this.zoomStep(-1));
    $("#text-smaller").addEventListener("click", () => this.textSizeStep(-1));
    $("#text-larger").addEventListener("click", () => this.textSizeStep(1));
    this.textHint.addEventListener("click", () => this.setSetting({ layout: "text" }));

    this.scrub.addEventListener("input", () => this.previewScrub());
    this.scrub.addEventListener("change", () => {
      this.scrubbing = false;
      this.scrubTip.hidden = true;
      this.goTo(Number(this.scrub.value));
    });
    this.scrub.addEventListener("blur", () => { this.scrubbing = false; this.scrubTip.hidden = true; });

    this.pageInput.addEventListener("focus", () => this.pageInput.select());
    this.pageInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); this.jumpToTyped(); this.container.focus({ preventScroll: true }); }
      else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); this.updateStatus(); this.container.focus({ preventScroll: true }); }
    });
    this.pageInput.addEventListener("blur", () => this.updateStatus());

    document.addEventListener("keydown", (e) => this.onKey(e));
    this.container.addEventListener("wheel", (e) => this.onWheel(e), { passive: false });
    this.container.addEventListener("click", (e) => this.onStageClick(e));
    this.container.addEventListener("scroll", () => {
      if (this.root.dataset.mode === "scroll" && this.ready) this.checkFinished();
    }, { passive: true });
    this.root.addEventListener("pointermove", (e) => this.onPointerMove(e));
    // Safari reports trackpad pinches as gesture events rather than ctrl+wheel.
    this.container.addEventListener("gesturestart", (e) => { e.preventDefault(); this.gestureBase = this.viewer?.currentScale; });
    this.container.addEventListener("gesturechange", (e) => {
      e.preventDefault();
      if (this.gestureBase && this.pdf) this.setZoom(this.gestureBase * e.scale, { quick: true });
    });
    this.container.addEventListener("gestureend", (e) => { e.preventDefault(); this.gestureBase = null; });

    const relayout = debounce(() => this.applyLayout(), 90);
    new ResizeObserver(relayout).observe(this.container);
    document.addEventListener("fullscreenchange", () => this.syncFullscreen());
    document.addEventListener("webkitfullscreenchange", () => this.syncFullscreen());

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") this.flush({ keepalive: true });
      else this.checkElsewhere();
    });
    window.addEventListener("pagehide", () => this.flush({ keepalive: true }));
    for (const type of ["keydown", "pointerdown", "wheel", "pointermove"]) {
      this.root.addEventListener(type, () => { this.activityAt = Date.now(); }, { passive: true });
    }
    setInterval(() => this.tick(), 5000);
  }

  // ------------------------------------------------------------------ open / close

  async open(id) {
    await this.ensureViewer();
    if (this.book?.id === id && this.pdf) {
      this.active = true;
      this.showChrome();
      return;
    }
    await this.close();
    const token = ++this.openToken;
    // Always start from the server's copy: you may have read further in another browser or device.
    let book = this.store.books.get(id);
    try {
      book = (await api.book(id)).book;
      this.store.upsert(book);
    } catch (err) {
      if (token !== this.openToken) return;
      if (!book || err.status === 404) {
        this.active = true;
        this.fail(err.status === 404 ? "This book isn't on your shelf any more." : err.message);
        return;
      }
    }
    if (token !== this.openToken) return;
    this.active = true;
    this.ready = false;
    this.book = book;
    this.root.dataset.mode = "single";
    this.settings = { ...DEFAULT_SETTINGS, ...book[this.settingsKey()] };
    this.highWater = book.maxPage || 1;
    this.pendingSeconds = 0;
    this.pendingPages = 0;
    this.chapters = [];
    this.labels = null;
    this.bodyPt = book.bodyPt || null;
    this.decision = null;
    this.textView.reset();
    this.lastLocalChange = 0;
    this.passwordCancelled = false;
    this.saveFailed = false;

    document.title = `${book.title} – Folio`;
    this.titleEl.textContent = book.title;
    this.chapterEl.textContent = book.author || "";
    this.stChapter.textContent = "";
    this.leftEl.textContent = "";
    this.tocPanel.replaceChildren(h("p", { class: "side-empty" }, "Reading the table of contents…"));
    this.renderBookmarks();
    this.root.dataset.theme = this.readerTheme();
    this.setLoading(`Opening ${quote(book.title)}`);
    this.showChrome();

    const task = openPdf(book.fileUrl, { onPassword: (update, reason) => this.askPassword(task, update, reason) });
    this.task = task;
    let pdf;
    try {
      pdf = await task.promise;
    } catch (err) {
      if (this.task !== task) return;
      this.task = null;
      if (this.passwordCancelled || isPasswordError(err)) this.fail("This book is locked with a password.");
      else if (err?.name === "InvalidPDFException") this.fail("This file couldn't be read as a PDF. It may be damaged.");
      else if (err?.status === 404 || /missing/i.test(err?.message || "")) this.fail("The PDF for this book is missing from your library folder.");
      else this.fail(`Couldn't open this book. ${err?.message || ""}`.trim());
      return;
    }
    if (this.task !== task) {
      pdf.destroy();
      return;
    }
    this.pdf = pdf;
    this.pageCount = pdf.numPages;
    this.startPage = this.resumePage(book, pdf.numPages);
    this.savedPage = book.page;
    this.savedChapter = book.chapter || "";
    this.lastPage = this.startPage;
    this.scrub.max = String(pdf.numPages);
    this.pageTotal.textContent = `of ${pdf.numPages.toLocaleString()}`;

    this.viewer.setDocument(pdf);
    this.linkService.setDocument(pdf, null);
    this.loadOutline(pdf);
    pdf.getPageLabels().then((labels) => {
      if (this.pdf !== pdf || !labels) return;
      if (labels.some((label, i) => label !== String(i + 1))) {
        this.labels = labels;
        this.viewer.setPageLabels(labels);
      }
    }).catch(() => {});
    if (!this.bodyPt) {
      estimateBodyPt(pdf).then((pt) => {
        if (this.pdf !== pdf || !pt) return;
        this.bodyPt = pt;
        this.applyLayout();
        api.updateBook(book.id, { bodyPt: pt }).then((r) => this.store.upsert(r.book)).catch(() => {});
      });
    }
    if (book.needsMeta || !book.hasCover || !book.pages) this.completeBookInfo(pdf, book);
    const patch = { opened: true };
    if (book.pages !== pdf.numPages) patch.pages = pdf.numPages;
    api.updateBook(book.id, patch)
      .then((r) => { this.mergeServerBook(r.book); if (r.stats) this.store.stats = r.stats; })
      .catch((err) => toast(err.message, { error: true }));
  }

  /** Fill in a cover and details the shelf couldn't read earlier (e.g. a book that needed a password). */
  async completeBookInfo(pdf, book) {
    try {
      const info = await describePdf(pdf, book, { withBodyPt: false });
      const patch = { pages: info.pages, aspect: info.aspect, pageSize: info.pageSize, needsMeta: false };
      if (book.needsMeta) {
        if (info.title) patch.title = info.title;
        if (info.author && !book.author) patch.author = info.author;
      }
      let updated = (await api.updateBook(book.id, patch)).book;
      if (info.cover && !book.hasCover) updated = (await api.putCover(book.id, info.cover)).book;
      if (this.book?.id === book.id) this.mergeServerBook(updated);
      else this.store.upsert(updated);
    } catch (err) {
      if (this.pdf === pdf) console.warn("Folio: couldn't complete book details", err);
    }
  }

  /** Newest of the server's saved page and this browser's local copy. */
  resumePage(book, total) {
    let page = book.page || 1;
    try {
      const local = JSON.parse(localStorage.getItem(`folio:pos:${book.id}`) || "null");
      if (local?.page && local.t > (book.pageUpdatedAt || 0) + 1000) page = local.page;
    } catch { /* storage unavailable */ }
    return clamp(page, 1, total);
  }

  async close() {
    this.openToken += 1;
    if (!this.book && !this.task) {
      this.active = false;
      return;
    }
    this.flush({ keepalive: true });
    this.closeFind();
    this.display.close();
    this.active = false;
    this.ready = false;
    const task = this.task;
    this.task = null;
    this.pdf = null;
    this.book = null;
    this.chapters = [];
    this.tocRows = [];
    this.textView.reset();
    if (this.viewer) {
      this.viewer.setDocument(null);
      this.linkService.setDocument(null);
      this.viewer.scrollMode = this.mod.ScrollMode.PAGE;
      this.viewer.spreadMode = this.mod.SpreadMode.NONE;
    }
    if (document.fullscreenElement || document.webkitFullscreenElement) {
      (document.exitFullscreen || document.webkitExitFullscreen)?.call(document)?.catch?.(() => {});
    }
    if (task) await task.destroy().catch(() => {});
  }

  setLoading(text) {
    this.loading.classList.remove("failed");
    this.loading.querySelector(".btn")?.remove();
    if (text == null) {
      this.loading.classList.add("done");
      return;
    }
    this.loadingText.textContent = text;
    this.loading.classList.remove("done");
  }

  fail(message) {
    this.setLoading(message);
    this.loading.classList.add("failed");
    this.loading.append(h("a", { class: "btn quiet", href: "#/" }, "Back to shelf"));
  }

  async askPassword(task, update, reason) {
    const wrong = reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD;
    const values = await ask({
      title: wrong ? "That password didn't work" : "This book is locked",
      message: wrong ? "Check the password and try again." : `${quote(this.book?.title || "This PDF")} is password-protected. Enter its password to open it.`,
      fields: [{ name: "password", label: "Password", type: "password" }],
      ok: "Open",
    });
    if (this.task !== task) return;
    if (values === null) {
      this.passwordCancelled = true;
      task.destroy();
      return;
    }
    update(values.password);
  }

  // ------------------------------------------------------------------ viewer events

  onPagesInit() {
    if (!this.pdf || !this.active) return;
    this.restoring = true;
    this.viewer.currentPageNumber = clamp(this.startPage, 1, this.pageCount);
    this.applyLayout();
    this.restoring = false;
    this.lastPage = this.viewer.currentPageNumber;
    this.ready = true;
    this.updateStatus();
    this.setLoading(null);
    this.container.focus({ preventScroll: true });
  }

  onPageChanging({ pageNumber }) {
    if (!this.book) return;
    const prev = this.lastPage;
    const delta = pageNumber - prev;
    this.lastPage = pageNumber;
    this.sequentialTurn = delta > 0 && delta <= 2;
    if (!this.restoring) {
      if (this.sequentialTurn && pageNumber > this.highWater) {
        this.pendingPages += Math.min(2, pageNumber - this.highWater);
      }
      if (delta !== 0 && !["scroll", "text"].includes(this.root.dataset.mode)) {
        queueMicrotask(() => this.animateTurn(Math.sign(delta)));
      }
      this.scheduleSave();
      this.lastLocalChange = Date.now();
      if (this.root.dataset.mode === "text" && !this.textDriving) this.textView.goTo(pageNumber);
    }
    this.highWater = Math.max(this.highWater, pageNumber);
    try {
      localStorage.setItem(`folio:pos:${this.book.id}`, JSON.stringify({ page: pageNumber, t: Date.now() }));
    } catch { /* storage unavailable */ }
    // PDF.js swaps in the new page or spread right after this event, so read the DOM afterwards.
    queueMicrotask(() => { this.updateStatus(); this.updateNavButtons(); this.checkFinished(); });
  }

  animateTurn(direction) {
    if (reduceMotion()) return;
    const el = this.viewerEl.firstElementChild;
    el?.animate?.(
      [{ opacity: 0.25, transform: `translateX(${direction * 16}px)` }, { opacity: 1, transform: "none" }],
      { duration: 180, easing: "cubic-bezier(.2,.7,.2,1)" },
    );
  }

  // ------------------------------------------------------------------ layout

  measure() {
    const width = this.container.clientWidth;
    const height = this.container.clientHeight;
    const index = Math.max(0, (this.viewer.currentPageNumber || 1) - 1);
    const view = this.viewer.getPageView(index) || this.viewer.getPageView(0);
    if (!view) return null;
    return { width, height, unit: { w: view.width / view.scale, h: view.height / view.scale } };
  }

  applyLayout() {
    const v = this.viewer;
    if (!this.pdf || !this.active || !v?.pagesCount) return;
    if (this.settings.layout === "text") {
      this.enterText();
      return;
    }
    const leavingText = this.root.dataset.mode === "text";
    if (leavingText) this.textView.hide();
    const m = this.measure();
    if (!m || m.width < 50 || m.height < 50) return;
    const bodyPt = this.bodyPt || guessBodyPt(m.unit.h * 0.75);
    const coarse = window.matchMedia("(pointer: coarse)").matches; // touch screens use overlay scrollbars
    const d = decideLayout({ ...m, bodyPt, layout: this.settings.layout, zoom: this.settings.zoom, scrollbar: coarse ? 0 : 14 });
    this.decision = { ...d, ...m, bodyPt, estimated: !this.bodyPt };

    const { ScrollMode, SpreadMode } = this.mod;
    const page = v.currentPageNumber;
    this.root.dataset.mode = d.mode;
    this.root.style.setProperty("--mv", `${d.margins.v}px`);
    this.root.style.setProperty("--mh", `${d.margins.h}px`);
    const scrollMode = d.mode === "scroll" ? ScrollMode.VERTICAL : ScrollMode.PAGE;
    const spreadMode = d.mode === "spread" ? (this.settings.coverAlone ? SpreadMode.EVEN : SpreadMode.ODD) : SpreadMode.NONE;
    if (v.scrollMode !== scrollMode) v.scrollMode = scrollMode;
    if (v.spreadMode !== spreadMode) v.spreadMode = spreadMode;
    if (Math.abs(v.currentScale - d.scale) > 0.002) v.currentScale = d.scale;
    if (page && v.currentPageNumber !== page) v.currentPageNumber = page;
    if (leavingText) v.update();
    this.updateNavButtons();
    if (this.ready) this.updateStatus();
    this.updateTextHint();
    requestAnimationFrame(() => this.updateTouchAction());
    if (this.display.open) this.syncDisplay();
    else this.syncZoomReadout();
  }

  // ------------------------------------------------------------------ text view

  textSize() {
    return this.store.prefs.textSize || (window.innerWidth < 600 ? 19 : 20);
  }

  textSizeStep(direction) {
    const size = clamp(this.textSize() + direction, 14, 32);
    this.store.prefs.textSize = size;
    this.textView.setSize(size);
    $("#text-size-value").textContent = `${size} px`;
    if (this.decision?.mode === "text") this.decision.textPx = size;
    if (this.display.open) this.drawFitDiagram();
    this.saveTextSize(size);
  }

  enterText() {
    const page = this.viewer.currentPageNumber || 1;
    const wasText = this.root.dataset.mode === "text" && this.textView.active;
    this.root.dataset.mode = "text";
    this.decision = { mode: "text", textPx: this.textSize(), width: this.container.clientWidth, height: this.container.clientHeight };
    this.textView.setSize(this.textSize());
    if (!wasText) this.textView.show(page);
    this.textHint.hidden = true;
    this.updateNavButtons();
    if (this.ready) this.updateStatus();
    if (this.display.open) this.syncDisplay();
  }

  /** The text view reports the page now at the top of the screen. */
  onTextPage(page) {
    if (!this.pdf || page === this.viewer.currentPageNumber) return;
    this.textDriving = true;
    try {
      this.viewer.currentPageNumber = page;
    } finally {
      this.textDriving = false;
    }
  }

  /** "Show this page" from the text view: back to the page layout you had before. */
  showPage(page) {
    this.setSetting({ layout: this.previousLayout && this.previousLayout !== "text" ? this.previousLayout : "auto" });
    this.goTo(page);
  }

  updateTextHint() {
    const d = this.decision;
    this.textHint.hidden = !(d && d.mode !== "text" && this.bodyPt && d.textPx < 11.5);
  }

  setSetting(patch) {
    if (patch.layout === "text" && this.settings.layout !== "text") this.previousLayout = this.settings.layout;
    Object.assign(this.settings, patch);
    if (patch.layout === "auto" && typeof this.settings.zoom === "number") this.settings.zoom = "fit";
    this.applyLayout();
    this.syncDisplay();
    this.saveSettings();
  }

  setZoom(scale, { quick = false } = {}) {
    if (!this.pdf) return;
    this.settings.zoom = Math.round(clamp(scale, 0.25, 6) * 1000) / 1000;
    if (quick) {
      this.viewer.currentScale = this.settings.zoom;
    } else {
      this.applyLayout();
    }
    this.syncDisplay();
    this.saveSettings();
  }

  zoomStep(direction) {
    if (!this.pdf) return;
    if (this.root.dataset.mode === "text") {
      this.textSizeStep(direction);
      return;
    }
    const current = this.viewer.currentScale;
    const next = direction > 0
      ? ZOOM_STEPS.find((s) => s > current + 0.01)
      : [...ZOOM_STEPS].reverse().find((s) => s < current - 0.01);
    if (next) this.setZoom(next);
  }

  settingsKey() {
    return isPhone() ? "phoneSettings" : "settings";
  }

  readerTheme() {
    const prefs = this.store.prefs;
    return (isPhone() && prefs.phoneReaderTheme) || prefs.readerTheme || "paper";
  }

  persistSettings() {
    if (!this.book) return;
    const id = this.book.id;
    api.updateBook(id, { [this.settingsKey()]: { ...this.settings } })
      .then((r) => { if (this.book?.id === id) this.mergeServerBook(r.book); else this.store.upsert(r.book); })
      .catch((err) => toast(err.message, { error: true }));
  }

  setTheme(theme) {
    const key = isPhone() ? "phoneReaderTheme" : "readerTheme";
    this.root.dataset.theme = theme;
    this.store.prefs[key] = theme;
    this.syncDisplay();
    api.updatePrefs({ [key]: theme }).catch((err) => toast(err.message, { error: true }));
  }

  syncZoomReadout() {
    if (this.viewer?.pdfDocument) $("#zoom-value").textContent = `${Math.round(this.viewer.currentScale * 100)}%`;
  }

  syncDisplay() {
    setRadio($('[data-setting="layout"]', this.displayPop), this.settings.layout);
    setRadio($('[data-setting="zoom"]', this.displayPop), typeof this.settings.zoom === "number" ? "" : this.settings.zoom);
    setRadio($('[data-pref="readerTheme"]', this.displayPop), this.root.dataset.theme);
    const text = this.root.dataset.mode === "text";
    $("#size-section").hidden = text;
    $("#text-size-section").hidden = !text;
    $("#text-size-value").textContent = `${this.textSize()} px`;
    const coverAlone = $("#cover-alone");
    coverAlone.checked = this.settings.coverAlone;
    $("#cover-alone-row").hidden = this.decision?.mode !== "spread";
    this.syncZoomReadout();
    this.drawFitDiagram();
  }

  drawFitDiagram() {
    const d = this.decision;
    const svg = $("#fit-diagram");
    const caption = $("#fit-caption");
    if (!d) { svg.replaceChildren(); caption.replaceChildren(); return; }
    const NS = "http://www.w3.org/2000/svg";
    const el = (tag, attrs) => {
      const node = document.createElementNS(NS, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
      return node;
    };
    const clip = el("clipPath", { id: "fit-clip" });
    const g = el("g", { "clip-path": "url(#fit-clip)" });
    if (d.mode === "text") {
      this.drawTextDiagram(svg, caption, el, clip, g);
      return;
    }
    const ratio = d.width / d.height;
    let ww = 228;
    let wh = ww / ratio;
    if (wh > 140) { wh = 140; ww = wh * ratio; }
    const x0 = (240 - ww) / 2;
    const y0 = (150 - wh) / 2;
    const k = ww / d.width;
    const pw = d.unit.w * d.scale * k;
    const ph = d.unit.h * d.scale * k;
    const nodes = [el("rect", { class: "fit-win", x: x0, y: y0, width: ww, height: wh, rx: 4 })];
    clip.append(el("rect", { x: x0, y: y0, width: ww, height: wh, rx: 4 }));
    const page = (x, y) => {
      g.append(el("rect", { class: "fit-page", x, y, width: pw, height: ph }));
      const lines = Math.max(3, Math.min(9, Math.round(ph / 9)));
      for (let i = 0; i < lines; i++) {
        const ly = y + ph * 0.16 + (i * ph * 0.7) / lines;
        if (ly > y + ph * 0.9) break;
        g.append(el("line", { class: "fit-line", x1: x + pw * 0.16, x2: x + pw * (i === lines - 1 ? 0.55 : 0.84), y1: ly, y2: ly }));
      }
    };
    if (d.mode === "spread") {
      const x = x0 + (ww - 2 * pw) / 2;
      const y = y0 + (wh - ph) / 2;
      page(x, y);
      page(x + pw, y);
    } else if (d.mode === "single") {
      page(x0 + (ww - pw) / 2, y0 + (wh - ph) / 2);
    } else {
      const x = x0 + (ww - pw) / 2;
      const y = y0 + 62 * k;
      page(x, y);
      page(x, y + ph + 22 * k);
    }
    svg.replaceChildren(el("defs", {}), ...nodes, g);
    svg.firstChild.append(clip);

    const px = Math.round(d.textPx);
    const auto = this.settings.layout === "auto";
    let headline;
    let detail;
    if (d.mode === "spread") {
      headline = "Two pages, like an open book";
      detail = `Body text is about ${px} px, comfortable at this window size.`;
    } else if (d.mode === "single") {
      headline = "One page at a time";
      if (auto && d.landscape) detail = `Wide pages read best one at a time. Body text is about ${px} px.`;
      else if (auto) detail = `Two pages would shrink the text to about ${Math.round(d.spreadText)} px, so Folio shows one at about ${px} px.`;
      else detail = `Body text is about ${px} px.`;
    } else {
      headline = auto ? "Scrolling at a readable size" : "Continuous scroll";
      detail = auto
        ? `A whole page would leave the text at about ${Math.round(d.singleText)} px, so Folio enlarges it to about ${px} px and scrolls.`
        : `Body text is about ${px} px.`;
    }
    const [wPt, hPt] = [d.unit.w * 0.75, d.unit.h * 0.75];
    const size = `Book page ${sizeLabel(wPt, hPt)}, ratio ${ratioLabel(wPt, hPt)}.`;
    const textNote = d.estimated ? " Text size is estimated for scanned pages." : "";
    caption.replaceChildren(h("strong", null, headline), detail, " ", size, textNote);
    if (px < MIN_TEXT_PX && !auto) caption.append(" Try Ideal for larger text.");
  }

  drawTextDiagram(svg, caption, el, clip, g) {
    const d = this.decision;
    const ratio = Math.max(0.4, d.width / Math.max(1, d.height));
    let ww = 228;
    let wh = ww / ratio;
    if (wh > 140) { wh = 140; ww = wh * ratio; }
    const x0 = (240 - ww) / 2;
    const y0 = (150 - wh) / 2;
    clip.append(el("rect", { x: x0, y: y0, width: ww, height: wh, rx: 4 }));
    g.append(el("rect", { class: "fit-page", x: x0, y: y0, width: ww, height: wh }));
    const col = Math.min(ww * 0.8, 120);
    const cx = x0 + (ww - col) / 2;
    for (let y = y0 + 12, i = 0; y < y0 + wh - 6; y += 9, i++) {
      const short = i % 6 === 5;
      g.append(el("line", { class: "fit-line", x1: cx + (i % 6 === 0 ? 8 : 0), x2: cx + col * (short ? 0.55 : 1), y1: y, y2: y }));
    }
    svg.replaceChildren(el("defs", {}), el("rect", { class: "fit-win", x: x0, y: y0, width: ww, height: wh, rx: 4 }), g);
    svg.firstChild.append(clip);
    caption.replaceChildren(
      h("strong", null, "Text, reflowed like an ebook"),
      `The book's words in one column at ${this.textSize()} px. Pictures and the original page design aren't shown here; switch back to see them.`,
    );
  }

  // ------------------------------------------------------------------ navigation

  next() {
    if (!this.pdf) return;
    if (this.root.dataset.mode === "text") {
      this.textView.page(1);
      return;
    }
    if (!this.viewer.nextPage()) this.bump(1);
  }

  prev() {
    if (!this.pdf) return;
    if (this.root.dataset.mode === "text") {
      this.textView.page(-1);
      return;
    }
    if (!this.viewer.previousPage()) this.bump(-1);
  }

  goTo(page) {
    if (!this.pdf || !Number.isFinite(page)) return;
    this.viewer.currentPageNumber = clamp(Math.round(page), 1, this.pageCount);
  }

  bump(direction) {
    if (reduceMotion()) return;
    this.viewerEl.firstElementChild?.animate?.(
      [{ transform: "none" }, { transform: `translateX(${-direction * 10}px)` }, { transform: "none" }],
      { duration: 240, easing: "ease-out" },
    );
  }

  jumpToTyped() {
    const raw = this.pageInput.value.trim();
    let page = parseInt(raw, 10);
    if (this.labels && String(page) !== raw) {
      const i = this.labels.indexOf(raw);
      if (i >= 0) page = i + 1;
    }
    if (Number.isFinite(page)) this.goTo(page);
    this.updateStatus();
  }

  scroller() {
    return this.root.dataset.mode === "text" ? this.textView.el : this.container;
  }

  canScroll(direction) {
    const c = this.scroller();
    if (c.scrollHeight <= c.clientHeight + 2) return false;
    return direction > 0 ? c.scrollTop + c.clientHeight < c.scrollHeight - 2 : c.scrollTop > 2;
  }

  scrollBy(amount) {
    this.scroller().scrollBy({ top: amount, behavior: reduceMotion() ? "auto" : "smooth" });
  }

  onKey(e) {
    if (!this.active || !this.pdf) return;
    if (document.getElementById("dialog").open) return;
    const typing = e.target.closest?.("input, textarea, select, [contenteditable=true]");
    if ((e.metaKey || e.ctrlKey) && !e.altKey) {
      const key = e.key.toLowerCase();
      if (key === "f") { e.preventDefault(); this.openFind(); }
      else if (key === "g") { e.preventDefault(); this.openFind(); this.find("again", e.shiftKey); }
      else if (key === "=" || key === "+") { e.preventDefault(); this.zoomStep(1); }
      else if (key === "-") { e.preventDefault(); this.zoomStep(-1); }
      else if (key === "0") { e.preventDefault(); this.setSetting({ zoom: "fit" }); }
      return;
    }
    if (typing || e.altKey) return;
    const paged = !["scroll", "text"].includes(this.root.dataset.mode);
    const c = this.scroller();
    switch (e.key) {
      case "ArrowRight": this.next(); break;
      case "ArrowLeft": this.prev(); break;
      case "ArrowDown":
        if (this.canScroll(1)) this.scrollBy(70);
        else if (paged) this.next();
        break;
      case "ArrowUp":
        if (this.canScroll(-1)) this.scrollBy(-70);
        else if (paged) this.prev();
        break;
      case " ":
      case "PageDown":
      case "PageUp": {
        const back = e.key === "PageUp" || (e.key === " " && e.shiftKey);
        if (this.canScroll(back ? -1 : 1)) this.scrollBy((back ? -1 : 1) * c.clientHeight * 0.88);
        else if (paged) (back ? this.prev() : this.next());
        break;
      }
      case "Home": this.goTo(1); break;
      case "End": this.goTo(this.pageCount); break;
      case "t": case "T": this.toggleSide(); break;
      case "b": case "B": this.toggleBookmark(); break;
      case "f": case "F": this.toggleFullscreen(); break;
      case "d": case "D": this.display.toggle(); break;
      case "/": this.openFind(); break;
      case "+": case "=": this.zoomStep(1); break;
      case "-": case "_": this.zoomStep(-1); break;
      case "0": this.setSetting({ zoom: "fit" }); break;
      case "Escape": this.onEscape(); break;
      default: return;
    }
    e.preventDefault();
  }

  onEscape() {
    if (!this.findBar.hidden) { this.closeFind(); return; }
    if (!this.side.hidden) { this.toggleSide(false); return; }
    if (document.fullscreenElement || document.webkitFullscreenElement) return;
    location.hash = "#/";
  }

  onWheel(e) {
    if (!this.pdf) return;
    if (this.root.dataset.mode === "text") {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        this.pinch *= Math.exp(-e.deltaY * 0.01);
        if (Math.abs(this.pinch - 1) > 0.08) {
          this.textSizeStep(this.pinch > 1 ? 1 : -1);
          this.pinch = 1;
        }
      }
      return;
    }
    if (this.gestureBase) { e.preventDefault(); return; } // Safari pinch in progress
    if (e.ctrlKey || e.metaKey) {
      // Trackpad pinch (Chrome/Firefox send it as ctrl+wheel) or ⌘-scroll: zoom the book, not the page.
      e.preventDefault();
      this.pinch *= Math.exp(-e.deltaY * 0.01);
      if (Math.abs(this.pinch - 1) > 0.02) {
        const factor = this.pinch;
        this.pinch = 1;
        this.viewer.updateScale({ drawingDelay: 250, scaleFactor: factor, origin: [e.clientX, e.clientY] });
        this.settings.zoom = Math.round(this.viewer.currentScale * 1000) / 1000;
        this.saveSettings();
        this.syncDisplay();
      }
      return;
    }
    if (this.root.dataset.mode === "scroll") return;
    const c = this.container;
    const horizontal = Math.abs(e.deltaX) > Math.abs(e.deltaY);
    const delta = horizontal ? e.deltaX : e.deltaY;
    const scrollable = horizontal ? c.scrollWidth > c.clientWidth + 1 : c.scrollHeight > c.clientHeight + 1;
    if (scrollable) {
      const atStart = horizontal ? c.scrollLeft <= 0 : c.scrollTop <= 0;
      const atEnd = horizontal
        ? c.scrollLeft + c.clientWidth >= c.scrollWidth - 1
        : c.scrollTop + c.clientHeight >= c.scrollHeight - 1;
      if ((delta > 0 && !atEnd) || (delta < 0 && !atStart)) {
        this.wheelState.accum = 0;
        this.wheelState.last = performance.now();
        return; // let the zoomed page scroll natively
      }
    }
    e.preventDefault();
    const now = performance.now();
    const w = this.wheelState;
    if (now - w.last > 220) { w.used = false; w.accum = 0; } // a new gesture
    w.last = now;
    if (w.used) return; // one page per swipe; ignore the trackpad's momentum tail
    const px = e.deltaMode === 1 ? delta * 18 : e.deltaMode === 2 ? delta * 400 : delta;
    w.accum += px;
    if (Math.abs(w.accum) >= 40) {
      w.used = true;
      const forward = w.accum > 0;
      w.accum = 0;
      forward ? this.next() : this.prev();
    }
  }

  onStageClick(e) {
    if (!this.pdf || this.root.dataset.mode === "scroll") return;
    if (Date.now() - this.lastTouchAt < 800) return; // handled as a tap
    if (e.target.closest(".page")) return;
    if (window.getSelection()?.toString()) return;
    const rect = this.container.getBoundingClientRect();
    if (e.clientX - rect.left < rect.width / 2) this.prev();
    else this.next();
  }

  updateNavButtons() {
    if (!this.pdf) return;
    this.turnPrev.disabled = this.viewer.currentPageNumber <= 1;
    this.turnNext.disabled = this.lastVisiblePage() >= this.pageCount;
  }

  lastVisiblePage() {
    const v = this.viewer;
    if (!this.ready) return v.currentPageNumber || 1;
    if (this.root.dataset.mode === "text") return this.textView.atEnd() ? this.pageCount : v.currentPageNumber;
    if (this.root.dataset.mode === "scroll") {
      const c = this.container;
      return c.scrollTop + c.clientHeight >= c.scrollHeight - 8 ? this.pageCount : v.currentPageNumber;
    }
    let max = v.currentPageNumber;
    for (const el of this.viewerEl.querySelectorAll(".page[data-page-number]")) {
      max = Math.max(max, Number(el.dataset.pageNumber));
    }
    return max;
  }

  firstVisiblePage() {
    let min = this.viewer.currentPageNumber || 1;
    for (const el of this.viewerEl.querySelectorAll(".page[data-page-number]")) {
      min = Math.min(min, Number(el.dataset.pageNumber));
    }
    return min;
  }

  checkFinished() {
    if (!this.ready || !this.book || this.book.finished || this.restoring || this.pageCount < 2) return;
    if (this.lastVisiblePage() < this.pageCount) return;
    if (this.root.dataset.mode === "scroll" || this.root.dataset.mode === "text") {
      if (this.viewer.currentPageNumber < this.pageCount - 1) return;
    } else if (!this.sequentialTurn) {
      return; // jumping straight to the end isn't finishing
    }
    const id = this.book.id;
    this.book = { ...this.book, finished: true };
    api.updateBook(id, { finished: true, page: this.viewer.currentPageNumber })
      .then((r) => { if (this.book?.id === id) this.mergeServerBook(r.book); else this.store.upsert(r.book); })
      .catch(() => {});
    toast(`You finished ${quote(this.book.title)}.`, { duration: 4200 });
    this.updateStatus();
  }

  // ------------------------------------------------------------------ status bar

  updateStatus() {
    if (!this.pdf || !this.book) return;
    const n = this.pageCount;
    const current = this.viewer.currentPageNumber || 1;
    const lastShown = this.lastVisiblePage();
    const firstShown = this.root.dataset.mode === "spread" ? this.firstVisiblePage() : current;
    const p = firstShown;
    const range = this.root.dataset.mode === "spread" && lastShown > firstShown;
    $("#st-page-word").textContent = range ? "Pages" : "Page";
    this.pageInput.parentElement.classList.toggle("range", range);
    $("#rd-page-range").textContent = range ? `\u2013${lastShown.toLocaleString()}` : "";
    if (document.activeElement !== this.pageInput) this.pageInput.value = String(p);
    this.pageInput.style.width = `${Math.max(3, String(n).length + 1.2)}ch`;
    this.scrub.value = String(p);
    const frac = n > 1 ? (p - 1) / (n - 1) : 1;
    this.scrub.style.setProperty("--pct", `${(frac * 100).toFixed(2)}%`);
    const atEnd = lastShown >= n;
    this.pctEl.textContent = atEnd ? "100%" : `${Math.min(99, Math.round(frac * 100))}%`;
    const label = this.labels?.[p - 1];
    this.pageInput.title = label && label !== String(p) ? `Printed page ${label}` : "";

    const chapter = this.chapterFor(p);
    const chapterTitle = chapter?.title || "";
    this.chapterEl.textContent = chapterTitle || this.book.author || "";
    this.stChapter.textContent = chapterTitle;
    this.stChapter.title = chapterTitle;
    for (const row of this.tocRows) row.link.classList.toggle("current", row === chapter?.row);

    const spp = this.secondsPerPage();
    let left = "";
    let tip = "";
    if (spp && !atEnd) {
      const bookLeft = formatDuration((n - p) * spp);
      const next = chapter ? this.nextChapterStart(p) : null;
      const chapterLeft = next ? formatDuration((next - p) * spp) : "";
      left = chapterLeft && (next - p) * spp >= 45 ? `${chapterLeft} left in chapter` : `${bookLeft} left in book`;
      tip = `About ${bookLeft} left in the book${chapterLeft ? `, ${chapterLeft} in this chapter` : ""}, based on your reading pace.`;
    }
    this.leftEl.textContent = left;
    this.leftEl.title = tip;

    const marked = (this.book.bookmarks || []).some((m) => m.page >= firstShown && m.page <= Math.max(firstShown, lastShown));
    this.markBtn.setAttribute("aria-pressed", marked ? "true" : "false");
    this.markBtn.setAttribute("aria-label", marked ? "Remove bookmark" : "Bookmark this page");
  }

  previewScrub() {
    this.scrubbing = true;
    const p = Number(this.scrub.value);
    const n = this.pageCount || 1;
    const frac = n > 1 ? (p - 1) / (n - 1) : 0;
    this.scrub.style.setProperty("--pct", `${(frac * 100).toFixed(2)}%`);
    const label = this.labels?.[p - 1];
    const chapter = this.chapterFor(p);
    this.scrubTip.replaceChildren(
      `Page ${p.toLocaleString()} of ${n.toLocaleString()}${label && label !== String(p) ? ` (printed ${label})` : ""}`,
      chapter ? h("small", null, chapter.title) : "",
    );
    const width = this.scrub.clientWidth - 14;
    this.scrubTip.style.left = `${7 + frac * width}px`;
    this.scrubTip.hidden = false;
  }

  secondsPerPage() {
    const b = this.book;
    if (!b) return null;
    const seconds = b.readSeconds + this.pendingSeconds;
    const pages = b.pagesRead + this.pendingPages;
    if (pages >= 5 && seconds > 30) return clamp(seconds / pages, 5, 1200);
    return this.store.stats?.secondsPerPage || null;
  }

  // ------------------------------------------------------------------ saving

  scheduleSave() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flush(), SAVE_DELAY);
  }

  flush({ keepalive = false } = {}) {
    clearTimeout(this.saveTimer);
    if (!this.book || !this.pdf) return;
    const page = this.viewer.currentPageNumber;
    const patch = {};
    if (page && page !== this.savedPage) patch.page = page;
    if (this.pendingSeconds >= 1) patch.addReadSeconds = Math.round(this.pendingSeconds);
    if (this.pendingPages) patch.addPagesRead = this.pendingPages;
    const chapter = this.chapterFor(page)?.title || "";
    if (chapter !== this.savedChapter && this.chapters.length) patch.chapter = chapter;
    if (!Object.keys(patch).length) return;
    this.pendingSeconds = 0;
    this.pendingPages = 0;
    this.savedPage = page;
    this.savedChapter = chapter;
    const id = this.book.id;
    api.updateBook(id, patch, { keepalive })
      .then((r) => {
        this.saveFailed = false;
        if (r.stats) this.store.stats = r.stats;
        if (this.book?.id === id) this.mergeServerBook(r.book);
        else this.store.upsert(r.book);
      })
      .catch((err) => {
        if (!this.saveFailed) {
          this.saveFailed = true;
          toast(`Couldn't save your place. ${err.message}`, { error: true, duration: 6000 });
        }
      });
  }

  mergeServerBook(book) {
    this.store.upsert(book);
    if (this.book?.id !== book.id) return;
    this.book = { ...book, finished: book.finished || this.book.finished };
    this.titleEl.textContent = book.title;
    document.title = `${book.title} \u2013 Folio`;
    this.updateStatus();
    this.renderBookmarks();
  }

  tick() {
    if (!this.active || !this.pdf || document.visibilityState !== "visible") return;
    if (Date.now() - this.activityAt > IDLE_LIMIT) return;
    this.pendingSeconds += 5;
    if (this.pendingSeconds >= 60) this.flush();
  }

  // ------------------------------------------------------------------ touch

  wireTouch() {
    const down = (e) => {
      if (e.pointerType !== "touch") return;
      this.lastTouchAt = Date.now();
      if (this.touch && this.touch.id !== e.pointerId) {
        this.touch = null; // a second finger: that's a pinch, not a tap or swipe
        return;
      }
      this.touch = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now(), moved: false };
    };
    const move = (e) => {
      const t = this.touch;
      if (t && e.pointerId === t.id && Math.hypot(e.clientX - t.x, e.clientY - t.y) > 10) t.moved = true;
    };
    const up = (e) => {
      const t = this.touch;
      if (!t || e.pointerId !== t.id) return;
      this.touch = null;
      this.lastTouchAt = Date.now();
      if (this.pinching || !this.pdf) return;
      const dx = e.clientX - t.x;
      const dy = e.clientY - t.y;
      const dt = performance.now() - t.t;
      if (!t.moved && dt < 450) {
        this.onTap(e);
      } else if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.6 && dt < 800 && this.root.dataset.mode !== "text") {
        if (dx < 0) this.next();
        else this.prev();
        this.hideChrome();
      }
    };
    const cancel = () => { this.touch = null; };
    for (const el of [this.container, this.textView.el]) {
      el.addEventListener("pointerdown", down, { passive: true });
      el.addEventListener("pointermove", move, { passive: true });
      el.addEventListener("pointerup", up, { passive: true });
      el.addEventListener("pointercancel", cancel, { passive: true });
    }

    if (pdfjsLib.TouchManager) {
      this.touchAC = new AbortController();
      new pdfjsLib.TouchManager({
        container: this.container,
        isPinchingDisabled: () => !this.pdf || this.root.dataset.mode === "text",
        onPinchStart: () => { this.pinching = true; this.pinchAccum = 1; this.touch = null; },
        onPinching: (origin, previous, distance) => {
          if (!previous) return;
          this.pinchAccum *= distance / previous;
          if (Math.abs(this.pinchAccum - 1) >= 0.02) {
            this.viewer.updateScale({ drawingDelay: 400, scaleFactor: this.pinchAccum, origin });
            this.pinchAccum = 1;
          }
        },
        onPinchEnd: () => {
          setTimeout(() => { this.pinching = false; }, 250);
          this.settings.zoom = Math.round(this.viewer.currentScale * 1000) / 1000;
          this.saveSettings();
          this.syncDisplay();
        },
        signal: this.touchAC.signal,
      });
    }
  }

  onTap(e) {
    if (e.target.closest?.("a, button, input, select, .linkAnnotation, .annotationLayer section")) return;
    if (window.getSelection()?.toString()) return;
    const text = this.root.dataset.mode === "text";
    const rect = (text ? this.textView.el : this.container).getBoundingClientRect();
    const fx = (e.clientX - rect.left) / rect.width;
    if (fx < 0.27) {
      this.back();
      this.hideChrome();
    } else if (fx > 0.73) {
      this.forward();
      this.hideChrome();
    } else {
      this.toggleChrome();
    }
  }

  /** Forward and back for taps: whole pages when paged, a screenful when scrolling. */
  forward() {
    const mode = this.root.dataset.mode;
    if (mode === "scroll") this.scrollBy(this.container.clientHeight * 0.85);
    else this.next();
  }

  back() {
    const mode = this.root.dataset.mode;
    if (mode === "scroll") this.scrollBy(-this.container.clientHeight * 0.85);
    else this.prev();
  }

  updateTouchAction() {
    const c = this.container;
    // Let the browser pan a zoomed page sideways; otherwise sideways swipes turn pages.
    c.style.touchAction = c.scrollWidth > c.clientWidth + 1 ? "pan-x pan-y" : "pan-y";
  }

  /** Coming back to Folio: if this book was read further on another device, offer to jump there. */
  async checkElsewhere() {
    if (!this.active || !this.book || !this.pdf || !this.ready) return;
    const id = this.book.id;
    try {
      const { book } = await api.book(id);
      if (this.book?.id !== id) return;
      const current = this.viewer.currentPageNumber;
      const newer = book.pageUpdatedAt > this.lastLocalChange + 2000 && book.pageUpdatedAt > (this.promptedAt || 0);
      if (book.page !== current && newer) {
        this.promptedAt = book.pageUpdatedAt;
        this.savedPage = book.page;
        toast(`You read up to page ${book.page} on another device.`, {
          duration: 10000,
          action: { label: `Go to page ${book.page}`, onClick: () => this.goTo(book.page) },
        });
      }
    } catch { /* offline; nothing to offer */ }
  }

  // ------------------------------------------------------------------ chrome

  onPointerMove(e) {
    if (e.pointerType === "touch") return;
    const last = this.lastPointer;
    this.lastPointer = { x: e.clientX, y: e.clientY };
    if (last && Math.abs(e.clientX - last.x) + Math.abs(e.clientY - last.y) < 4) return;
    this.showChrome();
  }

  toggleChrome() {
    if (this.root.classList.contains("chrome-on")) {
      clearTimeout(this.hideTimer);
      this.root.classList.remove("chrome-on");
    } else {
      this.root.classList.add("chrome-on");
      clearTimeout(this.hideTimer);
      this.hideTimer = setTimeout(() => this.maybeHideChrome(), HIDE_DELAY * 2);
    }
  }

  hideChrome() {
    clearTimeout(this.hideTimer);
    this.maybeHideChrome();
  }

  showChrome() {
    this.root.classList.add("chrome-on");
    this.root.classList.remove("cursor-hidden");
    clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => this.maybeHideChrome(), HIDE_DELAY);
  }

  maybeHideChrome() {
    const busy = !this.side.hidden || this.display.open || !this.findBar.hidden || this.scrubbing
      || !this.loading.classList.contains("done")
      || this.root.querySelector(".rd-bar:hover, .rd-bar:focus-within, .turn:hover");
    if (busy) {
      this.hideTimer = setTimeout(() => this.maybeHideChrome(), HIDE_DELAY);
      return;
    }
    this.root.classList.remove("chrome-on");
    this.root.classList.add("cursor-hidden");
  }

  toggleFullscreen() {
    const doc = document;
    const el = doc.documentElement;
    if (doc.fullscreenElement || doc.webkitFullscreenElement) {
      (doc.exitFullscreen || doc.webkitExitFullscreen)?.call(doc);
    } else {
      const req = el.requestFullscreen || el.webkitRequestFullscreen;
      req?.call(el)?.catch?.(() => toast("Full screen isn't available here.", { error: true }));
    }
  }

  syncFullscreen() {
    const on = !!(document.fullscreenElement || document.webkitFullscreenElement);
    this.fullBtn.querySelector("use").setAttribute("href", on ? "#i-collapse" : "#i-expand");
    this.fullBtn.setAttribute("aria-label", on ? "Exit full screen" : "Full screen");
  }

  // ------------------------------------------------------------------ sidebar, contents, bookmarks

  toggleSide(force) {
    const open = force ?? this.side.hidden;
    this.side.hidden = !open;
    this.root.classList.toggle("side-open", open);
    this.tocBtn.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) {
      this.revealCurrentInToc();
      this.showChrome();
    } else {
      this.container.focus({ preventScroll: true });
    }
  }

  showTab(which) {
    const toc = which === "toc";
    $("#tab-toc").setAttribute("aria-selected", toc ? "true" : "false");
    $("#tab-marks").setAttribute("aria-selected", toc ? "false" : "true");
    this.tocPanel.hidden = !toc;
    this.marksPanel.hidden = toc;
  }

  async loadOutline(pdf) {
    let outline = null;
    try {
      outline = await pdf.getOutline();
    } catch { /* no outline */ }
    if (this.pdf !== pdf) return;
    this.renderToc(outline || []);
    if (!outline?.length) return;
    await Promise.all(this.tocRows.map(async (row) => {
      row.page = await this.destToPage(pdf, row.item.dest).catch(() => null);
    }));
    if (this.pdf !== pdf) return;
    for (const row of this.tocRows) if (row.page) row.pageEl.textContent = (this.labels?.[row.page - 1]) || String(row.page);
    this.chapters = this.tocRows
      .filter((row) => row.page && row.depth <= 1)
      .map((row) => ({ title: row.item.title?.trim() || "Untitled", page: row.page, depth: row.depth, row }));
    this.updateStatus();
    this.revealCurrentInToc();
  }

  async destToPage(pdf, dest) {
    if (!dest) return null;
    const explicit = typeof dest === "string" ? await pdf.getDestination(dest) : dest;
    if (!Array.isArray(explicit) || !explicit.length) return null;
    const ref = explicit[0];
    if (ref && typeof ref === "object") return (await pdf.getPageIndex(ref)) + 1;
    if (Number.isInteger(ref)) return ref + 1;
    return null;
  }

  renderToc(outline) {
    this.tocRows = [];
    if (!outline.length) {
      this.tocPanel.replaceChildren(h("p", { class: "side-empty" },
        "This PDF doesn't include a table of contents. Use bookmarks to mark pages you want to come back to."));
      return;
    }
    let count = 0;
    const countAll = (items) => { for (const it of items) { count++; if (it.items?.length) countAll(it.items); } };
    countAll(outline);
    const expandAll = count <= 40;

    const build = (items, depth) => {
      const ul = h("ul", { class: depth === 0 ? "toc" : null, role: depth === 0 ? "tree" : "group" });
      for (const item of items) {
        const pageEl = h("span", { class: "p" });
        const link = h("button", {
          type: "button",
          class: `toc-link${item.bold ? " bold" : ""}${item.italic ? " italic" : ""}`,
          onclick: () => this.goToOutline(item),
        }, h("span", { class: "t" }, item.title?.trim() || "Untitled"), pageEl);
        const li = h("li", { role: "treeitem" });
        const row = { item, link, pageEl, depth, li, twisty: null, children: null, parent: build.parent || null };
        this.tocRows.push(row);
        if (item.items?.length) {
          const twisty = h("button", {
            type: "button", class: "toc-twisty", "aria-expanded": expandAll ? "true" : "false",
            "aria-label": `Sections in ${item.title || "this chapter"}`,
          }, icon("chevron-right"));
          li.append(h("div", { class: "toc-row" }, twisty, link));
          const previousParent = build.parent;
          build.parent = row;
          const children = build(item.items, depth + 1);
          build.parent = previousParent;
          children.hidden = !expandAll;
          twisty.addEventListener("click", () => {
            const open = twisty.getAttribute("aria-expanded") !== "true";
            twisty.setAttribute("aria-expanded", open ? "true" : "false");
            children.hidden = !open;
          });
          row.twisty = twisty;
          row.children = children;
          li.append(children);
        } else {
          li.append(h("div", { class: "toc-row" }, h("span", { class: "toc-twisty spacer" }), link));
        }
        ul.append(li);
      }
      return ul;
    };
    build.parent = null;
    this.tocPanel.replaceChildren(build(outline, 0));
  }

  revealCurrentInToc() {
    if (this.side.hidden || !this.pdf) return;
    const current = this.chapterFor(this.viewer.currentPageNumber)?.row;
    if (!current) return;
    for (let row = current.parent; row; row = row.parent) {
      if (row.twisty) {
        row.twisty.setAttribute("aria-expanded", "true");
        row.children.hidden = false;
      }
    }
    current.link.scrollIntoView({ block: "center" });
  }

  goToOutline(item) {
    if (item.dest) this.linkService.goToDestination(item.dest);
    else if (item.url) window.open(item.url, "_blank", "noopener");
    if (window.innerWidth < 900) this.toggleSide(false);
  }

  chapterFor(page) {
    let found = null;
    for (const ch of this.chapters) if (ch.page <= page) found = ch;
    return found;
  }

  nextChapterStart(page) {
    let next = null;
    for (const ch of this.chapters) if (ch.page > page && (next === null || ch.page < next)) next = ch.page;
    return next;
  }

  toggleBookmark() {
    if (!this.book || !this.pdf) return;
    const spread = this.root.dataset.mode === "spread";
    const first = spread ? this.firstVisiblePage() : this.viewer.currentPageNumber;
    const last = spread ? this.lastVisiblePage() : first;
    const marks = [...(this.book.bookmarks || [])];
    const i = marks.findIndex((m) => m.page >= first && m.page <= last);
    const page = i >= 0 ? marks[i].page : first;
    if (i >= 0) marks.splice(i, 1);
    else marks.push({ page, createdAt: Date.now(), note: "" });
    marks.sort((a, b) => a.page - b.page);
    this.book = { ...this.book, bookmarks: marks };
    this.updateStatus();
    this.renderBookmarks();
    toast(i >= 0 ? `Removed the bookmark on page ${page}.` : `Bookmarked page ${page}.`, { duration: 1800 });
    const id = this.book.id;
    api.updateBook(id, { bookmarks: marks })
      .then((r) => { if (this.book?.id === id) this.mergeServerBook(r.book); })
      .catch((err) => toast(err.message, { error: true }));
  }

  renderBookmarks() {
    const marks = this.book?.bookmarks || [];
    const n = this.pageCount || this.book?.pages || 1;
    this.ticks.replaceChildren(...marks.map((m) => h("i", { style: { left: `${n > 1 ? ((m.page - 1) / (n - 1)) * 100 : 0}%` } })));
    if (!marks.length) {
      this.marksPanel.replaceChildren(h("p", { class: "side-empty" },
        "No bookmarks yet. Press B or use the bookmark button to mark the page you're on."));
      return;
    }
    this.marksPanel.replaceChildren(...marks.map((m) => {
      const chapter = this.chapterFor(m.page);
      const when = m.createdAt ? new Date(m.createdAt).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "";
      return h("div", { class: "mark-item" },
        h("button", { type: "button", class: "mark-go", onclick: () => { this.goTo(m.page); if (window.innerWidth < 900) this.toggleSide(false); } },
          h("span", { class: "t" }, `Page ${m.page.toLocaleString()}`),
          h("span", { class: "s" }, [chapter?.title, when].filter(Boolean).join(", "))),
        h("button", {
          type: "button", class: "icon-btn small", "aria-label": `Remove bookmark on page ${m.page}`,
          onclick: () => {
            const keep = (this.book.bookmarks || []).filter((x) => x.page !== m.page);
            this.book = { ...this.book, bookmarks: keep };
            this.renderBookmarks();
            this.updateStatus();
            const id = this.book.id;
            api.updateBook(id, { bookmarks: keep }).then((r) => { if (this.book?.id === id) this.mergeServerBook(r.book); }).catch((err) => toast(err.message, { error: true }));
          },
        }, icon("close")));
    }));
  }

  // ------------------------------------------------------------------ find

  openFind() {
    if (!this.pdf) return;
    this.findBar.hidden = false;
    this.findInput.focus();
    this.findInput.select();
    this.showChrome();
  }

  closeFind() {
    if (this.findBar.hidden) return;
    this.findBar.hidden = true;
    this.findStatus.textContent = "";
    this.eventBus?.dispatch("findbarclose", { source: this });
    this.container.focus({ preventScroll: true });
  }

  find(type, findPrevious = false) {
    if (!this.eventBus) return;
    const query = this.findInput.value;
    if (!query.trim()) {
      this.findStatus.textContent = "";
      this.findStatus.classList.remove("none");
      this.eventBus.dispatch("findbarclose", { source: this });
      return;
    }
    this.eventBus.dispatch("find", {
      source: this, type, query, caseSensitive: false, entireWord: false,
      highlightAll: true, findPrevious, matchDiacritics: false,
    });
  }

  onFindCount({ current, total }) {
    if (this.findBar.hidden) return;
    this.findStatus.classList.toggle("none", !total);
    this.findStatus.textContent = total ? `${current.toLocaleString()} of ${total.toLocaleString()}` : "";
  }

  onFindState({ state, matchesCount }) {
    if (this.findBar.hidden) return;
    const { FindState } = this.mod;
    if (state === FindState.PENDING) {
      this.findStatus.classList.remove("none");
      this.findStatus.textContent = "Searching…";
    } else if (state === FindState.NOT_FOUND) {
      this.findStatus.classList.add("none");
      this.findStatus.textContent = "No matches";
    } else {
      this.onFindCount(matchesCount || { current: 0, total: 0 });
    }
  }
}
