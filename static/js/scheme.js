// Runs before first paint so the page doesn't flash the wrong colour scheme.
(function () {
  var pref = "auto";
  try { pref = localStorage.getItem("folio:appearance") || "auto"; } catch (e) {}
  var dark = pref === "dark" || (pref === "auto" && window.matchMedia && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.setAttribute("data-appearance", pref);
  document.documentElement.setAttribute("data-scheme", dark ? "dark" : "light");
})();
