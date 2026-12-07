// Theme before the first paint (no flash): saved choice, else the system. A file, not an inline
// script: the page's Content-Security-Policy runs no inline script.
(() => {
  let saved = null;
  try { saved = localStorage.getItem("theme"); } catch {}
  document.documentElement.dataset.theme = saved || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
})();
