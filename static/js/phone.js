// "Read on your phone": the Mac-side panel that turns on network access and pairs devices.

import qrcode from "../vendor/qrcode/qrcode.mjs";
import { api } from "./api.js";
import { $, h, toast, setRadio, wireRadioGroup } from "./util.js";

const SVG_NS = "http://www.w3.org/2000/svg";

function qrSvg(text) {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const quiet = 2;
  const size = n + quiet * 2;
  let d = "";
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (qr.isDark(r, c)) d += `M${c + quiet} ${r + quiet}h1v1h-1z`;
    }
  }
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
  svg.setAttribute("shape-rendering", "crispEdges");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", `QR code for ${text.split("#")[0]}`);
  const bg = document.createElementNS(SVG_NS, "rect");
  bg.setAttribute("width", String(size));
  bg.setAttribute("height", String(size));
  bg.setAttribute("fill", "#fff");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", d);
  path.setAttribute("fill", "#1f2d27");
  svg.append(bg, path);
  return svg;
}

function ago(ms) {
  if (!ms) return "";
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export class PhonePanel {
  constructor() {
    this.dialog = $("#phone-dialog");
    this.toggle = $("#phone-enabled");
    this.onSection = $("#phone-on");
    this.offSection = $("#phone-off");
    this.busy = $("#phone-busy");
    this.addressGroup = $("#phone-addresses");
    this.qrBox = $("#phone-qr");
    this.codeEl = $("#phone-code");
    this.devicesEl = $("#phone-devices");
    this.awake = $("#phone-awake");
    this.state = null;
    this.chosen = 0;
    this.knownDevices = null;

    $("#phone-close").addEventListener("click", () => this.dialog.close());
    this.dialog.addEventListener("close", () => this.stopPolling());
    this.dialog.addEventListener("click", (e) => { if (e.target === this.dialog) this.dialog.close(); });
    this.toggle.addEventListener("change", () => this.setEnabled(this.toggle.checked));
    this.awake.addEventListener("change", () => this.update({ keepAwake: this.awake.checked }));
    $("#phone-new-code").addEventListener("click", () => this.update({ newCode: true }, "Made a new code. Phones you've already connected keep working."));
    wireRadioGroup(this.addressGroup, (i) => { this.chosen = Number(i); this.render(); });
  }

  async open() {
    this.dialog.showModal();
    this.knownDevices = null;
    await this.refresh();
    this.startPolling();
  }

  startPolling() {
    this.stopPolling();
    this.timer = setInterval(() => { if (this.state?.listening) this.refresh(); }, 3000);
  }

  stopPolling() {
    clearInterval(this.timer);
    this.timer = null;
  }

  async refresh() {
    try {
      this.state = await api.phone();
      this.noticeNewDevices();
      this.render();
    } catch (err) {
      toast(err.message, { error: true });
    }
  }

  noticeNewDevices() {
    const ids = new Set(this.state.devices.map((d) => d.id));
    if (this.knownDevices) {
      for (const d of this.state.devices) if (!this.knownDevices.has(d.id)) toast(`Connected ${d.name}.`);
    }
    this.knownDevices = ids;
  }

  async update(patch, message) {
    try {
      this.state = await api.updatePhone(patch);
      this.render();
      if (message) toast(message, { duration: 3000 });
    } catch (err) {
      toast(err.message, { error: true });
    }
  }

  async setEnabled(on) {
    this.busy.hidden = false;
    this.busy.textContent = on ? "Opening Folio to your network…" : "Closing Folio to your network…";
    try {
      this.state = await api.updatePhone({ enabled: on });
      // The server re-listens on a new address; give it a moment, then read the result.
      for (let i = 0; i < 12; i++) {
        await new Promise((r) => setTimeout(r, 350));
        try {
          this.state = await api.phone();
          if (this.state.listening === on) break;
        } catch { /* server is switching */ }
      }
    } catch (err) {
      toast(err.message, { error: true });
    }
    this.busy.hidden = true;
    this.render();
    window.dispatchEvent(new CustomEvent("folio:phone", { detail: this.state }));
  }

  render() {
    const s = this.state;
    if (!s) return;
    this.toggle.checked = s.enabled;
    this.toggle.disabled = s.fromCommandLine;
    this.onSection.hidden = !s.listening;
    this.offSection.hidden = s.listening;
    $("#phone-off-text").textContent = s.enabled && !s.listening
      ? "Folio couldn't open to your network. Quit other apps using the same port, then turn this off and on again."
      : "Turn this on to open your library from your phone's browser over Wi-Fi. Your place in each book stays in sync between your Mac and your phone.";
    if (!s.listening) return;

    const addresses = s.addresses || [];
    if (this.chosen >= addresses.length) this.chosen = 0;
    this.addressGroup.replaceChildren(...addresses.map((a, i) => h("button", {
      type: "button", role: "radio", class: "phone-address", dataset: { value: String(i) },
    }, h("span", { class: "addr" }, a.url.replace(/\/$/, "")), h("span", { class: "addr-label" }, a.label))));
    setRadio(this.addressGroup, String(this.chosen));
    const chosen = addresses[this.chosen];
    const digits = s.code.replace(/\D/g, "");
    this.qrBox.replaceChildren(chosen
      ? qrSvg(`${chosen.url}#pair=${digits}`)
      : h("p", { class: "phone-noaddr" }, "This Mac isn't on a network right now. Connect it to Wi-Fi to read on your phone."));
    this.codeEl.textContent = s.code;
    $("#phone-locked").hidden = !s.locked;

    this.devicesEl.replaceChildren();
    if (!s.devices.length) {
      this.devicesEl.append(h("li", { class: "phone-none" }, "No phones connected yet."));
    } else {
      for (const d of [...s.devices].reverse()) {
        this.devicesEl.append(h("li", null,
          h("span", { class: "dev" }, d.name),
          h("span", { class: "dev-when" }, `Last used ${ago(d.lastSeen)}`),
          h("button", {
            type: "button", class: "btn quiet small", "aria-label": `Disconnect ${d.name}`,
            onclick: () => this.update({ forget: d.id }, `Disconnected ${d.name}.`),
          }, "Disconnect")));
      }
    }
    this.awake.checked = s.keepAwake;
    $("#phone-awake-row").hidden = !s.keepAwakeSupported;
  }
}

/** One-line summary for the Settings popover. */
export async function phoneSummary() {
  try {
    const s = await api.phone();
    if (!s.listening) return "Off";
    const n = s.devices.length;
    return n ? `On, ${n} ${n === 1 ? "device" : "devices"} connected` : "On, no phones connected yet";
  } catch {
    return "";
  }
}
