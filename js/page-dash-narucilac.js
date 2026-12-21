import { itemsInfoBtnHtml } from "./order-items-popover.js";
import { requireAuth } from "./auth.js";
import { renderNav } from "./nav.js";
import { loadLang, t } from "./i18n.js";
import {
  getOrderItems, getOrderDeliveryLocations, getOrderPurchases,
  confirmReceiptFull, repeatOrderAfterRejection,
} from "./orders.js";
import { getCompanySettings } from "./settings.js";
import { generateOrderPdf } from "./order-print.js";
import { visibleUids } from "./visibility.js";
import { openRoutePlanner } from "./route-planner.js";
import { formatDate, escapeHtml, ROLES, toast } from "./utils.js";
import { compareNarucilac, isAttentionNarucilac, hasPendingClaims } from "./dash-logic.js";
import {
  createDashboard, statusCellHtml, priorityCellHtml, closedCellHtml,
} from "./dash-common.js";

await loadLang();

// Kontrolna tabla naručioca — sva logika (kartice, kasne, paginacija, pretraga)
// je u dash-common.js; ovde su samo kolone i akcije specifične za naručioca.
requireAuth([ROLES.NARUCILAC], async (user, profile) => {
  const companyId = profile.companyId;
  renderNav({ companyId, uid: user.uid, profile });
  const actor = { actorUid: user.uid, actorName: profile.name };

  const visible = visibleUids(await getCompanySettings(companyId), user.uid);
  const canSwitch = !visible || visible.length > 1;
  let showAll = false;
  try { showAll = canSwitch && sessionStorage.getItem("dashScope") === "all"; } catch {}
  if (canSwitch) {
    // Naslov: [Moje | Sve ▾] narudžbine — meni istim fontom kao naslov.
    const h2 = document.querySelector('h2[data-i18n="my_orders"]');
    h2.removeAttribute("data-i18n");
    h2.innerHTML = `<select id="scope-select" style="font:inherit;color:inherit;width:auto;display:inline-block;margin:0 8px 0 0;padding:4px 36px 4px 12px;">
      <option value="own" data-i18n="vis_view_own">${t("vis_view_own")}</option>
      <option value="all" data-i18n="vis_view_all">${t("vis_view_all")}</option></select><span data-i18n="vis_orders_word">${t("vis_orders_word")}</span>`;
    const sel = h2.querySelector("select");
    sel.value = showAll ? "all" : "own";
    sel.addEventListener("change", () => { try { sessionStorage.setItem("dashScope", sel.value); } catch {} location.reload(); });
  }

  const actionsCell = (o) => {
    const own = o.createdByUid === user.uid;
    const btns = [];
    if (own && o.status === "isporucena") {
      btns.push(`<button type="button" class="btn btn-sm btn-primary" data-action="confirm" data-id="${escapeHtml(o.id)}">${t("confirm_receipt")}</button>`);
    }
    if (own && hasPendingClaims(o)) {
      btns.push(`<a class="btn btn-sm btn-primary" href="./order-detail.html?order=${escapeHtml(o.id)}">${t("claims_review_btn")}</a>`);
    }
    if (own && o.status === "odbijena") {
      btns.push(o.repeatedAsOrderId
        ? `<a class="repeated-link" href="./order-detail.html?order=${escapeHtml(o.repeatedAsOrderId)}">${t("dash_repeated_as", { number: escapeHtml(o.repeatedAsNumber || "") })}</a>`
        : `<button type="button" class="btn btn-sm btn-amber" data-action="repeat" data-id="${escapeHtml(o.id)}">${t("dash_repeat_order")}</button>`);
    }
    btns.push(`<button type="button" class="btn btn-sm btn-outline" data-action="pdf" data-id="${escapeHtml(o.id)}" title="${t("download_order_pdf_title")}">🖨️ PDF</button>`);
    return `<div class="row-actions">${btns.join("")}</div>`;
  };

  document.getElementById("route-btn")?.addEventListener("click", () => openRoutePlanner({ companyId: profile.companyId, ownerField: "createdByUid", ownerUid: user.uid }));

  createDashboard({
    companyId,
    uid: showAll ? visible : user.uid,
    ownerField: showAll && !visible ? null : "createdByUid",
    cardKeys: ["awaiting_assign", "awaiting_confirm", "claims_waiting", "late", "in_purchase", "finished_today", "awaiting_invoice", "all"],
    allLabelKey: showAll ? "vis_all_orders" : "my_orders",
    compare: compareNarucilac,
    isAttention: isAttentionNarucilac,
    emptyKey: "no_orders_yet",
    rowClass: (o) => (o.status === "odbijena" ? "row-rejected" : ""),
    columns: [
      { headKey: "export_col_number", cls: "mono", render: (o) => `${escapeHtml(o.orderNumber)}${itemsInfoBtnHtml()}` },
      { headKey: "dash_actions", render: actionsCell },
      ...(showAll ? [{ headKey: "role_narucilac", render: (o) => escapeHtml(o.createdByName || "—") }] : []),
      { headKey: "status", render: (o, ctx) => statusCellHtml(o, { showReason: true, now: ctx.now }) },
      { headKey: "priority", render: priorityCellHtml },
      { headKey: "role_isporucilac", render: (o) => escapeHtml(o.assignedToName || "—") },
      { headKey: "created_label", render: (o) => formatDate(o.createdAt) },
      { headKey: "closed_label", render: closedCellHtml },
    ],
    actions: {
      // Brza potvrda: sva roba je primljena u celosti. Ako nešto fali, naručilac
      // otvara detalje (unos primljenih količina, prenos manjka, reklamacija).
      async confirm(o) {
        if (!confirm(t("dash_confirm_receipt_prompt", { number: o.orderNumber }))) return;
        await confirmReceiptFull(companyId, o.id, actor);
        toast(t("toast_receipt_confirmed_closed"), "success");
      },
      async repeat(o) {
        if (!confirm(t("dash_repeat_confirm", { number: o.orderNumber }))) return;
        const res = await repeatOrderAfterRejection(companyId, o.id, actor);
        toast(t("dash_repeat_done", { number: res.orderNumber }), "success");
      },
      async pdf(o, { button }) {
        const original = button.textContent;
        button.textContent = t("generating_ellipsis");
        try {
          const [items, deliveryLocations, purchases, company] = await Promise.all([
            getOrderItems(companyId, o.id), getOrderDeliveryLocations(companyId, o.id),
            getOrderPurchases(companyId, o.id), getCompanySettings(companyId),
          ]);
          await generateOrderPdf({ company, order: o, items, purchases, deliveryLocations, companyId });
        } catch (err) {
          console.error(err);
          toast(t("toast_pdf_generate_error"), "error");
        } finally {
          button.textContent = original;
        }
      },
    },
  }).start();
});
