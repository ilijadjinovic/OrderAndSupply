// ============================================================================
// NARUDŽBINE (Orders + OrderItems) — Poglavlje 3, 4, 5
// ============================================================================
import {
  db, collection, doc, addDoc, updateDoc, deleteDoc, getDoc, getDocs, onSnapshot,
  orderBy, where, query, limit, serverTimestamp, writeBatch, increment,
  runTransaction, storage, ref, deleteObject, startAfter, Timestamp, getCountFromServer, getAggregateFromServer, average,
} from "./firebase-init.js";
import { ORDER_STATUS, DELIVERY_LOCATION_STATUS, statusLabel, uid } from "./utils.js";
import { OPEN_STATUSES, SEARCH_CAP, buildSearchFields, toMillis } from "./dash-logic.js";
import { recalcInvoiceState } from "./invoices.js";
import { logAudit } from "./audit.js";
import { createNotification, NOTIF_EVENTS } from "./notifications.js";
import { getIsporucioci } from "./users.js";

const ordersCol = (companyId) => collection(db, "companies", companyId, "orders");
const itemsCol = (companyId, orderId) => collection(db, "companies", companyId, "orders", orderId, "items");
const deliveryLocCol = (companyId, orderId) => collection(db, "companies", companyId, "orders", orderId, "deliveryLocations");
const purchasesCol = (companyId, orderId) => collection(db, "companies", companyId, "orders", orderId, "purchases");

// Statusi koji se računaju kao "aktivna" narudžbina kod brojanja opterećenja isporučioca
const ACTIVE_DELIVERY_STATUSES = [
  ORDER_STATUS.CEKA_PRIHVATANJE, ORDER_STATUS.PRIHVACENA, ORDER_STATUS.U_NABAVCI,
  ORDER_STATUS.ZAVRSENA_NABAVKA, ORDER_STATUS.U_ISPORUCI, ORDER_STATUS.ISPORUCENA,
];

// Bira isporučioca sa najmanje trenutno aktivnih (nezavršenih) narudžbina — Poglavlje 4.2 "automatski"
async function pickAvailableIsporucilac(companyId) {
  const isporucioci = await getIsporucioci(companyId);
  if (!isporucioci.length) return null;
  if (isporucioci.length === 1) return isporucioci[0];

  // Firestore ne dozvoljava dva "in" filtera u istom upitu, pa se broji preko jednog
  // upita po statusu, a raspodela po isporučiocu se radi na klijentu.
  const snap = await getDocs(query(ordersCol(companyId), where("status", "in", ACTIVE_DELIVERY_STATUSES)));
  const counts = Object.fromEntries(isporucioci.map((u) => [u.uid, 0]));
  snap.docs.forEach((d) => {
    const assignedToUid = d.data().assignedToUid;
    if (assignedToUid && assignedToUid in counts) counts[assignedToUid] += 1;
  });

  let chosen = isporucioci[0];
  for (const u of isporucioci) {
    if (counts[u.uid] < counts[chosen.uid]) chosen = u;
  }
  return chosen;
}

// Format broja narudžbenice: NAR-GGGGMMDD-RB/GG
//   GGGGMMDD = datum kreiranja (npr. 20260726)
//   RB       = redni broj narudžbenice u tekućoj godini (kreće od 1, resetuje se 1.1.)
//   GG       = poslednje dve cifre godine (npr. 26 za 2026.)
// Redni broj se čuva po firmi (companyId) i po godini u dokumentu
// companies/{companyId}/counters/orders_{godina}, a uvećava se atomski
// preko Firestore transakcije da ne bi dve istovremene narudžbine dobile isti broj.
async function getNextOrderNumber(companyId) {
  const now = new Date();
  const godina = now.getFullYear();
  const gg = String(godina).slice(-2);
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  const datum = `${godina}${mm}${dd}`;

  const counterRef = doc(db, "companies", companyId, "counters", `orders_${godina}`);

  const redniBroj = await runTransaction(db, async (transaction) => {
    const snap = await transaction.get(counterRef);
    const trenutno = snap.exists() ? (snap.data().count || 0) : 0;
    const sledeci = trenutno + 1;
    transaction.set(counterRef, { count: sledeci, godina, updatedAt: serverTimestamp() });
    return sledeci;
  });

  return `NAR-${datum}-${redniBroj}/${gg}`;
}

// items: [{supplierId, supplierName, productId, productName, code, unit, quantity, note, priority, pickupLocationId}]
// deliveryLocations: [{locationId, locationName, itemProductIds:[...]}]
// requestedByName: slobodan tekst — ko je (koja osoba/inženjer) tražio robu iz ove
// narudžbine. Odvojeno od createdByName, koji je uvek naručilac što je uneo
// narudžbinu u sistem — vidi napomenu "za koga je narudžbina" (Poglavlje 2.1).
export async function createOrder(companyId, {
  createdByUid, createdByName, priority, items, deliveryLocations, assignmentMode, recurring = null,
  requestedByName = "",
  // assignTo: { uid, name } — direktno dodeli isporučiocu (npr. kod "Ponovi narudžbinu")
  // extraFields: dodatna polja koja se upisuju na narudžbinu (npr. repeatOfOrderId)
  assignTo = null, extraFields = {},
}) {
  const orderNumber = await getNextOrderNumber(companyId);

  let status = assignmentMode === "narucilac_bira" ? ORDER_STATUS.KREIRANA : ORDER_STATUS.CEKA_PRIHVATANJE;
  let assignedToUid = null, assignedToName = null;

  if (assignmentMode === "automatski") {
    const chosen = await pickAvailableIsporucilac(companyId);
    if (chosen) {
      assignedToUid = chosen.uid;
      assignedToName = chosen.name;
    }
    // Ako nema nijednog aktivnog isporučioca u firmi, narudžbina ostaje nedodeljena
    // (status i dalje CEKA_PRIHVATANJE) i Admin je može ručno dodeliti kasnije.
  }

  if (assignTo?.uid) {
    assignedToUid = assignTo.uid;
    assignedToName = assignTo.name || null;
    status = ORDER_STATUS.CEKA_PRIHVATANJE;
  }

  const cleanRequestedBy = (requestedByName || "").trim();
  // Polja za pretragu i prikaz u tabelama (nazivi artikala, dobavljača i lokacija)
  const searchFields = buildSearchFields(
    { orderNumber, createdByName, assignedToName, requestedByName: cleanRequestedBy }, items, deliveryLocations,
  );

  const orderRef = await addDoc(ordersCol(companyId), {
    orderNumber, createdByUid, createdByName, priority,
    requestedByName: cleanRequestedBy,
    status,
    assignedToUid, assignedToName,
    // assignedAt: od ovog trenutka se računa kašnjenje (hitno 2h, standardno 24h)
    assignedAt: assignedToUid ? serverTimestamp() : null,
    supplierIds: [...new Set(items.map((i) => i.supplierId))],
    itemCount: items.length, recurring,
    invoiceStatus: "bez_racuna", invoicedTotal: 0, // faza računa: "Čeka račun" se računa tek kad je narudžbina zatvorena
    ...searchFields,
    ...extraFields,
    createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
  });

  const batch = writeBatch(db);

  // Lokacije isporuke se upisuju PRVE, u sopstvenu podkolekciju narudžbine —
  // svaki dokument dobija NOVI (Firestore-generisani) ID, različit od
  // "loc.locationId" (koji je ID iz firmine matične liste lokacija). Zato se
  // pravi mapa staro-ID -> novo-ID, pa se njome niže preslikava
  // "item.deliveryLocationId" na stvarni ID podkolekcije ove narudžbine —
  // u suprotnom bi ekran narudžbine (page-order-detail.js) upoređivao
  // item.deliveryLocationId sa ID-jevima podkolekcije koji mu ne odgovaraju,
  // pa se izabrana lokacija isporuke po artiklu ne bi prikazala kao selektovana
  // (iako je ispravno sačuvano ime i ispravno se štampa na PDF-u).
  const locationIdMap = {};
  deliveryLocations.forEach((loc) => {
    const locRef = doc(deliveryLocCol(companyId, orderRef.id));
    if (loc.locationId) locationIdMap[loc.locationId] = locRef.id;
    batch.set(locRef, { ...loc, status: "ceka", createdAt: serverTimestamp() });
  });

  items.forEach((item) => {
    const itemRef = doc(itemsCol(companyId, orderRef.id));
    const mappedDeliveryLocationId = item.deliveryLocationId && item.deliveryLocationId !== "any"
      ? (locationIdMap[item.deliveryLocationId] || item.deliveryLocationId)
      : (item.deliveryLocationId || "any");
    batch.set(itemRef, {
      ...item, deliveryLocationId: mappedDeliveryLocationId,
      purchaseStatus: "na_cekanju", purchasedQty: 0, substituteName: "",
      createdAt: serverTimestamp(),
    });
  });
  // Jedna "nabavka" (Purchase) po dobavljaču — Poglavlje 5.1
  const bySupplier = {};
  items.forEach((i) => { (bySupplier[i.supplierId] ||= { supplierId: i.supplierId, supplierName: i.supplierName, count: 0 }).count += 1; });
  Object.values(bySupplier).forEach((p) => {
    const pRef = doc(purchasesCol(companyId, orderRef.id));
    batch.set(pRef, { ...p, status: "ceka", createdAt: serverTimestamp() });
  });
  await batch.commit();

  if (assignedToUid) {
    await createNotification(companyId, {
      toUid: assignedToUid, event: NOTIF_EVENTS.NOVA_NARUDZBINA, orderId: orderRef.id,
      titleKey: "notif_new_order_title", bodyKey: "notif_new_order_auto_body",
    });
  }

  await logAudit(companyId, { action: "order_created", entity: "Orders", entityId: orderRef.id, actorUid: createdByUid, actorName: createdByName, details: orderNumber });
  return orderRef.id;
}

// Slanje narudžbine onako kako ga radi naručilac — ZAJEDNIČKO za formu "Nova narudžbina" i za
// automatski prenos manjka posle potvrde prijema. Isporučilac se određuje prema podešavanju firme
// (assignmentMode): automatski -> sistem bira, admin_bira -> čeka admina, narucilac_bira -> assignedTo.
// Ako naknadna dodela ne uspe, narudžbina ostaje u statusu "kreirana" (admin je vidi među nedodeljenima)
// — ne baca grešku, da retry ne bi napravio duplikat.
export async function submitOrder(companyId, params, { assignedTo = null, actorName = "" } = {}) {
  const orderId = await createOrder(companyId, params);
  let assignFailed = false;
  if (params.assignmentMode === "narucilac_bira" && assignedTo?.uid) {
    try {
      await assignOrder(companyId, orderId, { assignedToUid: assignedTo.uid, assignedToName: assignedTo.name, actorName: actorName || params.createdByName });
    } catch (e) { console.error("Dodela isporučioca nije uspela:", e); assignFailed = true; }
  }
  return { orderId, assignFailed };
}

export async function getOrder(companyId, orderId) {
  const snap = await getDoc(doc(db, "companies", companyId, "orders", orderId));
  return snap.exists() ? { id: snap.id, ...snap.data() } : null;
}

export function listenOrder(companyId, orderId, callback) {
  return onSnapshot(doc(db, "companies", companyId, "orders", orderId), (snap) => {
    callback(snap.exists() ? { id: snap.id, ...snap.data() } : null);
  });
}

export async function getOrderItems(companyId, orderId) {
  const snap = await getDocs(query(itemsCol(companyId, orderId), orderBy("supplierName")));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}
export function listenOrderItems(companyId, orderId, callback) {
  return onSnapshot(query(itemsCol(companyId, orderId), orderBy("supplierName")), (snap) => {
    callback(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
  });
}

export async function getOrderDeliveryLocations(companyId, orderId) {
  const snap = await getDocs(deliveryLocCol(companyId, orderId));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}
export function listenDeliveryLocations(companyId, orderId, callback) {
  return onSnapshot(deliveryLocCol(companyId, orderId), (snap) => callback(snap.docs.map((d) => ({ id: d.id, ...d.data() }))));
}

export async function getOrderPurchases(companyId, orderId) {
  const snap = await getDocs(purchasesCol(companyId, orderId));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}
export function listenOrderPurchases(companyId, orderId, callback) {
  return onSnapshot(purchasesCol(companyId, orderId), (snap) => callback(snap.docs.map((d) => ({ id: d.id, ...d.data() }))));
}

// --- Liste narudžbina po ulozi ---
export function listenMyOrders(companyId, createdByUid, callback, max = 100) {
  const q = query(ordersCol(companyId), where("createdByUid", "==", createdByUid), orderBy("createdAt", "desc"), limit(max));
  return onSnapshot(q, (snap) => callback(snap.docs.map((d) => ({ id: d.id, ...d.data() }))));
}
export function listenAssignedOrders(companyId, assignedToUid, callback, max = 100) {
  const q = query(ordersCol(companyId), where("assignedToUid", "==", assignedToUid), orderBy("createdAt", "desc"), limit(max));
  return onSnapshot(q, (snap) => callback(snap.docs.map((d) => ({ id: d.id, ...d.data() }))));
}
export function listenAllOrders(companyId, callback, max = 200) {
  const q = query(ordersCol(companyId), orderBy("createdAt", "desc"), limit(max));
  return onSnapshot(q, (snap) => callback(snap.docs.map((d) => ({ id: d.id, ...d.data() }))));
}
export function listenUnassignedOrders(companyId, callback) {
  const q = query(ordersCol(companyId), where("status", "==", ORDER_STATUS.KREIRANA), orderBy("createdAt", "desc"));
  return onSnapshot(q, (snap) => callback(snap.docs.map((d) => ({ id: d.id, ...d.data() }))));
}

// --- Dodela isporučioca — Poglavlje 4.2 ---
export async function assignOrder(companyId, orderId, { assignedToUid, assignedToName, actorName }) {
  await updateDoc(doc(db, "companies", companyId, "orders", orderId), {
    assignedToUid, assignedToName, assignedAt: serverTimestamp(),
    status: ORDER_STATUS.CEKA_PRIHVATANJE, updatedAt: serverTimestamp(),
  });
  await safeRefreshSearchData(companyId, orderId);
  await logAudit(companyId, { action: "order_assigned", entity: "Orders", entityId: orderId, actorName, details: assignedToName });
  await createNotification(companyId, { toUid: assignedToUid, event: NOTIF_EVENTS.NOVA_NARUDZBINA, orderId, titleKey: "notif_new_order_title", bodyKey: "notif_new_order_manual_body" });
}

// --- Brisanje cele narudžbine (Poglavlje "pogrešno kreirana/poslata narudžbina") ---
// Dozvole: proveravaju se na nivou firestore.rules (canDeleteOrder) — admin sme
// da obriše bilo koju narudžbinu u bilo kom trenutku; naručilac sme da obriše
// SAMO svoju narudžbinu dok je u statusu "kreirana" ili "čeka_prihvatanje"
// (pre nego što je isporučilac prihvati). Brišemo prvo sve podkolekcije, pa tek
// onda glavni dokument narudžbine — jer pravila za podkolekcije proveravaju
// stanje narudžbine preko get(), koji mora da nađe dokument narudžbine.
const ORDER_SUBCOLLECTIONS = ["items", "purchases", "deliveryLocations", "claims", "messages", "attachments", "invoices"];

export async function deleteOrder(companyId, orderId, { actorUid, actorName, orderNumber }) {
  // Prvo obriši stvarne fajlove priloga iz Storage-a (Firestore delete ne čisti Storage automatski)
  const attachmentsSnap = await getDocs(collection(db, "companies", companyId, "orders", orderId, "attachments"));
  await Promise.all(attachmentsSnap.docs.map(async (d) => {
    const path = d.data().path;
    if (!path) return;
    try { await deleteObject(ref(storage, path)); } catch { /* fajl možda već ne postoji — ignoriši */ }
  }));

  for (const sub of ORDER_SUBCOLLECTIONS) {
    const snap = await getDocs(collection(db, "companies", companyId, "orders", orderId, sub));
    if (!snap.docs.length) continue;
    const batch = writeBatch(db);
    snap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
  }
  await logAudit(companyId, { action: "order_deleted", entity: "Orders", entityId: orderId, actorUid, actorName, details: orderNumber });
  await deleteDoc(doc(db, "companies", companyId, "orders", orderId));
}

// --- Prihvatanje / odbijanje — Poglavlje 2.4, 4.3 ---
// Napomena (racionalizacija klikova, tačka A): prihvatanje narudžbine odmah
// pokreće nabavku kod svih dobavljača (status narudžbine ide direktno na
// u_nabavci, a svaka Purchase odmah na "u_toku") — isporučilac više ne mora
// da klikne posebno "Započni nabavku" za svakog dobavljača ponaosob.
export async function acceptOrder(companyId, orderId, { actorUid, actorName, orderCreatedByUid }) {
  const orderRef = doc(db, "companies", companyId, "orders", orderId);
  const purchasesSnap = await getDocs(purchasesCol(companyId, orderId));

  const batch = writeBatch(db);
  batch.update(orderRef, { status: ORDER_STATUS.U_NABAVCI, acceptedAt: serverTimestamp(), updatedAt: serverTimestamp() });
  purchasesSnap.docs.forEach((d) => {
    batch.update(d.ref, { status: "u_toku", startedAt: serverTimestamp() });
  });
  await batch.commit();

  await logAudit(companyId, { action: "order_accepted", entity: "Orders", entityId: orderId, actorUid, actorName });
  await createNotification(companyId, { toUid: orderCreatedByUid, event: NOTIF_EVENTS.NARUDZBINA_PRIHVACENA, orderId, titleKey: "notif_order_accepted_title", bodyKey: "notif_order_accepted_body", bodyParams: { name: actorName } });
}

export async function rejectOrder(companyId, orderId, { reason, actorUid, actorName, orderCreatedByUid }) {
  await updateDoc(doc(db, "companies", companyId, "orders", orderId), { status: ORDER_STATUS.ODBIJENA, rejectionReason: reason, closedAt: serverTimestamp(), updatedAt: serverTimestamp() });
  await logAudit(companyId, { action: "order_rejected", entity: "Orders", entityId: orderId, actorUid, actorName, details: reason });
  await createNotification(companyId, { toUid: orderCreatedByUid, event: NOTIF_EVENTS.NARUDZBINA_ODBIJENA, orderId, titleKey: "notif_order_rejected_title", bodyKey: "notif_order_rejected_body", bodyParams: { reason } });
}

// --- Generički prelazak statusa (koristi se za u_nabavci, zavrsena_nabavka, u_isporuci, isporucena) ---
// Vreme prelaska se upisuje na samu narudžbinu (za "Tok narudžbine" i izveštaje): kraj nabavke, početak i kraj isporuke.
const STATUS_TIME_FIELD = { [ORDER_STATUS.ZAVRSENA_NABAVKA]: "purchaseFinishedAt", [ORDER_STATUS.U_ISPORUCI]: "deliveryStartedAt", [ORDER_STATUS.ISPORUCENA]: "deliveredAt" };

export async function setOrderStatus(companyId, orderId, status, { actorName, actorUid, extra = {} } = {}) {
  const timeField = STATUS_TIME_FIELD[status];
  await updateDoc(doc(db, "companies", companyId, "orders", orderId), { status, updatedAt: serverTimestamp(), ...(timeField ? { [timeField]: serverTimestamp() } : {}), ...extra });
  await logAudit(companyId, { action: "order_status_changed", entity: "Orders", entityId: orderId, actorUid, actorName, details: statusLabel(status) });
}

// --- Naručilac menja narudžbinu dok nije prihvaćena (Poglavlje 2.3) ---
// Napomena: sve funkcije ispod su namerno dozvoljene samo dok je status
// KREIRANA ili CEKA_PRIHVATANJE — tu proveru radi UI (page-order-detail.js,
// canEdit), isto kao i za ostale akcije u ovom fajlu (assign/accept/reject...).
// Ovde se doda i itemCount na narudžbini ažurira pri svakoj izmeni broja
// stavki, jer se on koristi u izveštajima (Poglavlje "Broj artikala").
export async function updateOrderItem(companyId, orderId, itemId, data) {
  await updateDoc(doc(db, "companies", companyId, "orders", orderId, "items", itemId), data);
  // nazivi/šifre/dobavljači ulaze u pretragu — ostala polja (količine, nabavka) ne
  if (Object.keys(data).some((k) => ["productName", "supplierName", "code", "substituteName"].includes(k))) {
    await safeRefreshSearchData(companyId, orderId);
  }
}
export async function deleteOrderItem(companyId, orderId, itemId) {
  await deleteDoc(doc(db, "companies", companyId, "orders", orderId, "items", itemId));
  await updateDoc(doc(db, "companies", companyId, "orders", orderId), { itemCount: increment(-1), updatedAt: serverTimestamp() });
  await safeRefreshSearchData(companyId, orderId);
}
export async function addOrderItem(companyId, orderId, item) {
  const ref = await addDoc(itemsCol(companyId, orderId), { ...item, purchaseStatus: "na_cekanju", purchasedQty: 0, substituteName: "", createdAt: serverTimestamp() });
  await updateDoc(doc(db, "companies", companyId, "orders", orderId), { itemCount: increment(1), updatedAt: serverTimestamp() });
  await safeRefreshSearchData(companyId, orderId);
  return ref.id;
}

// --- Prioritet narudžbine — narucilac može promeniti dok nije prihvaćena ---
export async function updateOrderPriority(companyId, orderId, priority, { actorUid, actorName } = {}) {
  await updateDoc(doc(db, "companies", companyId, "orders", orderId), { priority, updatedAt: serverTimestamp() });
  await logAudit(companyId, { action: "order_priority_changed", entity: "Orders", entityId: orderId, actorUid, actorName, details: priority });
}

// --- "Ko je tražio" — narucilac može promeniti dok nije prihvaćena ---
export async function updateOrderRequestedBy(companyId, orderId, requestedByName, { actorUid, actorName } = {}) {
  const value = (requestedByName || "").trim();
  await updateDoc(doc(db, "companies", companyId, "orders", orderId), { requestedByName: value, updatedAt: serverTimestamp() });
  await safeRefreshSearchData(companyId, orderId);
  await logAudit(companyId, { action: "order_requested_by_changed", entity: "Orders", entityId: orderId, actorUid, actorName, details: value || "—" });
}

// Poslednjih N različitih imena unetih u polje "ko je tražio" — koristi se za
// autocomplete (datalist) pri kreiranju nove narudžbine, da se izbegnu tipfeleri
// i različiti zapisi istog imena (npr. "Marko" vs "M. Petrović").
export async function getRecentRequesterNames(companyId, max = 300) {
  const snap = await getDocs(query(ordersCol(companyId), orderBy("createdAt", "desc"), limit(max)));
  const names = new Set();
  snap.docs.forEach((d) => {
    const name = (d.data().requestedByName || "").trim();
    if (name) names.add(name);
  });
  return Array.from(names).sort((a, b) => a.localeCompare(b, "sr"));
}

// --- Lokacije isporuke narudžbine — dodavanje/uklanjanje dok nije prihvaćena ---
export async function addOrderDeliveryLocation(companyId, orderId, { locationId, locationName, kind, supplierId, supplierLocationId }) {
  const extra = kind === "supplier" ? { kind, supplierId: supplierId || "", supplierLocationId: supplierLocationId || "" } : {};
  const ref = await addDoc(deliveryLocCol(companyId, orderId), { locationId, locationName, ...extra, status: "ceka", createdAt: serverTimestamp() });
  await safeRefreshSearchData(companyId, orderId);
  return ref.id;
}
export async function removeOrderDeliveryLocation(companyId, orderId, locId) {
  await deleteDoc(doc(db, "companies", companyId, "orders", orderId, "deliveryLocations", locId));
  await safeRefreshSearchData(companyId, orderId);
}

// --- Potvrda prijema + prenos manjka u novu narudžbinu (Poglavlje 6) ---
// Jedan upis: narudžbina odmah ide na "zatvorena" (ranije su bila dva upisa —
// prvo "potvrdjen_prijem", pa "zatvorena" — i ako drugi padne, narudžbina je
// ostajala u prelaznom statusu koji nijedna kartica ne prati). Status
// "potvrdjen_prijem" ostaje u šifrarniku samo zbog starih podataka.
//
// carryOver (opciono) = { items, deliveryLocations, assignmentMode, assignedTo, priority }
// — sadržaj nove narudžbine koji je naručilac pregledao u dijalogu (vidi carry-over-logic.js).
// Nova narudžbina se pravi PRE zatvaranja stare: ako kreiranje padne, baca se greška i stara
// ostaje nepotvrđena (naručilac može da proba ponovo), umesto zatvorene narudžbine bez prenosa.
// Vraća { id, orderNumber } nove narudžbine ili null.
// Nova narudžbina iz prenosa (manjak pri potvrdi prijema ILI višak preuzete robe pri unosu računa):
// popunjena kao original (naručilac, "ko je tražio", prioritet). Kreira je isključivo uloga naručilac (firestore.rules).
export async function createCarryOverOrder(companyId, orderId, carryOver, { actorName }) {
  const order = await getOrder(companyId, orderId);
  if (!order) throw new Error("order_not_found");
  const { orderId: newId, assignFailed } = await submitOrder(companyId, {
    createdByUid: order.createdByUid, createdByName: order.createdByName,
    priority: carryOver.priority || order.priority || "standardno",
    requestedByName: order.requestedByName || "",
    items: carryOver.items, deliveryLocations: carryOver.deliveryLocations,
    assignmentMode: carryOver.assignmentMode || "admin_bira",
    extraFields: { carriedFromOrderId: orderId, carriedFromNumber: order.orderNumber || "", ...(carryOver.extraFields || {}) },
  }, { assignedTo: carryOver.assignedTo || null, actorName });
  const newOrder = await getOrder(companyId, newId);
  return { id: newId, orderNumber: newOrder?.orderNumber || "", assignFailed };
}

export async function confirmReceipt(companyId, orderId, { actorUid, actorName, carryOver = null }) {
  let created = null;
  if (carryOver?.items?.length) created = await createCarryOverOrder(companyId, orderId, carryOver, { actorName });

  await updateDoc(doc(db, "companies", companyId, "orders", orderId), {
    status: ORDER_STATUS.ZATVORENA, confirmedAt: serverTimestamp(), closedAt: serverTimestamp(), updatedAt: serverTimestamp(),
    ...(created ? { carriedOverAsOrderId: created.id, carriedOverAsNumber: created.orderNumber } : {}),
  });
  await safeRecordProcessingTime(companyId, orderId);
  // Status računa (ima li računa / da li uopšte treba) računa se iz stvarno preuzetih stavki; greška ne obara zatvaranje
  try { await recalcInvoiceState(companyId, orderId, null); } catch (e) { console.error("Status računa nije osvežen:", e); }
  await logAudit(companyId, { action: "order_status_changed", entity: "Orders", entityId: orderId, actorUid, actorName, details: statusLabel(ORDER_STATUS.POTVRDJEN_PRIJEM) });
  await createNotification(companyId, { toUid: null, event: NOTIF_EVENTS.PRIJEM_POTVRDJEN, orderId, titleKey: "notif_receipt_confirmed_title", bodyKey: "notif_receipt_confirmed_body" });
  return created;
}

// Vreme obrade (confirmedAt − createdAt, u ms) upisuje se kao broj na narudžbinu, da Admin tabla
// može da izračuna tačan prosek za SVE narudžbine jednim upitom u bazi (agregacija), bez čitanja dokumenata.
// Računa se iz vrednosti koje je postavio server, pa ne zavisi od sata na uređaju.
export async function recordProcessingTime(companyId, orderId) {
  const orderRef = doc(db, "companies", companyId, "orders", orderId);
  const snap = await getDoc(orderRef);
  if (!snap.exists()) return;
  const created = toMillis(snap.data().createdAt), confirmed = toMillis(snap.data().confirmedAt);
  if (created == null || confirmed == null) return;
  await updateDoc(orderRef, { processingMs: Math.max(0, confirmed - created) });
}
// Greška ovde ne sme da obori potvrdu prijema (prosek se može dopuniti u backfill-orders.html).
async function safeRecordProcessingTime(companyId, orderId) {
  try { await recordProcessingTime(companyId, orderId); } catch (e) { console.error("Upis vremena obrade nije uspeo:", e); }
}

// Brza potvrda iz tabele: sva roba je primljena u celosti — zatvara narudžbinu i
// potvrđuje sve lokacije isporuke (isto što detalji rade kad nema manjka).
export async function confirmReceiptFull(companyId, orderId, { actorUid, actorName }) {
  const locations = await getOrderDeliveryLocations(companyId, orderId);
  await confirmReceipt(companyId, orderId, { actorUid, actorName });
  const pending = locations.filter((l) => l.status !== DELIVERY_LOCATION_STATUS.POTVRDJENO);
  if (pending.length) {
    const batch = writeBatch(db);
    pending.forEach((l) => batch.update(doc(deliveryLocCol(companyId, orderId), l.id), { status: DELIVERY_LOCATION_STATUS.POTVRDJENO, confirmedAt: serverTimestamp() }));
    await batch.commit();
    await Promise.all(pending.map((l) => logAudit(companyId, { action: "delivery_location_confirmed", entity: "DeliveryLocations", entityId: l.id, actorName })));
  }
}

// --- "Ponovi narudžbinu" posle odbijanja ---------------------------------------
// Pravi NOVU narudžbinu sa istim stavkama, lokacijama, prioritetom i "ko je
// tražio", dodeljenu istom isporučiocu koji je odbio. Originalna odbijena
// narudžbina ostaje u istoriji (sa razlogom) i dobija oznaku repeatedAsOrderId,
// pa dugme više ne nudi ponovni unos (nema dupliranja).
const REPEAT_ITEM_FIELDS = [
  "supplierId", "supplierName", "productId", "productName", "code", "unit", "quantity", "note", "priority",
  "pickupLocationId", "pickupLocationName", "deliveryLocationId", "deliveryLocationName",
];
export async function repeatOrderAfterRejection(companyId, orderId, { actorUid, actorName }) {
  const order = await getOrder(companyId, orderId);
  if (!order) throw new Error("order_not_found");
  if (order.status !== ORDER_STATUS.ODBIJENA) throw new Error("order_not_rejected");
  if (order.repeatedAsOrderId) throw new Error("already_repeated");

  const [items, locations] = await Promise.all([getOrderItems(companyId, orderId), getOrderDeliveryLocations(companyId, orderId)]);
  // item.deliveryLocationId je ID podkolekcije stare narudžbine; createOrder očekuje
  // ID iz matične liste lokacija (locationId) i sam ga preslikava na nove dokumente.
  const subToMaster = Object.fromEntries(locations.map((l) => [l.id, l.locationId]));
  const newItems = items.map((it) => {
    const clean = {};
    REPEAT_ITEM_FIELDS.forEach((k) => { if (it[k] !== undefined) clean[k] = it[k]; });
    if (clean.deliveryLocationId && subToMaster[clean.deliveryLocationId]) clean.deliveryLocationId = subToMaster[clean.deliveryLocationId];
    return clean;
  });
  const newLocations = locations.map((l) => ({ locationId: l.locationId, locationName: l.locationName, ...supplierDestFields(l), ...(l.itemProductIds ? { itemProductIds: l.itemProductIds } : {}) }));

  const newId = await createOrder(companyId, {
    createdByUid: order.createdByUid, createdByName: order.createdByName, priority: order.priority || "standardno",
    requestedByName: order.requestedByName || "",
    items: newItems, deliveryLocations: newLocations,
    assignmentMode: "admin_bira",
    assignTo: order.assignedToUid ? { uid: order.assignedToUid, name: order.assignedToName } : null,
    extraFields: { repeatOfOrderId: orderId, repeatOfNumber: order.orderNumber },
  });
  const created = await getOrder(companyId, newId);
  await updateDoc(doc(db, "companies", companyId, "orders", orderId), {
    repeatedAsOrderId: newId, repeatedAsNumber: created?.orderNumber || "", updatedAt: serverTimestamp(),
  });
  await logAudit(companyId, { action: "order_repeated", entity: "Orders", entityId: orderId, actorUid, actorName, details: created?.orderNumber || "" });
  return { id: newId, orderNumber: created?.orderNumber || "" };
}

// Odredište koje je dobavljač (povrat robe) nosi dodatna polja; za lokacije firme vraća prazan objekat.
function supplierDestFields(l) {
  return l && l.kind === "supplier" ? { kind: "supplier", supplierId: l.supplierId || "", supplierLocationId: l.supplierLocationId || "" } : {};
}

// --- Polja za pretragu (searchText, supplierNames, deliveryLocationNames) -----
export async function refreshOrderSearchData(companyId, orderId) {
  const orderRef = doc(db, "companies", companyId, "orders", orderId);
  const [snap, items, locations] = await Promise.all([getDoc(orderRef), getOrderItems(companyId, orderId), getOrderDeliveryLocations(companyId, orderId)]);
  if (!snap.exists()) return;
  await updateDoc(orderRef, buildSearchFields(snap.data(), items, locations));
}
// Greška pri osvežavanju pretrage ne sme da obori glavnu akciju (npr. dodelu).
async function safeRefreshSearchData(companyId, orderId) {
  try { await refreshOrderSearchData(companyId, orderId); } catch (e) { console.error("Osvežavanje polja za pretragu nije uspelo:", e); }
}

// --- Liste za kontrolne table (naručilac, isporučilac, admin) ----------------
// field: "createdByUid" (naručilac), "assignedToUid" (isporučilac) ili null (cela firma — admin).
// Izvori: (1) otvorene narudžbine — uživo, (2) zatvorene u poslednjih CLOSED_LIVE_HOURS sati —
// uživo (za "Danas završeno"), (3) cela istorija po datumu kreiranja — ture po 30 na zahtev,
// (4) ukupan broj narudžbina — broji baza, bez učitavanja dokumenata.
const mapDocs = (snap) => snap.docs.map((d) => ({ id: d.id, ...d.data() }));
const scoped = (companyId, field, value) => (field ? [where(field, Array.isArray(value) ? "in" : "==", value)] : []);

// Upiti koji već imaju "in" po statusu ne mogu i "in" po korisnicima (Firestore limit) — po jedan upit po korisniku.
function perUser(values, listen, callback) {
  const parts = new Map();
  const stops = values.map((v) => listen(v, (list) => {
    parts.set(v, list);
    if (parts.size === values.length) callback([...parts.values()].flat());
  }));
  return () => stops.forEach((stop) => stop());
}

export function listenOpenOrdersBy(companyId, field, value, callback, onError) {
  if (Array.isArray(value)) return perUser(value, (v, cb) => listenOpenOrdersBy(companyId, field, v, cb, onError), callback);
  const q = query(ordersCol(companyId), ...scoped(companyId, field, value), where("status", "in", OPEN_STATUSES));
  return onSnapshot(q, (snap) => callback(mapDocs(snap)), onError);
}
// Sve narudžbine firme kreirane od zadatog datuma (za grafikon na Admin tabli) —
// odvojeno od listenAllOrders (ograničen na 200), da brojke po danima budu tačne.
export function listenOrdersSince(companyId, sinceDate, callback, onError) {
  const q = query(ordersCol(companyId), where("createdAt", ">=", Timestamp.fromDate(sinceDate)), orderBy("createdAt", "desc"));
  return onSnapshot(q, (snap) => callback(mapDocs(snap)), onError);
}
export function listenRecentClosedBy(companyId, field, value, sinceDate, callback, onError) {
  const q = query(ordersCol(companyId), ...scoped(companyId, field, value), where("closedAt", ">=", Timestamp.fromDate(sinceDate)), orderBy("closedAt", "desc"));
  return onSnapshot(q, (snap) => callback(mapDocs(snap)), onError);
}
// Zatvorene narudžbine kojima još nedostaje račun (ili deo računa) — uživo, bez vremenskog ograničenja.
// Narudžbine nastale pre uvođenja računa dobijaju polje invoiceStatus jednokratnom dopunom (backfill-orders.html).
export function listenAwaitingInvoiceBy(companyId, field, value, callback, onError) {
  if (Array.isArray(value)) return perUser(value, (v, cb) => listenAwaitingInvoiceBy(companyId, field, v, cb, onError), callback);
  const q = query(ordersCol(companyId), ...scoped(companyId, field, value), where("status", "==", ORDER_STATUS.ZATVORENA), where("invoiceStatus", "in", ["bez_racuna", "delimicno"]));
  return onSnapshot(q, (snap) => callback(mapDocs(snap)), onError);
}
// Jedna tura istorije po datumu kreiranja (najnovije prve), bez obzira na status.
export async function getOrdersPageBy(companyId, field, value, cursorDoc, size = 30) {
  const parts = [...scoped(companyId, field, value), orderBy("createdAt", "desc")];
  if (cursorDoc) parts.push(startAfter(cursorDoc));
  parts.push(limit(size));
  const snap = await getDocs(query(ordersCol(companyId), ...parts));
  return { orders: mapDocs(snap), cursor: snap.docs[snap.docs.length - 1] || null, hasMore: snap.docs.length === size };
}
// Ukupan broj narudžbina (svi statusi, svi datumi) — nezavisan od closedAt i drugih pomoćnih polja.
export async function countOrdersBy(companyId, field, value) {
  const q = query(ordersCol(companyId), ...scoped(companyId, field, value));
  return (await getCountFromServer(q)).data().count;
}
// Istorija (za pretragu) — po 500, do SEARCH_CAP. Ako je zadat vremenski opseg (range.fromMs / toMs,
// po datumu kreiranja), baza vraća samo taj period, pa se ne učitava cela istorija.
export async function getAllOrdersBy(companyId, field, value, cap = SEARCH_CAP, range = {}) {
  const out = [];
  let cursor = null;
  const bounds = [];
  if (range.fromMs) bounds.push(where("createdAt", ">=", Timestamp.fromMillis(range.fromMs)));
  if (range.toMs) bounds.push(where("createdAt", "<=", Timestamp.fromMillis(range.toMs)));
  while (out.length < cap) {
    const parts = [...scoped(companyId, field, value), ...bounds, orderBy("createdAt", "desc")];
    if (cursor) parts.push(startAfter(cursor));
    parts.push(limit(500));
    const snap = await getDocs(query(ordersCol(companyId), ...parts));
    out.push(...mapDocs(snap));
    if (snap.docs.length < 500) return { orders: out, capped: false };
    cursor = snap.docs[snap.docs.length - 1];
  }
  return { orders: out, capped: true };
}

// Admin: pretraga po početku broja narudžbine direktno u bazi (nema učitavanja istorije, nema granice od 5000).
// Najnovije prve; najviše `max` rezultata.
export async function searchOrdersByNumberPrefix(companyId, prefix, max = 500) {
  const q = query(ordersCol(companyId), where("orderNumber", ">=", prefix), where("orderNumber", "<=", `${prefix}\uf8ff`), orderBy("orderNumber", "desc"), limit(max));
  const snap = await getDocs(q);
  return { orders: mapDocs(snap), capped: snap.docs.length === max };
}
// Admin: tačan prosek vremena obrade za sve narudžbine (agregacija u bazi nad poljem processingMs).
// null ako još nijedna narudžbina nema to polje.
export async function getAverageProcessingMs(companyId) {
  const snap = await getAggregateFromServer(ordersCol(companyId), { avg: average("processingMs") });
  return snap.data().avg;
}
