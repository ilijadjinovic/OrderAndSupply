// ============================================================================
// BACK-NAV — "Nazad" na prethodni ekran + pamćenje stanja lista (filteri, pretraga,
// učitani redovi, skrol). Stanje živi u sessionStorage (samo ova kartica pregledača).
// Vraća se samo kad se korisnik VRATI na stranu (dugme Nazad, dugme pregledača,
// Android "nazad"); običan ulazak preko menija daje čist početni ekran.
// ============================================================================
const KEY = "os:view:";
const FLAG = "os:returning";
const FLAG_TTL_MS = 15000;

const store = {
  get: (k) => { try { return sessionStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { sessionStorage.setItem(k, v); } catch { /* privatni režim / pun prostor */ } },
  del: (k) => { try { sessionStorage.removeItem(k); } catch { /* ignoriši */ } },
};

// Izračunato jednom po učitavanju strane: da li dolazimo "unazad"?
const RETURNING = (() => {
  const flagAt = Number(store.get(FLAG));
  store.del(FLAG);
  const fromFlag = flagAt && Date.now() - flagAt < FLAG_TTL_MS;
  let fromHistory = false;
  try { fromHistory = performance.getEntriesByType("navigation")[0]?.type === "back_forward"; } catch { /* stariji pregledači */ }
  return !!(fromFlag || fromHistory);
})();

export const isReturning = () => RETURNING;

export function saveView(page, data) {
  store.set(KEY + page, JSON.stringify(data));
}

// Sačuvano stanje strane — samo ako se korisnik vraća; inače se staro stanje briše.
export function loadView(page) {
  if (!RETURNING) { store.del(KEY + page); return null; }
  try { return JSON.parse(store.get(KEY + page) || "null"); } catch { return null; }
}

// Pozovi funkciju pri svakom napuštanju strane (i kad se kartica sakrije, npr. na telefonu).
export function saveOnLeave(fn) {
  window.addEventListener("pagehide", fn);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") fn(); });
}

export const dashboardFor = (role) => (role === "admin" ? "./admin-dashboard.html"
  : role === "narucilac" ? "./narucilac-dashboard.html"
    : role === "master_admin" ? "./master-admin.html" : "./isporucilac-dashboard.html");

function cameFromThisApp() {
  try { return !!document.referrer && new URL(document.referrer).origin === location.origin && history.length > 1; }
  catch { return false; }
}

// Nazad na prethodni ekran; ako strana nije otvorena iz aplikacije (QR kod, obaveštenje) — na tablu uloge.
export function goBack(role) {
  store.set(FLAG, String(Date.now()));
  if (cameFromThisApp()) history.back();
  else location.href = dashboardFor(role);
}

export function bindBackButton(btn, role) {
  btn?.addEventListener("click", () => goBack(role));
}

// Skrol kontejner aplikacije (main.content ima sopstveni skrol, ne prozor)
export const scroller = () => document.querySelector("main.content") || document.scrollingElement;
