// Shown on a phone or another computer that hasn't been connected to this Folio yet.

import { api } from "./api.js";
import { h } from "./util.js";

const digitsOnly = (s) => String(s || "").replace(/\D/g, "").slice(0, 8);
const pretty = (d) => (d.length > 4 ? `${d.slice(0, 4)} ${d.slice(4)}` : d);

function brandMark() {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 32 32");
  svg.setAttribute("class", "pair-mark");
  svg.setAttribute("aria-hidden", "true");
  const rect = (x, y, w, hh, extra = {}) => {
    const r = document.createElementNS(ns, "rect");
    for (const [k, v] of Object.entries({ x, y, width: w, height: hh, rx: 1, ...extra })) r.setAttribute(k, v);
    svg.append(r);
  };
  rect(5, 7, 5, 17);
  rect(11.5, 4, 5.5, 20);
  rect(19, 8.2, 5, 16, { transform: "rotate(-12 21.5 24)" });
  rect(3, 25, 26, 2.6, { rx: 1.3 });
  return svg;
}

export function showPairing() {
  if (document.body.classList.contains("is-pairing")) return;
  document.body.classList.add("is-pairing");
  const fromLink = digitsOnly((location.hash.match(/pair=([\d\s-]+)/) || [])[1]);
  if (fromLink) history.replaceState(null, "", location.pathname);

  const input = h("input", {
    id: "pair-code", inputmode: "numeric", autocomplete: "one-time-code", maxlength: "9",
    placeholder: "0000 0000", "aria-label": "Pairing code", spellcheck: "false", value: pretty(fromLink),
  });
  const button = h("button", { class: "btn primary large", type: "submit" }, "Connect");
  const message = h("p", { class: "pair-message", role: "status", "aria-live": "polite" });
  const form = h("form", { class: "pair-form" }, input, button);
  const submit = () => (typeof form.requestSubmit === "function" ? form.requestSubmit() : button.click());

  input.addEventListener("input", () => {
    const d = digitsOnly(input.value);
    input.value = pretty(d);
    message.textContent = "";
    message.classList.remove("error");
    if (d.length === 8 && !button.disabled) submit();
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const code = digitsOnly(input.value);
    if (code.length !== 8) {
      message.textContent = "The code has 8 digits.";
      message.classList.add("error");
      input.focus();
      return;
    }
    button.disabled = true;
    message.classList.remove("error");
    message.textContent = "Connecting…";
    try {
      await api.pair(code);
      message.textContent = "Connected. Opening your shelf…";
      location.replace("/");
    } catch (err) {
      message.textContent = err.message;
      message.classList.add("error");
      button.disabled = false;
      input.select();
    }
  });

  document.title = "Connect to Folio";
  document.body.replaceChildren(h("main", { class: "pair" },
    brandMark(),
    h("h1", null, "Connect to your Folio library"),
    h("p", null, "On your Mac, open Folio and choose Settings, then Read on your phone. Scan the code there with this phone's camera, or type the 8-digit code."),
    form,
    message,
    h("p", { class: "pair-note" }, "You only need to do this once on each phone or browser."),
  ));
  if (fromLink.length === 8) submit();
  else input.focus();

  // A pairing link opened while this screen is showing (e.g. scanning the code again).
  window.addEventListener("hashchange", () => {
    const code = digitsOnly((location.hash.match(/pair=([\d\s-]+)/) || [])[1]);
    if (code.length !== 8) return;
    history.replaceState(null, "", location.pathname);
    input.value = pretty(code);
    if (!button.disabled) submit();
  });
}
