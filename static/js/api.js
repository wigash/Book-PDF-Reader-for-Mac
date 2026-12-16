// Thin client for the local Folio server.

export class ApiError extends Error {
  constructor(message, status = 0, data = {}) {
    super(message);
    this.status = status;
    this.pair = status === 401 && Boolean(data?.pair);
  }
}

/** Tell the app this device needs pairing again (e.g. it was forgotten on the Mac). */
function unpaired(err) {
  if (err.pair) window.dispatchEvent(new CustomEvent("folio:unpaired"));
  return err;
}

const OFFLINE = "Folio isn't responding. Open the Folio app to start it again.";

async function request(method, url, body, extra = {}) {
  const init = { method, headers: {}, ...extra };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers["Content-Type"] = "application/json";
  }
  let res;
  try {
    res = await fetch(url, init);
  } catch {
    throw new ApiError(OFFLINE, 0);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw unpaired(new ApiError(data.error || `The server answered ${res.status}.`, res.status, data));
  return data;
}

export const api = {
  library: () => request("GET", "/api/library"),
  book: (id) => request("GET", `/api/books/${id}`),
  updateBook: (id, patch, { keepalive = false } = {}) =>
    request("PATCH", `/api/books/${id}`, patch, keepalive ? { keepalive: true } : {}),
  deleteBook: (id) => request("DELETE", `/api/books/${id}`),
  updatePrefs: (patch) => request("PATCH", "/api/prefs", patch),
  reveal: (id) => request("POST", "/api/reveal", id ? { id } : {}),
  shutdown: () => request("POST", "/api/shutdown", {}),
  phone: () => request("GET", "/api/phone"),
  updatePhone: (patch) => request("PATCH", "/api/phone", patch),
  pair: (code) => request("POST", "/api/pair", { code }),

  async putCover(id, blob) {
    let res;
    try {
      res = await fetch(`/api/books/${id}/cover`, { method: "PUT", body: blob, headers: { "Content-Type": blob.type || "image/jpeg" } });
    } catch {
      throw new ApiError(OFFLINE, 0);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw unpaired(new ApiError(data.error || "Couldn't save the cover.", res.status, data));
    return data;
  },

  /** Upload a PDF with progress callbacks (fetch can't report upload progress). */
  uploadBook(file, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/books");
      xhr.setRequestHeader("Content-Type", "application/pdf");
      xhr.setRequestHeader("X-Filename", encodeURIComponent(file.name));
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress?.(e.loaded / e.total); };
      xhr.onload = () => {
        let data = {};
        try { data = JSON.parse(xhr.responseText); } catch { /* keep empty */ }
        if (xhr.status >= 200 && xhr.status < 300) resolve(data);
        else reject(unpaired(new ApiError(data.error || `Upload failed (${xhr.status}).`, xhr.status, data)));
      };
      xhr.onerror = () => reject(new ApiError(OFFLINE, 0));
      xhr.send(file);
    });
  },
};
