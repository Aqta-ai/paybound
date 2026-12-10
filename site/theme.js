// SPDX-License-Identifier: Apache-2.0
// Light and dark mode. Follows the system setting until the visitor picks one; the pick is kept in localStorage.
(() => {
  const KEY = "paybound-theme";
  const root = document.documentElement;
  const mq = matchMedia("(prefers-color-scheme: dark)");
  let saved = null;
  try { saved = localStorage.getItem(KEY); } catch {}
  const apply = (t) => { root.dataset.theme = t; const b = document.getElementById("themeBtn"); if (b) { b.setAttribute("aria-pressed", String(t === "dark")); b.title = t === "dark" ? "Switch to light mode" : "Switch to dark mode"; } };
  apply(saved === "dark" || saved === "light" ? saved : mq.matches ? "dark" : "light");
  mq.addEventListener?.("change", (e) => { if (!saved) apply(e.matches ? "dark" : "light"); });
  document.addEventListener("DOMContentLoaded", () => {
    apply(root.dataset.theme);
    document.getElementById("themeBtn")?.addEventListener("click", () => {
      saved = root.dataset.theme === "dark" ? "light" : "dark";
      try { localStorage.setItem(KEY, saved); } catch {}
      apply(saved);
    });
  });
})();
