// Shims for features PDF.js uses that older Safari / iOS versions lack.

if (typeof AbortSignal !== "undefined" && typeof AbortSignal.any !== "function") {
  AbortSignal.any = function any(signals) {
    const controller = new AbortController();
    const list = Array.from(signals || []).filter(Boolean);
    const onAbort = (event) => {
      for (const s of list) s.removeEventListener("abort", onAbort);
      controller.abort(event?.target?.reason);
    };
    for (const s of list) {
      if (s.aborted) {
        controller.abort(s.reason);
        return controller.signal;
      }
    }
    for (const s of list) s.addEventListener("abort", onAbort, { once: true });
    return controller.signal;
  };
}
