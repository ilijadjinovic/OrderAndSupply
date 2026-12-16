// ============================================================================
// I18N — Poglavlje 13. Tekstovi izdvojeni u prevodne fajlove (sr, en, de)
// ============================================================================
let dict = {};
export let currentLang = localStorage.getItem("lang") || "sr";

// Lokal za datume i brojeve po jeziku. Novi jezik: dodati ga ovde, napraviti i18n/<jezik>.json i dugme u js/nav.js.
const LOCALES = { sr: "sr-RS", en: "en-GB", de: "de-DE" };
export function localeFor(lang = currentLang) {
  return LOCALES[lang] || LOCALES.sr;
}

export async function loadLang(lang = currentLang) {
  const res = await fetch(`./i18n/${lang}.json`);
  dict = await res.json();
  currentLang = lang;
  document.documentElement.lang = lang;
  localStorage.setItem("lang", lang);
  applyTranslations();
}

export function t(key, params = null) {
  let str = dict[key] || key;
  if (params) {
    Object.entries(params).forEach(([k, v]) => {
      str = str.replaceAll(`{${k}}`, v);
    });
  }
  return str;
}

export function applyTranslations(root = document) {
  root.querySelectorAll("[data-i18n]").forEach((el) => {
    const key = el.getAttribute("data-i18n");
    el.textContent = t(key);
  });
  root.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
    el.setAttribute("placeholder", t(el.getAttribute("data-i18n-placeholder")));
  });
  root.querySelectorAll("[data-i18n-title]").forEach((el) => {
    el.setAttribute("title", t(el.getAttribute("data-i18n-title")));
  });
  root.querySelectorAll("[data-i18n-aria]").forEach((el) => {
    el.setAttribute("aria-label", t(el.getAttribute("data-i18n-aria")));
  });
}

export async function setLang(lang) {
  await loadLang(lang);
}
