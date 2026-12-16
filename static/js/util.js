// Small DOM, formatting and UI helpers shared by the shelf and the reader.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Phones (not tablets) keep their own per-book layout and page color. */
export function isPhone() {
  return window.matchMedia("(pointer: coarse)").matches && Math.min(screen.width, screen.height) < 600;
}

export function debounce(fn, wait) {
  let t = null;
  const wrapped = (...args) => {
    clearTimeout(t);
    t = setTimeout(() => { t = null; fn(...args); }, wait);
  };
  wrapped.cancel = () => clearTimeout(t);
  wrapped.flush = (...args) => { clearTimeout(t); t = null; fn(...args); };
  return wrapped;
}

/** Create an element. Attributes: class, text, style (object of CSS props), dataset, on<event>. */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value == null || value === false) continue;
      if (key === "class") el.className = value;
      else if (key === "text") el.textContent = value;
      else if (key === "style") for (const [p, v] of Object.entries(value)) el.style.setProperty(p, v);
      else if (key === "dataset") Object.assign(el.dataset, value);
      else if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2), value);
      else el.setAttribute(key, value === true ? "" : String(value));
    }
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    el.append(child instanceof Node ? child : String(child));
  }
  return el;
}

export function icon(name, cls = "icon") {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", cls);
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(ns, "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

export function setRadio(group, value) {
  for (const btn of group.querySelectorAll("[role=radio]")) {
    const on = btn.dataset.value === String(value);
    btn.setAttribute("aria-checked", on ? "true" : "false");
    btn.tabIndex = on ? 0 : -1;
  }
}

/** Arrow-key navigation inside role=radiogroup containers. */
export function wireRadioGroup(group, onPick) {
  group.addEventListener("click", (e) => {
    const btn = e.target.closest("[role=radio]");
    if (btn && group.contains(btn)) onPick(btn.dataset.value);
  });
  group.addEventListener("keydown", (e) => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
    const items = $$("[role=radio]", group);
    const i = items.findIndex((b) => b.getAttribute("aria-checked") === "true");
    const next = items[(i + (e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 1) + items.length) % items.length];
    e.preventDefault();
    e.stopPropagation();
    next.focus();
    onPick(next.dataset.value);
  });
}

// ------------------------------------------------------------------ formatting

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  if (seconds < 60) return "less than a minute";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours >= 10) return `${hours} h`;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

export function percentLabel(book) {
  if (book.finished) return "100%";
  const p = Math.round((book.progress || 0) * 100);
  return `${Math.min(p, 99)}%`;
}

export function plural(n, word, many = `${word}s`) {
  return `${n.toLocaleString()} ${n === 1 ? word : many}`;
}

export function quote(text) {
  return `“${text}”`;
}

const CLOTHS = ["#6b2d2a", "#22395a", "#2f4a3a", "#7a5a1f", "#4a3b5c", "#3d4a4f", "#8a4b2e", "#2b5257", "#5a2d43", "#44502d"];

export function clothFor(seed) {
  let hash = 0;
  for (const ch of String(seed)) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return CLOTHS[hash % CLOTHS.length];
}

const LEADING_ARTICLE = /^(the|a|an)\s+/i;
export const fold = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
export const titleKey = (t) => fold(String(t || "").replace(LEADING_ARTICLE, "").trim());

export function authorKey(author) {
  if (!author) return "￿";
  const first = author.split(/;|&| and /i)[0].trim();
  if (first.includes(",")) return fold(first);
  const parts = first.split(/\s+/);
  return fold(`${parts[parts.length - 1]} ${parts.slice(0, -1).join(" ")}`);
}

// ------------------------------------------------------------------ toasts

export function toast(message, { error = false, duration = 3600, action = null } = {}) {
  const msg = h("span", { class: "toast-msg" }, message);
  const el = h("div", { class: `toast${error ? " error" : ""}`, role: error ? "alert" : "status" }, msg);
  if (action) {
    el.append(h("button", {
      type: "button", class: "toast-action",
      onclick: () => { action.onClick(); api.dismiss(); },
    }, action.label));
  }
  document.getElementById("toasts")?.append(el);
  let timer = null;
  const api = {
    update(text) { msg.textContent = text; return api; },
    progress(fraction) {
      let bar = el.querySelector(".toast-bar");
      if (!bar) { bar = h("span", { class: "toast-bar" }); el.append(bar); }
      bar.style.width = `${Math.round(clamp(fraction, 0, 1) * 100)}%`;
      return api;
    },
    done(text, opts = {}) {
      if (text) msg.textContent = text;
      el.querySelector(".toast-bar")?.remove();
      if (opts.error) { el.classList.add("error"); el.setAttribute("role", "alert"); }
      api.dismiss(opts.duration ?? 3400);
      return api;
    },
    dismiss(after = 0) {
      clearTimeout(timer);
      timer = setTimeout(() => {
        el.classList.add("leaving");
        setTimeout(() => el.remove(), 220);
      }, after);
    },
  };
  if (duration) api.dismiss(duration);
  return api;
}

// ------------------------------------------------------------------ dialog

/**
 * Show the shared modal dialog. Resolves with field values (object) on OK, or null if cancelled.
 * fields: [{ name, label, value, type, placeholder }]
 */
export function ask({ title, message = "", fields = [], ok = "OK", cancel = "Cancel", danger = false }) {
  const dlg = document.getElementById("dialog");
  const form = document.getElementById("dialog-form");
  const body = document.getElementById("dialog-body");
  const okBtn = document.getElementById("dialog-ok");
  const cancelBtn = document.getElementById("dialog-cancel");
  document.getElementById("dialog-title").textContent = title;
  body.replaceChildren();
  if (message) body.append(h("p", null, message));
  const inputs = fields.map((f) => {
    const input = h("input", {
      type: f.type || "text", name: f.name, value: f.value ?? "", placeholder: f.placeholder || "",
      autocomplete: "off", spellcheck: f.type === "password" ? "false" : null, required: f.required ? true : null,
    });
    body.append(h("label", null, f.label, input));
    return input;
  });
  okBtn.textContent = ok;
  okBtn.classList.toggle("danger", danger);
  cancelBtn.textContent = cancel;
  cancelBtn.hidden = cancel === null;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      form.removeEventListener("submit", onSubmit);
      cancelBtn.removeEventListener("click", onCancel);
      dlg.removeEventListener("close", onClose);
      if (dlg.open) dlg.close();
      resolve(value);
    };
    const onSubmit = (e) => {
      e.preventDefault();
      const values = {};
      for (const input of inputs) values[input.name] = input.value;
      finish(values);
    };
    const onCancel = () => finish(null);
    const onClose = () => finish(null);
    form.addEventListener("submit", onSubmit);
    cancelBtn.addEventListener("click", onCancel);
    dlg.addEventListener("close", onClose);
    dlg.showModal();
    (inputs[0] || okBtn).focus();
    inputs[0]?.select?.();
  });
}

// ------------------------------------------------------------------ context menu

let closeOpenMenu = null;

export function closeMenu() {
  if (closeOpenMenu) closeOpenMenu();
}

/** items: [{ label, icon, action, danger }] or "-" for a separator. */
export function showMenu(items, { x, y, anchor = null, onClose = null } = {}) {
  closeMenu();
  const menu = document.getElementById("menu");
  menu.replaceChildren();
  for (const item of items) {
    if (item === "-") { menu.append(h("hr")); continue; }
    menu.append(h("button", {
      type: "button", role: "menuitem", class: item.danger ? "danger" : null,
      onclick: () => { closeMenu(); item.action(); },
    }, item.icon ? icon(item.icon) : null, h("span", null, item.label)));
  }
  menu.hidden = false;
  const { innerWidth: vw, innerHeight: vh } = window;
  const rect = menu.getBoundingClientRect();
  let left = x, top = y;
  if (anchor) {
    const a = anchor.getBoundingClientRect();
    left = a.right - rect.width;
    top = a.bottom + 6;
  }
  menu.style.left = `${clamp(left, 8, vw - rect.width - 8)}px`;
  menu.style.top = `${top + rect.height > vh - 8 ? Math.max(8, top - rect.height - (anchor ? anchor.offsetHeight + 12 : 0)) : top}px`;
  anchor?.setAttribute("aria-expanded", "true");

  const onDown = (e) => { if (!menu.contains(e.target)) closeMenu(); };
  const onKey = (e) => {
    const buttons = $$("button", menu);
    const i = buttons.indexOf(document.activeElement);
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeMenu(); anchor?.focus(); }
    else if (e.key === "ArrowDown") { e.preventDefault(); buttons[(i + 1) % buttons.length].focus(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); buttons[(i - 1 + buttons.length) % buttons.length].focus(); }
  };
  const onScroll = () => closeMenu();
  setTimeout(() => {
    document.addEventListener("pointerdown", onDown, true);
    window.addEventListener("blur", onScroll);
  });
  document.addEventListener("keydown", onKey, true);
  window.addEventListener("resize", onScroll);
  document.addEventListener("scroll", onScroll, true);
  closeOpenMenu = () => {
    closeOpenMenu = null;
    menu.hidden = true;
    anchor?.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", onDown, true);
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("resize", onScroll);
    window.removeEventListener("blur", onScroll);
    document.removeEventListener("scroll", onScroll, true);
    onClose?.();
  };
  $("button", menu)?.focus({ preventScroll: true });
}

// ------------------------------------------------------------------ popovers

/** Toggle a popover anchored to a button; closes on outside click and Escape. */
export function popover(button, panel, { onOpen, onClose } = {}) {
  let open = false;
  const close = () => {
    if (!open) return;
    open = false;
    panel.hidden = true;
    button.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", onDown, true);
    document.removeEventListener("keydown", onKey, true);
    onClose?.();
  };
  const onDown = (e) => {
    if (!panel.contains(e.target) && !button.contains(e.target)) close();
  };
  const onKey = (e) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); button.focus(); }
  };
  const show = () => {
    if (open) return;
    open = true;
    panel.hidden = false;
    button.setAttribute("aria-expanded", "true");
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    onOpen?.();
  };
  button.addEventListener("click", () => (open ? close() : show()));
  return { show, close, toggle: () => (open ? close() : show()), get open() { return open; } };
}
