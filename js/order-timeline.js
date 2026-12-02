// ============================================================================
// TOK NARUDŽBINE — datum i vreme svakog koraka (kreirana → ... → zatvorena) i trajanje između koraka.
// Vremena se čitaju sa same narudžbine (createdAt, assignedAt, acceptedAt, purchaseFinishedAt,
// deliveryStartedAt, deliveredAt, closedAt). Za starije narudžbine bez tih polja vremena se
// izvode iz nabavki i lokacija isporuke (resolveFlowTimes); takva se označavaju kao približna.
// "Prihvaćena" i "prebačena u nabavku" su jedan klik, pa imaju jedno vreme (acceptedAt).
// ============================================================================
import { t } from "./i18n.js";
import { escapeHtml, formatDate, statusLabel } from "./utils.js";
import { getOrderPurchases, getOrderDeliveryLocations } from "./orders.js";

export const toMs = (ts) => (ts ? (ts.toMillis ? ts.toMillis() : ts.toDate ? ts.toDate().getTime() : new Date(ts).getTime()) : null);

const DELIVERED_OR_LATER = ["isporucena", "potvrdjen_prijem", "reklamacija", "zatvorena"];

// Dopuna vremena iz podkolekcija kad ih narudžbina nema (stare narudžbine). Vraća { acceptedAt, purchaseFinishedAt, deliveryStartedAt, deliveredAt } u ms + approx.
export function resolveFlowTimes(order, { purchases = [], locations = [] } = {}) {
  const approx = {};
  const own = (f) => toMs(order[f]);
  const times = locations.map((l) => toMs(l.deliveredAt)).filter(Boolean);
  const out = {
    acceptedAt: own("acceptedAt"), purchaseFinishedAt: own("purchaseFinishedAt"),
    deliveryStartedAt: own("deliveryStartedAt"), deliveredAt: own("deliveredAt"),
  };
  if (!out.acceptedAt && purchases.length) {
    const st = purchases.map((p) => toMs(p.startedAt)).filter(Boolean);
    if (st.length) { out.acceptedAt = Math.min(...st); approx.acceptedAt = true; }
  }
  if (!out.purchaseFinishedAt && purchases.length && purchases.every((p) => p.finishedAt)) {
    out.purchaseFinishedAt = Math.max(...purchases.map((p) => toMs(p.finishedAt))); approx.purchaseFinishedAt = true;
  }
  if (!out.deliveryStartedAt && times.length) { out.deliveryStartedAt = Math.min(...times); approx.deliveryStartedAt = true; }
  if (!out.deliveredAt && DELIVERED_OR_LATER.includes(order.status) && locations.length && locations.every((l) => l.deliveredAt)) {
    out.deliveredAt = Math.max(...times); approx.deliveredAt = true;
  }
  return { ...out, approx };
}

export function fmtDuration(ms) {
  if (ms == null || ms < 0) return "—";
  const min = Math.round(ms / 60000);
  if (min < 1) return `< 1 ${t("flow_dur_min")}`;
  const d = Math.floor(min / 1440), h = Math.floor((min % 1440) / 60), m = min % 60;
  const parts = [];
  if (d) parts.push(`${d} ${t("flow_dur_d")}`);
  if (h) parts.push(`${h} ${t("flow_dur_h")}`);
  if (m && !d) parts.push(`${m} ${t("flow_dur_min")}`);
  return parts.join(" ");
}

// Koraci toka; svaki ima ms (ili null ako nije dostignut), approx i trajanje od prethodnog dostignutog koraka.
export function buildFlow(order, extras = {}) {
  const r = resolveFlowTimes(order, extras);
  const rejected = order.status === "odbijena";
  const defs = [
    ["created", "flow_created", toMs(order.createdAt), false],
    ["assigned", "flow_assigned", toMs(order.assignedAt), false],
    ["accepted", "flow_accepted", r.acceptedAt, !!r.approx.acceptedAt],
    ["purchaseDone", "flow_purchase_done", r.purchaseFinishedAt, !!r.approx.purchaseFinishedAt],
    ["deliveryStarted", "flow_delivery_started", r.deliveryStartedAt, !!r.approx.deliveryStartedAt],
    ["delivered", "flow_delivered", r.deliveredAt, !!r.approx.deliveredAt],
    rejected
      ? ["rejected", "flow_rejected", toMs(order.closedAt), false]
      : ["closed", "flow_closed", order.status === "zatvorena" ? toMs(order.closedAt || order.confirmedAt || order.updatedAt) : null, false],
  ];
  let prev = null;
  const steps = defs.map(([key, labelKey, ms, approx]) => {
    const step = { key, label: t(labelKey), ms, approx, delta: ms && prev != null ? ms - prev : null };
    if (ms) prev = ms;
    return step;
  });
  const first = steps[0].ms, last = [...steps].reverse().find((s) => s.ms);
  return { steps, totalMs: first && last && last.ms ? last.ms - first : null };
}

export function flowHtml(order, extras = {}) {
  const { steps, totalMs } = buildFlow(order, extras);
  const rows = steps.map((s) => `
    <li class="flow-step ${s.ms ? "done" : "todo"}">
      <span class="flow-dot"></span>
      <div class="flow-body">
        <div class="flow-label">${escapeHtml(s.label)}</div>
        <div class="flow-time">${s.ms ? `${formatDate(new Date(s.ms))}${s.approx ? ` <span class="muted" title="${escapeHtml(t("flow_approx_hint"))}">~</span>` : ""}` : "—"}</div>
      </div>
      <div class="flow-delta">${s.delta != null ? `+ ${escapeHtml(fmtDuration(s.delta))}` : ""}</div>
    </li>`).join("");
  return `
    <div class="flow-current muted">${t("status")}: <strong>${escapeHtml(statusLabel(order.status))}</strong></div>
    <ol class="flow-list">${rows}</ol>
    ${totalMs != null ? `<div class="flow-total">${t("flow_total")}: <strong>${escapeHtml(fmtDuration(totalMs))}</strong></div>` : ""}`;
}

// Ekran (prozor) sa tokom jedne narudžbine; podkolekcije se čitaju tek pri otvaranju.
export async function openFlowModal(companyId, order) {
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal-card">
      <div class="modal-head"><h2>${t("flow_title")} — <span class="mono">${escapeHtml(order.orderNumber || "")}</span></h2><button type="button" class="icon-btn" data-close>✕</button></div>
      <div data-body class="muted">${t("loading_ellipsis")}</div>
    </div>`;
  const close = () => { overlay.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  overlay.addEventListener("click", (e) => { if (e.target === overlay || e.target.closest("[data-close]")) close(); });
  document.addEventListener("keydown", onKey);
  document.body.appendChild(overlay);
  let extras = {};
  try {
    const [purchases, locations] = await Promise.all([getOrderPurchases(companyId, order.id), getOrderDeliveryLocations(companyId, order.id)]);
    extras = { purchases, locations };
  } catch (e) { console.error("Tok narudžbine — čitanje nabavki/lokacija:", e); }
  overlay.querySelector("[data-body]").outerHTML = `<div>${flowHtml(order, extras)}</div>`;
}

export const flowBtnHtml = (id) => `<button type="button" class="btn btn-sm btn-outline flow-btn" data-flow="${escapeHtml(id)}" title="${escapeHtml(t("flow_title"))}">🕒</button>`;
