import { flowBtnHtml, openFlowModal } from "./order-timeline.js";
import { loadView, saveView, saveOnLeave, scroller } from "./back-nav.js";
import { requireAuth } from "./auth.js";
import { renderNav } from "./nav.js";
import { loadLang, t, currentLang, localeFor } from "./i18n.js";
import {
  listenOrdersSince, listenOpenOrdersBy, listenRecentClosedBy, listenAwaitingInvoiceBy,
  getOrdersPageBy, countOrdersBy, searchOrdersByNumberPrefix, getAverageProcessingMs, getAllOrdersBy,
} from "./orders.js";
import { attachOrderItemsPopover, itemsInfoBtnHtml } from "./order-items-popover.js";
import { isLate, allViewList, compareByCreatedDesc, toMillis, orderNumberPrefix, parseCriteria, matchesSearch, PAGE_SIZE, CLOSED_LIVE_HOURS, SEARCH_CACHE_MS } from "./dash-logic.js";
import { isAwaitingInvoice } from "./invoice-logic.js";
import { formatDate, escapeHtml, badgeClassForStatus, statusLabel, ROLES, roleLabel, debounce, toast } from "./utils.js";

await loadLang();

// Lista narudžbina (isti model kao na tablama naručioca/isporučioca):
//  • otvorene (uživo) + zatvorene u poslednja 2 dana (uživo) → kartice, tačne i kad firma ima više od 200 narudžbina
//  • cela istorija po datumu kreiranja u turama po 30 ("Učitaj još")
//  • ukupan broj narudžbina firme iz baze (Y u "Prikazano X od Y")
const D = {
  open: [], today: [], invoice: [], pages: [], cursor: null, exhausted: false, loadingPage: false, gotPage: false,
  gotOpen: false, gotToday: false, total: null, totalLoading: false, openSig: null,
  visible: PAGE_SIZE, list: [], pageCount: 0, wantPages: 0, pendingScroll: null, lastId: null,
  searchResults: [], searchLoading: false, searchCapped: false, searchSeq: 0, // pretraga cele istorije (isto kao na tablama naručioca/isporučioca)
  searchCache: null, searchCacheAt: 0, searchInflight: null,
  avgMs: null, // prosečno vreme obrade svih narudžbina (agregacija u bazi)
};
let chartOrders = []; // narudžbine iz poslednjih 14 dana (poseban upit — tačne brojke i kad ih ima više od 200)
let gotChart = false;
let activeDay = null; // null | "YYYY-MM-DD" — izabran stubić na grafikonu (narudžbine kreirane tog dana)
let activeFilter = null; // null (bez filtera) | "active" | "late" | "in_purchase" | "finished_today"
let searchTerm = "";

// Definicije filtera — ISTA logika koja se koristi i za brojanje na karticama,
// da broj na kartici uvek odgovara broju redova kad se ta kartica filtrira.
const FILTERS = {
  active: { labelKey: "active_orders", predicate: (o) => !["zatvorena", "odbijena"].includes(o.status) },
  late: {
    labelKey: "late",
    predicate: (o) => isLate(o, Date.now()), // isto pravilo kao na tablama naručioca/isporučioca (hitno 2h, standardno 24h od dodele)
  },
  in_purchase: { labelKey: "in_purchase", predicate: (o) => o.status === "u_nabavci" },
  awaiting_invoice: { labelKey: "dash_awaiting_invoice", predicate: (o) => isAwaitingInvoice(o) }, // zatvorene narudžbine bez (potpunog) računa
  finished_today: {
    labelKey: "finished_today",
    predicate: (o) => o.status === "zatvorena" && (o.closedAt || o.updatedAt)?.toDate?.().toDateString() === new Date().toDateString(),
  },
};

const byId = (...lists) => { const m = new Map(); lists.forEach((l) => l.forEach((o) => m.set(o.id, o))); return m; };
const base = () => Array.from(byId(D.invoice, D.today, D.open).values());       // za kartice i filtere
const liveMap = () => byId(D.pages, D.invoice, D.today, D.open);                  // novije verzije pobeđuju
const inAllMode = () => !searchTerm && !activeFilter && !activeDay;
const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const createdDayKey = (o) => { const d = o.createdAt?.toDate?.(); return d ? dayKey(d) : null; };
const floorMs = () => (D.exhausted ? -Infinity : (toMillis(D.cursor?.data?.().createdAt) ?? Infinity));

function getPool() {
  if (searchTerm) {
    const live = liveMap();
    return D.searchResults.map((o) => live.get(o.id) || o).sort(compareByCreatedDesc);
  }
  if (activeDay) { // isti skup narudžbina koji grafikon broji za taj dan (uživo)
    const live = liveMap();
    return chartOrders.filter((o) => createdDayKey(o) === activeDay).map((o) => live.get(o.id) || o).sort(compareByCreatedDesc);
  }
  if (activeFilter) return base().filter(FILTERS[activeFilter].predicate).sort(compareByCreatedDesc);
  return allViewList(Array.from(liveMap().values()), { floorMs: floorMs(), compare: () => () => 0 });
}

const VIEW_KEY = "dash:admin";
function saveView_() {
  if (!D.gotOpen) return;
  saveView(VIEW_KEY, {
    filter: activeFilter, day: activeDay, search: searchTerm, visible: D.visible, pageCount: D.pageCount,
    top: scroller()?.scrollTop || 0, lastId: D.lastId,
  });
}
function tryRestoreScroll() {
  const ps = D.pendingScroll;
  if (!ps) return;
  const all = inAllMode();
  const ready = D.gotOpen && D.gotToday && !(searchTerm && D.searchLoading) && !(activeDay && !gotChart)
    && (!all || (D.gotPage && (D.pageCount >= D.wantPages || D.exhausted)));
  if (!ready) return;
  D.pendingScroll = null;
  const row = ps.id ? document.querySelector(`#orders-body tr[data-id="${CSS.escape(ps.id)}"]`) : null;
  if (row) row.scrollIntoView({ block: "center" });
  else if (scroller()) scroller().scrollTop = ps.top || 0;
}

let adminCompanyId = null; // postavlja se pri prijavi; koristi ga balon sa artiklima
let loadPage = () => {}, loadTotal = () => {}, loadAvg = () => {}, runSearch = () => {}; // dodeljuju se kad se korisnik prijavi

requireAuth([ROLES.ADMIN], (user, profile) => {
  const companyId = profile.companyId;
  adminCompanyId = companyId;
  renderNav({ companyId, uid: user.uid, profile });
  document.getElementById("company-name-eyebrow").textContent = roleLabel("admin");

  loadPage = async () => {
    if (D.loadingPage || D.exhausted) return;
    D.loadingPage = true; renderPager();
    try {
      const res = await getOrdersPageBy(companyId, null, null, D.cursor, PAGE_SIZE);
      D.pages = D.pages.concat(res.orders);
      D.cursor = res.cursor || D.cursor;
      D.exhausted = !res.hasMore;
      D.pageCount += 1;
    } catch (err) {
      console.error(err);
      toast(t("dash_load_error"), "error");
    } finally {
      D.gotPage = true; D.loadingPage = false;
      refresh();
      // Povratak na tablu: dovuci isti broj tura koji je bio učitan pre odlaska
      if (D.wantPages > D.pageCount && !D.exhausted && inAllMode()) loadPage();
    }
  };
  loadTotal = async () => {
    if (D.totalLoading) return;
    D.totalLoading = true;
    try { D.total = await countOrdersBy(companyId, null, null); }
    catch (err) { console.error("Brojanje narudžbina:", err); }
    finally { D.totalLoading = false; renderPager(); renderMetrics(); }
  };
  loadAvg = async () => {
    try { D.avgMs = await getAverageProcessingMs(companyId); }
    catch (err) { console.error("Prosečno vreme obrade:", err); }
    renderMetrics();
  };
  // Pretraga: broj, artikal, osoba, dobavljač i lokacija isporuke (isto polje "searchText" kao na tablama
  // naručioca i isporučioca). Istorija (do 5000 najnovijih) se čita jednom i pamti 5 min, pa dalje kucanje
  // ne pravi nova čitanja; istovremena pretraga deli isto čitanje.
  const loadHistory = () => {
    if (D.searchCache && Date.now() - D.searchCacheAt <= SEARCH_CACHE_MS) return Promise.resolve(D.searchCache);
    if (!D.searchInflight) {
      D.searchInflight = getAllOrdersBy(companyId, null, null)
        .then(({ orders, capped }) => { D.searchCache = orders; D.searchCapped = capped; D.searchCacheAt = Date.now(); return orders; })
        .finally(() => { D.searchInflight = null; });
    }
    return D.searchInflight;
  };
  runSearch = async () => {
    const seq = ++D.searchSeq;
    const crit = parseCriteria({ text: searchTerm });
    if (!crit.active) { D.searchLoading = false; D.searchResults = []; refresh(); return; }
    const needsLoad = !D.searchCache || Date.now() - D.searchCacheAt > SEARCH_CACHE_MS;
    if (needsLoad) { D.searchLoading = true; refresh(); }
    try {
      const history = await loadHistory();
      if (seq !== D.searchSeq) return; // u međuvremenu je pokrenuta novija pretraga
      const results = history.filter((o) => matchesSearch(o, crit));
      // Firma ima više od 5000 narudžbina: starije se i dalje nalaze po početku broja (direktno u bazi, bez granice)
      if (D.searchCapped && crit.tokens.length === 1) {
        const { orders } = await searchOrdersByNumberPrefix(companyId, orderNumberPrefix(searchTerm));
        if (seq !== D.searchSeq) return;
        const have = new Set(results.map((o) => o.id));
        orders.forEach((o) => { if (!have.has(o.id)) results.push(o); });
      }
      D.searchResults = results.sort(compareByCreatedDesc);
    } catch (err) {
      if (seq !== D.searchSeq) return;
      console.error(err);
      D.searchResults = [];
      toast(t("dash_load_error"), "error");
    }
    D.searchLoading = false;
    D.visible = PAGE_SIZE;
    refresh();
  };

  // Povratak sa narudžbine: vrati filter, pretragu, izabrani dan, broj učitanih redova i skrol
  const saved = loadView(VIEW_KEY);
  if (saved) {
    if (saved.filter && FILTERS[saved.filter]) activeFilter = saved.filter;
    activeDay = saved.day || null;
    searchTerm = saved.search || "";
    document.getElementById("order-search").value = searchTerm;
    D.visible = saved.visible || PAGE_SIZE;
    D.wantPages = saved.pageCount || 0;
    D.pendingScroll = { id: saved.lastId, top: saved.top };
  }
  saveOnLeave(saveView_);

  const onError = (err) => { console.error("Admin tabla — greška pri čitanju narudžbina:", err); toast(t("dash_load_error"), "error"); };
  listenOpenOrdersBy(companyId, null, null, (orders) => {
    const sig = orders.map((o) => o.id).sort().join(",");
    if (D.gotOpen && sig !== D.openSig && D.total != null) loadTotal(); // nova/obrisana narudžbina menja ukupan broj
    D.openSig = sig; D.open = orders; D.gotOpen = true;
    refresh();
  }, onError);
  listenRecentClosedBy(companyId, null, null, new Date(Date.now() - CLOSED_LIVE_HOURS * 3600000), (orders) => {
    D.today = orders; D.gotToday = true;
    loadAvg(); // zatvaranje (i upis vremena obrade) menja prosek
    refresh();
  }, onError);
  listenAwaitingInvoiceBy(companyId, null, null, (orders) => { D.invoice = orders; refresh(); }, onError);
  loadPage();
  loadTotal();
  if (searchTerm) runSearch();

  const chartSince = new Date();
  chartSince.setDate(chartSince.getDate() - 13);
  chartSince.setHours(0, 0, 0, 0);
  listenOrdersSince(companyId, chartSince, (orders) => {
    chartOrders = orders;
    gotChart = true;
    renderChart(chartOrders);
    if (activeDay) refresh(); // lista izabranog dana prati promene uživo
  }, (err) => console.error("Grafikon narudžbina:", err));

  // Kašnjenje zavisi od vremena — preračunaj brojke svakog minuta (bez čitanja iz baze)
  setInterval(() => {
    if (document.hidden || !D.gotOpen) return;
    refresh();
    renderChart(chartOrders); // pomera prozor od 14 dana posle ponoći
  }, 60000);
});


function refresh() {
  renderStats();
  renderFilterChip();
  renderOrdersTable();
  renderPager();
  renderMetrics();
}

document.getElementById("order-search").addEventListener("input", debounce((e) => {
  searchTerm = e.target.value.trim().toLowerCase();
  D.visible = PAGE_SIZE;
  if (searchTerm) { activeFilter = null; activeDay = null; renderChart(chartOrders); } // pretraga ide preko cele istorije, pa se ne meša sa karticom ni sa stubićem
  runSearch();
}, 250));

function selectFilter(key) {
  activeFilter = activeFilter === key ? null : key; // drugi klik na istu karticu ukida filter
  if (activeFilter && activeDay) { activeDay = null; renderChart(chartOrders); } // kartica i stubić se ne mešaju
  D.visible = PAGE_SIZE;
  if (activeFilter && searchTerm) { // kartica ima prednost: briše se pretraga
    searchTerm = ""; document.getElementById("order-search").value = ""; D.searchSeq++; D.searchLoading = false;
  }
  refresh();
}

// Klik na stubić grafikona: prikaži narudžbine kreirane tog dana; drugi klik na isti stubić ukida filter.
function selectDay(key) {
  activeDay = activeDay === key ? null : key;
  D.visible = PAGE_SIZE;
  if (activeDay) {
    activeFilter = null;
    if (searchTerm) { searchTerm = ""; document.getElementById("order-search").value = ""; D.searchSeq++; D.searchLoading = false; }
  }
  renderChart(chartOrders);
  refresh();
  if (activeDay) document.getElementById("orders-body")?.closest(".panel")?.scrollIntoView({ behavior: "smooth", block: "start" });
}

function renderFilterChip() {
  const host = document.getElementById("filter-chip");
  if (activeDay) {
    const [y, m, d] = activeDay.split("-");
    host.innerHTML = `
      <span class="muted" style="font-size:13px;">${t("showing_filter_label")}: <strong>${t("orders_on_day", { date: `${d}.${m}.${y}.` })}</strong></span>
      <button type="button" class="btn btn-sm btn-ghost" id="reset-filter-btn">${t("show_all_orders_btn")}</button>
    `;
    document.getElementById("reset-filter-btn").addEventListener("click", () => selectDay(activeDay));
    return;
  }
  if (!activeFilter) { host.innerHTML = ""; return; }
  host.innerHTML = `
    <span class="muted" style="font-size:13px;">${t("showing_filter_label")}: <strong>${t(FILTERS[activeFilter].labelKey)}</strong></span>
    <button type="button" class="btn btn-sm btn-ghost" id="reset-filter-btn">${t("show_all_orders_btn")}</button>
  `;
  document.getElementById("reset-filter-btn").addEventListener("click", () => selectFilter(activeFilter));
}

function renderStats() {
  const orders = base(); // otvorene + danas zatvorene (uživo) — tačno bez obzira na broj narudžbina u firmi
  const active = orders.filter((o) => !["zatvorena", "odbijena"].includes(o.status)).length;
  const inPurchase = orders.filter((o) => o.status === "u_nabavci").length;
  const today = new Date().toDateString();
  const finishedToday = orders.filter((o) => o.status === "zatvorena" && (o.closedAt || o.updatedAt)?.toDate?.().toDateString() === today).length;
  const late = orders.filter((o) => isLate(o, Date.now())).length;
  const awaitingInvoice = orders.filter(isAwaitingInvoice).length;

  const cardCls = (key) => `stat-card${activeFilter === key ? " active" : ""}`;
  document.getElementById("stat-cards").innerHTML = `
    <div class="${cardCls("active")}" data-filter="active" role="button" tabindex="0"><div class="stat-label" data-i18n="active_orders">Aktivne narudžbine</div><div class="stat-value">${active}</div></div>
    <div class="${cardCls("late")} red" data-filter="late" role="button" tabindex="0"><div class="stat-label" data-i18n="late">Kasne</div><div class="stat-value">${late}</div></div>
    <div class="${cardCls("in_purchase")} amber" data-filter="in_purchase" role="button" tabindex="0"><div class="stat-label" data-i18n="in_purchase">U nabavci</div><div class="stat-value">${inPurchase}</div></div>
    <div class="${cardCls("finished_today")} teal" data-filter="finished_today" role="button" tabindex="0"><div class="stat-label" data-i18n="finished_today">Danas završeno</div><div class="stat-value">${finishedToday}</div></div>
    <div class="${cardCls("awaiting_invoice")} amber" data-filter="awaiting_invoice" role="button" tabindex="0"><div class="stat-label" data-i18n="dash_awaiting_invoice">Čeka račun</div><div class="stat-value">${awaitingInvoice}</div></div>
  `;
  document.getElementById("stat-cards").querySelectorAll("[data-filter]").forEach((card) => {
    card.addEventListener("click", () => selectFilter(card.dataset.filter));
    card.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); selectFilter(card.dataset.filter); } });
  });
}

function renderChart(orders) {
  const days = [...Array(14)].map((_, i) => {
    const d = new Date(); d.setDate(d.getDate() - (13 - i));
    return d;
  });
  const counts = days.map((d) => orders.filter((o) => createdDayKey(o) === dayKey(d)).length);
  const max = Math.max(1, ...counts);
  const host = document.getElementById("chart-orders");
  host.innerHTML = days.map((d, i) => {
    const key = dayKey(d);
    const clickable = counts[i] > 0; // prazan dan nema šta da prikaže
    const selected = activeDay === key;
    const dim = activeDay && !selected ? "opacity:.45;" : "";
    return `
    <div ${clickable ? `data-day="${key}" role="button" tabindex="0" aria-pressed="${selected}"` : ""} title="${d.toLocaleDateString(localeFor(currentLang))}: ${counts[i]}" style="flex:1;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;height:100%;${clickable ? "cursor:pointer;" : ""}${dim}">
      <span style="font-size:10px;font-weight:700;color:var(--color-text);margin-bottom:3px;">${counts[i] || ""}</span>
      <div style="width:70%;background:var(--color-primary);border-radius:4px 4px 0 0;height:${(counts[i] / max) * 85}%;min-height:${counts[i] ? 4 : 2}px;${selected ? "outline:2px solid var(--color-text);outline-offset:1px;" : ""}"></div>
      <span style="font-size:10px;color:var(--color-text-muted);margin-top:4px;${selected ? "font-weight:700;color:var(--color-text);" : ""}">${String(d.getDate()).padStart(2, "0")}.${String(d.getMonth() + 1).padStart(2, "0")}.</span>
    </div>`;
  }).join("");
}

// Jedan slušalac na grafikonu (delegacija) — preživljava ponovno iscrtavanje.
{
  const host = document.getElementById("chart-orders");
  host.addEventListener("click", (e) => { const col = e.target.closest("[data-day]"); if (col) selectDay(col.dataset.day); });
  host.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const col = e.target.closest("[data-day]");
    if (col) { e.preventDefault(); selectDay(col.dataset.day); }
  });
}

// Tačne vrednosti za celu firmu (ne za poslednjih 200 narudžbina):
//  • prosečno vreme obrade — agregacija u bazi nad svim zatvorenim narudžbinama (polje processingMs)
//  • uspešnost — reklamacije (trenutno otvorene, uživo) u odnosu na ukupan broj narudžbina iz baze
function renderMetrics() {
  document.getElementById("avg-processing-time").textContent = D.avgMs == null ? "—" : `${(D.avgMs / 3600000).toFixed(1)} h`;
  if (D.total == null || !D.gotOpen) { document.getElementById("success-rate").textContent = "—"; return; }
  const claims = D.open.filter((o) => o.status === "reklamacija").length;
  const rate = D.total ? (100 - (claims / D.total) * 100).toFixed(0) : 100;
  document.getElementById("success-rate").textContent = t("success_rate_text", { rate, claims });
}

function renderOrdersTable() {
  const body = document.getElementById("orders-body");
  attachOrderItemsPopover(body, { companyId: adminCompanyId, getOrder: (id) => D.list.find((o) => o.id === id) });
  D.list = getPool();
  if (!D.gotOpen || !D.gotToday || (inAllMode() && !D.gotPage) || (activeDay && !gotChart) || (searchTerm && D.searchLoading)) {
    body.innerHTML = `<tr class="empty-row"><td colspan="8">${t(searchTerm && D.searchLoading ? "dash_search_loading" : "loading_ellipsis")}</td></tr>`;
    return;
  }
  const orders = inAllMode() ? D.list : D.list.slice(0, D.visible); // u prikazu "sve" ture dolaze iz baze
  if (!orders.length) {
    const msg = activeFilter || activeDay || searchTerm ? t("no_orders_for_filter") : t("no_orders");
    body.innerHTML = `<tr class="empty-row"><td colspan="8">${msg}</td></tr>`;
    return;
  }
  body.innerHTML = orders.map((o) => `
    <tr class="row-link" data-id="${escapeHtml(o.id)}">
      <td class="mono">${escapeHtml(o.orderNumber)}${itemsInfoBtnHtml()}</td>
      <td>${escapeHtml(o.createdByName || "—")}</td>
      <td>${escapeHtml(o.assignedToName || "—")}</td>
      <td>${o.priority === "hitno" ? `<span class="badge badge-urgent">${t("urgent")}</span>` : `<span class="badge badge-gray">${t("standard")}</span>`}</td>
      <td><span class="badge ${badgeClassForStatus(o.status)}">${statusLabel(o.status)}</span>${isAwaitingInvoice(o) ? `<span class="badge badge-amber" title="${escapeHtml(t("awaiting_invoice_hint"))}">${t("awaiting_invoice_badge")}</span>` : ""}</td>
      <td>${formatDate(o.createdAt)}</td>
      <td>${o.status === "zatvorena" && (o.closedAt || o.updatedAt) ? formatDate(o.closedAt || o.updatedAt) : t("not_closed_yet")}</td>
      <td class="flow-col">${flowBtnHtml(o.id)}</td>
    </tr>
  `).join("");

  body.querySelectorAll(".row-link").forEach((row) => {
    row.addEventListener("click", (e) => {
      if (e.target.closest("[data-items-btn]")) return;
      const fb = e.target.closest("[data-flow]");
      if (fb) { const fo = D.list.find((o) => o.id === fb.dataset.flow); if (fo) openFlowModal(adminCompanyId, fo); return; }
      D.lastId = row.dataset.id; saveView_();
      window.location.href = `./order-detail.html?order=${row.dataset.id}`; });
  });
}

// "Prikazano X od Y": bez filtera Y je ukupan broj narudžbina firme (iz baze); sa karticom ili
// pretragom Y je broj narudžbina koje tom kriterijumu odgovaraju.
function renderPager() {
  tryRestoreScroll();
  const host = document.getElementById("pager");
  const all = inAllMode();
  const inList = D.list.length;
  const shown = all ? inList : Math.min(D.visible, inList);
  const total = all ? Math.max(D.total ?? 0, inList) : inList;
  const canMore = all ? !D.exhausted : D.visible < inList;
  const loading = !D.gotOpen || !D.gotToday || (all && !D.gotPage) || (activeDay && !gotChart) || (searchTerm && D.searchLoading);
  if (loading || (!total && !canMore)) { host.innerHTML = ""; return; }
  const totalText = all && D.total == null ? "…" : total;
  const capped = searchTerm && D.searchCapped ? ` <span class="muted">${t("dash_search_capped_admin")}</span>` : "";
  host.innerHTML = `
    <span class="muted pager-count">${t("dash_showing_count", { shown, total: totalText })}</span>${capped}
    ${canMore ? `<button type="button" class="btn btn-sm btn-outline" id="load-more-btn" ${D.loadingPage ? "disabled" : ""}>${D.loadingPage ? t("loading_ellipsis") : t("dash_load_more")}</button>` : ""}`;
  document.getElementById("load-more-btn")?.addEventListener("click", () => {
    if (all) loadPage(); else { D.visible += PAGE_SIZE; renderOrdersTable(); renderPager(); }
  });
}
