// SPDX-License-Identifier: Apache-2.0
// Fades marked blocks in as they reach the viewport. Without IntersectionObserver,
// or with reduced motion, nothing is hidden.
const sel = ".how>div,.addCard,.tryown a,.built>div,.gal a,.stats .stat,.obsteps>li,.sealnext";
const els = [...document.querySelectorAll(sel)];
if ("IntersectionObserver" in window && !matchMedia("(prefers-reduced-motion: reduce)").matches && els.length) {
  const below = els.filter((e) => e.getBoundingClientRect().top > innerHeight * 0.9);
  below.forEach((e) => e.classList.add("rv"));
  document.documentElement.classList.add("js-rv");
  const io = new IntersectionObserver((entries) => {
    for (const en of entries) if (en.isIntersecting) { en.target.classList.add("in"); io.unobserve(en.target); }
  }, { rootMargin: "0px 0px -40px 0px", threshold: 0.12 });
  below.forEach((e) => io.observe(e));
}
