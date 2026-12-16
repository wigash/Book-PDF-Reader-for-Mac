// Folio entry point: loads the library, keeps the appearance in sync, routes between shelf and reader.

import "./polyfills.js";
import { api } from "./api.js";
import { $, h, toast } from "./util.js";
import { Shelf } from "./library.js";
import { Reader } from "./reader.js";
import { showPairing } from "./pair.js";
import { PhonePanel } from "./phone.js";

const store = {
  books: new Map(),
  prefs: { appearance: "auto", readerTheme: "paper", sort: "recent" },
  stats: {},
  libraryPath: "",
  version: "",
  local: true,
  listeners: new Set(),
  upsert(book) {
    this.books.set(book.id, book);
    this.emit();
  },
  remove(id) {
    this.books.delete(id);
    this.emit();
  },
  emit() {
    for (const fn of this.listeners) fn();
  },
};

const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");

function applyAppearance() {
  const pref = store.prefs.appearance || "auto";
  const root = document.documentElement;
  root.dataset.appearance = pref;
  root.dataset.scheme = pref === "auto" ? (darkQuery.matches ? "dark" : "light") : pref;
  try { localStorage.setItem("folio:appearance", pref); } catch { /* storage unavailable */ }
}
darkQuery.addEventListener?.("change", applyAppearance);

let shelf;
let reader;

async function route() {
  const match = location.hash.match(/^#\/read\/([a-f0-9]{12})/);
  if (match) {
    shelf.hide();
    $("#reader").hidden = false;
    window.scrollTo(0, 0);
    await reader.open(match[1]);
  } else {
    if (reader.active || reader.book) await reader.close();
    $("#reader").hidden = true;
    document.title = "Folio";
    shelf.show();
  }
}

function showOffline(message) {
  document.body.classList.add("is-stopped");
  document.body.replaceChildren(h("main", { class: "stopped" },
    h("h1", null, "Folio isn't running"),
    h("p", null, message),
    h("button", { class: "btn primary", type: "button", onclick: () => location.reload() }, "Try again")));
}

async function boot() {
  window.addEventListener("folio:unpaired", () => showPairing());
  let data;
  try {
    data = await api.library();
  } catch (err) {
    if (err.pair) showPairing();
    else showOffline(err.status
      ? err.message
      : "Open the Folio app on your Mac (or run python3 server.py) to start it, then try again.");
    return;
  }
  for (const book of data.books) store.books.set(book.id, book);
  Object.assign(store.prefs, data.prefs || {});
  store.stats = data.stats || {};
  store.libraryPath = data.libraryPath || "";
  store.version = data.version || "";
  store.local = data.local !== false;
  document.documentElement.classList.toggle("is-remote", !store.local);
  applyAppearance();

  const phonePanel = store.local ? new PhonePanel() : null;
  shelf = new Shelf(store, { onAppearance: applyAppearance, onPhone: () => phonePanel?.open() });
  reader = new Reader(store);
  window.addEventListener("hashchange", () => route().catch((err) => toast(err.message, { error: true })));
  await route();
  shelf.scanForInspection();

  // Keep the shelf fresh when the window regains focus (e.g. after reading in another tab).
  document.addEventListener("visibilitychange", async () => {
    if (document.visibilityState !== "visible" || !shelf.visible) return;
    try {
      const fresh = await api.library();
      store.books.clear();
      for (const book of fresh.books) store.books.set(book.id, book);
      store.stats = fresh.stats || store.stats;
      store.emit();
    } catch { /* server may be stopped; keep what we have */ }
  });
}

boot();
