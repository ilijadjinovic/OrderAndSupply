import { requireAuth } from "./auth.js";
import { renderNav } from "./nav.js";
import { loadLang, t } from "./i18n.js";
import { getSuppliers, getSupplierLocations, getSupplierDestinations } from "./suppliers.js";
import { getProducts, addProduct, updateProduct, getCategories, setProductActive, isProductActive } from "./catalog.js";
import { getLocations } from "./locations.js";
import { submitOrder, getRecentRequesterNames } from "./orders.js";
import { getIsporucioci } from "./users.js";
import { getTemplates, saveTemplate } from "./templates.js";
import { getCompanySettings } from "./settings.js";
import { escapeHtml, toast, uid, getParam, findClosestCatalogMatch, normalizeQuantity, normalizeName } from "./utils.js";

await loadLang();

let companyId, uidValue, actorName;
let suppliers = [], companyLocations = [], assignmentMode = "admin_bira", categories = [];
let cart = [];               // {tempId, supplierId, supplierName, productId, productName, unit, quantity, note, pickupLocationId, pickupLocationName, deliveryLocationId, deliveryLocationName}
let chosenDeliveryLocations = []; // {locationId, locationName[, kind:"supplier", supplierId, supplierLocationId]}
let supplierDestOptions = [];    // sve moguće opcije "dobavljač kao odredište"
let addedSupplierDests = [];     // opcije koje je korisnik dodao na ovu narudžbenicu

// Katalog trenutno izabranog dobavljača (osvežava se pri promeni dobavljača) —
// koristi se za detekciju duplikata/sličnih naziva pri slobodnom (ručnom) unosu.
let currentSupplierCatalog = [];
// Pasivizirani proizvodi istog dobavljača — ne nude se u listi, ali ih slobodan unos prepoznaje
// i nudi ponovnu aktivaciju (umesto da se napravi duplikat u katalogu).
let currentSupplierPassive = [];

requireAuth(["narucilac"], async (user, profile) => {
  companyId = profile.companyId; uidValue = user.uid; actorName = profile.name;
  renderNav({ companyId, uid: user.uid, profile });

  const settings = await getCompanySettings(companyId);
  assignmentMode = settings?.assignmentMode || "admin_bira";

  suppliers = await getSuppliers(companyId);
  document.getElementById("supplier-select").innerHTML += suppliers.map((s) => `<option value="${s.id}">${escapeHtml(s.name)}</option>`).join("");

  // Kategorije — koriste se i za filter u katalogu i za selekciju kategorije pri
  // slobodnom unosu (da se novi artikal odmah katalogizuje sa tačnom kategorijom).
  categories = await getCategories(companyId);
  document.getElementById("product-category-filter").innerHTML += categories.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join("");
  document.getElementById("manual-category").innerHTML += categories.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join("");

  companyLocations = await getLocations(companyId);
  renderDeliveryLocationOptions();
  supplierDestOptions = await getSupplierDestinations(companyId, suppliers);
  renderSupplierDestSelect();

  const templates = await getTemplates(companyId);
  document.getElementById("template-select").innerHTML += templates.map((tp) => `<option value="${tp.id}">${escapeHtml(tp.name)} (${tp.type})</option>`).join("");

  // Autocomplete za "ko je tražio" — imena iz ranijih narudžbina ove firme, da se
  // izbegnu tipfeleri/varijacije istog imena (Marko / M. Petrović...).
  getRecentRequesterNames(companyId).then((names) => {
    document.getElementById("requested-by-list").innerHTML = names.map((n) => `<option value="${escapeHtml(n)}"></option>`).join("");
  }).catch(() => {});

  document.getElementById("priority-step-title").textContent = `4. ${t("priority")}`;
  document.getElementById("save-step-title").textContent = `5. ${t("save_as_optional_title")}`;

  if (assignmentMode === "narucilac_bira") {
    document.getElementById("isporucilac-panel").classList.remove("hidden");
    document.getElementById("priority-step-title").textContent = `5. ${t("priority")}`;
    document.getElementById("save-step-title").textContent = `6. ${t("save_as_optional_title")}`;
    const isporucioci = await getIsporucioci(companyId);
    document.getElementById("isporucilac-select").innerHTML += isporucioci
      .map((u) => `<option value="${u.uid}">${escapeHtml(u.name)}</option>`).join("");
  }

  const preselect = getParam("template");
  if (preselect && templates.some((tp) => tp.id === preselect)) {
    document.getElementById("template-select").value = preselect;
    document.getElementById("template-select").dispatchEvent(new Event("change"));
  }
});

// --- Supplier -> pickup locations + products ---
// Keš lokacija preuzimanja po dobavljaču (koristi se i u listi stavki i pri proveri pre slanja).
const supplierLocsCache = {};
async function loadSupplierLocs(supplierId) {
  if (!supplierLocsCache[supplierId]) supplierLocsCache[supplierId] = await getSupplierLocations(companyId, supplierId);
  return supplierLocsCache[supplierId];
}

// Jedna lokacija -> odmah izabrana. Više lokacija -> prazan izbor ("— izaberi —") i fokus na njega,
// a dodavanje artikla je blokirano dok se lokacija ne izabere. Bez lokacija -> "Bilo koja lokacija".
function fillPickupSelect(locs) {
  const pickupSelect = document.getElementById("pickup-select");
  pickupSelect.classList.remove("field-error");
  if (locs.length === 0) {
    pickupSelect.innerHTML = `<option value="any">${t("any_location")}</option>`;
    pickupSelect.value = "any";
  } else if (locs.length === 1) {
    pickupSelect.innerHTML = `<option value="${locs[0].id}">${escapeHtml(locs[0].name)}</option>`;
    pickupSelect.value = locs[0].id;
  } else {
    pickupSelect.innerHTML = `<option value="">${t("pickup_choose_placeholder")}</option>` +
      locs.map((l) => `<option value="${l.id}">${escapeHtml(l.name)}</option>`).join("");
    pickupSelect.value = "";
  }
}

function focusPickupSelect() {
  const sel = document.getElementById("pickup-select");
  sel.classList.add("field-error");
  sel.focus();
  try { if (sel.showPicker) sel.showPicker(); } catch (_) { /* pregledač traži korisnikov klik — fokus je dovoljan */ }
}

// true ako je lokacija preuzimanja izabrana; inače prikaže poruku i prebaci fokus na izbor.
function requirePickupSelected() {
  const sel = document.getElementById("pickup-select");
  if (sel.value) return true;
  toast(t("toast_select_pickup_first"), "error");
  focusPickupSelect();
  return false;
}
document.getElementById("pickup-select").addEventListener("change", (e) => e.target.classList.remove("field-error"));

document.getElementById("supplier-select").addEventListener("change", async (e) => {
  const supplierId = e.target.value;
  const productList = document.getElementById("product-list");
  const searchInput = document.getElementById("product-search");
  fillPickupSelect([]);
  productList.innerHTML = `<tr class="empty-row"><td colspan="6">${t("select_supplier_prompt")}</td></tr>`;
  searchInput.value = "";
  document.getElementById("product-category-filter").value = "";
  currentSupplierCatalog = []; currentSupplierPassive = []; // dok se novi katalog učitava, stari ne sme da važi
  if (!supplierId) return;

  const [locs, allProducts] = await Promise.all([loadSupplierLocs(supplierId), getProducts(companyId, supplierId)]);
  if (document.getElementById("supplier-select").value !== supplierId) return; // korisnik je u međuvremenu promenio dobavljača
  fillPickupSelect(locs);
  if (locs.length > 1) focusPickupSelect();
  currentSupplierCatalog = allProducts.filter(isProductActive);
  currentSupplierPassive = allProducts.filter((p) => !isProductActive(p));
  acClose(); // katalog za predloge se promenio (drugi dobavljač) — stara lista predloga više ne važi

  renderProductTable(currentSupplierCatalog, supplierId);
});

// Iscrtava tabelu kataloga (samo aktivni proizvodi) + vezuje dugmad "+ Dodaj" po redu.
function renderProductTable(products, supplierId) {
  const pickupSelect = document.getElementById("pickup-select");
  const productList = document.getElementById("product-list");
  if (!products.length) { productList.innerHTML = `<tr class="empty-row"><td colspan="6">${t("no_products_in_catalog")}</td></tr>`; return; }
  const supplier = suppliers.find((s) => s.id === supplierId);
  productList.innerHTML = products.map((p) => `
    <tr data-product-id="${p.id}" data-name="${escapeHtml(p.name.toLowerCase())}" data-category-id="${escapeHtml(p.categoryId || "")}">
      <td><input type="text" class="row-code-input mono" value="${escapeHtml(p.code || "")}" placeholder="${t('code_optional_placeholder')}" style="width:90px;" /></td>
      <td><input type="text" class="row-name-input" value="${escapeHtml(p.name)}" style="min-width:160px;" /></td>
      <td>${escapeHtml(p.unit)}</td>
      <td><input type="number" min="1" step="1" value="1" class="qty-input" style="width:80px;" /></td>
      <td><input type="text" placeholder="${t('note')}" class="note-input" /></td>
      <td><button class="btn btn-sm btn-amber" data-add="${p.id}">+ ${t("add")}</button></td>
    </tr>
  `).join("") + `<tr class="empty-row hidden" id="product-search-empty"><td colspan="6">${t("no_products_for_query")}</td></tr>`;

  productList.querySelectorAll("button[data-add]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (!requirePickupSelected()) return;
      const row = btn.closest("tr");
      const product = products.find((p) => p.id === btn.dataset.add);
      const qty = normalizeQuantity(row.querySelector(".qty-input").value);
      const note = row.querySelector(".note-input").value.trim();
      const editedCode = row.querySelector(".row-code-input").value.trim();
      const editedName = row.querySelector(".row-name-input").value.trim() || product.name;
      const pickupOpt = pickupSelect.options[pickupSelect.selectedIndex];
      cart.push({
        tempId: uid("item"), supplierId, supplierName: supplier?.name || t("supplier"),
        productId: product.id, productName: editedName, code: editedCode, unit: product.unit, quantity: qty, note,
        pickupLocationId: pickupSelect.value, pickupLocationName: pickupOpt && pickupSelect.value ? pickupOpt.textContent : "",
        deliveryLocationId: chosenDeliveryLocations[0]?.locationId || "", deliveryLocationName: chosenDeliveryLocations[0]?.locationName || "",
      });
      toast(t("toast_item_added", { name: editedName }), "success");
      renderCart();

      // Ako je korisnik ispravio šifru i/ili naziv u odnosu na katalog (npr. razdvojio
      // šifru koja je bila slepljena sa nazivom), sačuvaj ispravku i u katalogu
      // dobavljača, da se greška ne ponavlja pri sledećoj narudžbini.
      if (editedCode !== (product.code || "") || editedName !== product.name) {
        updateProduct(companyId, supplierId, product.id, { code: editedCode, name: editedName })
          .then(() => {
            product.code = editedCode; product.name = editedName;
            toast(t("toast_catalog_entry_updated", { name: editedName }), "success");
          })
          .catch((err) => console.error(err));
      }
    });
  });
}

// Osvežava tabelu kataloga a čuva već unete količine/napomene/šifre/nazive po redovima.
function refreshProductTableKeepingInput(supplierId) {
  const saved = {};
  document.querySelectorAll("#product-list tr[data-product-id]").forEach((row) => {
    saved[row.dataset.productId] = {
      qty: row.querySelector(".qty-input").value, note: row.querySelector(".note-input").value,
      code: row.querySelector(".row-code-input").value, name: row.querySelector(".row-name-input").value,
    };
  });
  renderProductTable(currentSupplierCatalog, supplierId);
  document.querySelectorAll("#product-list tr[data-product-id]").forEach((row) => {
    const v = saved[row.dataset.productId];
    if (!v) return;
    row.querySelector(".qty-input").value = v.qty;
    row.querySelector(".note-input").value = v.note;
    row.querySelector(".row-code-input").value = v.code;
    row.querySelector(".row-name-input").value = v.name;
  });
  applyProductListFilter();
}

// --- Pretraga + filter po kategoriji (filtrira tabelu, ne dira već unete
// količine/napomene). Kombinuju se — red mora da zadovolji I termin pretrage I
// izabranu kategoriju (ako je izabrana). Korisno kad se radi samo sa jednom
// kategorijom pa nema potrebe da se sve ostalo vuče kroz listu. ---
function applyProductListFilter() {
  const term = document.getElementById("product-search").value.trim().toLowerCase();
  const categoryId = document.getElementById("product-category-filter").value;
  let anyVisible = false;
  document.querySelectorAll("#product-list tr[data-product-id]").forEach((row) => {
    const matchesTerm = !term || row.dataset.name.includes(term);
    const matchesCategory = !categoryId || row.dataset.categoryId === categoryId;
    const match = matchesTerm && matchesCategory;
    row.classList.toggle("hidden", !match);
    if (match) anyVisible = true;
  });
  const emptyRow = document.getElementById("product-search-empty");
  if (emptyRow) emptyRow.classList.toggle("hidden", anyVisible);
}
document.getElementById("product-search").addEventListener("input", applyProductListFilter);
document.getElementById("product-category-filter").addEventListener("change", applyProductListFilter);

// --- Entry mode tabs (Iz kataloga / Slobodan unos) ---
document.querySelectorAll("#entry-mode-tabs .tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#entry-mode-tabs .tab-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById("catalog-entry").classList.toggle("hidden", btn.dataset.mode !== "catalog");
    document.getElementById("manual-entry").classList.toggle("hidden", btn.dataset.mode !== "manual");
    acClose(); // zatvori listu predloga ako je otvorena dok se prelazi na drugi tab
  });
});

// --- Slobodan (ručni) unos stavke — samo naziv, količina, JM, napomena ---
// Pri dodavanju u listu, stavka se automatski (samo)katalogizuje kod tog dobavljača:
// - Ako je naziv IDENTIČAN nekoj postojećoj stavci u katalogu (bez obzira na velika/mala
//   slova i razmake) -> ne dupliramo katalog, stavka se poveže sa postojećim proizvodom.
// - Ako je naziv VRLO SLIČAN (Levenštajnova distanca u kombinaciji apsolutnog i
//   relativnog praga) -> pitamo korisnika preko modala (similar-item-modal) da li ipak
//   želi da doda kao novu stavku u katalog.
// - Ako nema poklapanja -> stavka se dodaje u narudžbenicu I automatski upisuje u katalog.
document.getElementById("manual-add-btn").addEventListener("click", () => {
  acClose();
  const supplierId = document.getElementById("supplier-select").value;
  if (!supplierId) { toast(t("toast_select_supplier_first"), "error"); return; }
  if (!requirePickupSelected()) return;

  const name = document.getElementById("manual-name").value.trim();
  if (!name) { toast(t("toast_enter_item_name"), "error"); return; }
  const code = document.getElementById("manual-code").value.trim();
  const qty = normalizeQuantity(document.getElementById("manual-qty").value);
  const unit = document.getElementById("manual-unit").value.trim() || "kom";
  const note = document.getElementById("manual-note").value.trim();
  const categoryId = document.getElementById("manual-category").value;

  processManualItem({ supplierId, name, code, qty, unit, note, categoryId });
});

// Napomena: "Jedinica mere" i "Kategorija" se NAMERNO ne resetuju posle svakog
// dodavanja — ostaju izabrani dok korisnik ručno ne promeni, isto kao JM, jer
// se obično unosi više artikala iz iste kategorije zaredom.
function resetManualEntryForm() {
  document.getElementById("manual-name").value = "";
  document.getElementById("manual-code").value = "";
  document.getElementById("manual-qty").value = "1";
  document.getElementById("manual-note").value = "";
  acClose();
  document.getElementById("manual-name").focus();
}

// --- Autocomplete za polje "Naziv artikla" pri slobodnom unosu — dok korisnik
// kuca, ispod polja iskrsava lista sličnih naziva iz kataloga IZABRANOG dobavljača
// (kao predlozi adrese u browseru). Strelice gore/dole pomeraju fokus kroz listu,
// Enter potvrđuje istaknuti predlog (i popunjava i šifru/JM/kategoriju iz kataloga),
// Escape ili klik van liste je zatvara. Predlog se ne nudi za tekst koji je već
// tačno identičan nazivu iz kataloga (nema smisla nuditi ono što je već otkucano). ---
const manualNameInput = document.getElementById("manual-name");
let acPopover = null;
let acMatches = [];
let acActiveIndex = -1;
let acOutsideHandler = null;

function acClose() {
  if (acPopover) { acPopover.remove(); acPopover = null; }
  acMatches = [];
  acActiveIndex = -1;
  if (acOutsideHandler) { document.removeEventListener("mousedown", acOutsideHandler, true); acOutsideHandler = null; }
}

function acFindMatches(term) {
  const q = normalizeName(term);
  if (!q) return [];
  const starts = [], contains = [];
  for (const p of currentSupplierCatalog) {
    const n = normalizeName(p.name);
    if (n === q) continue; // identično onome što je već otkucano — nema šta da se predloži
    if (n.startsWith(q)) starts.push(p);
    else if (n.includes(q)) contains.push(p);
  }
  return [...starts, ...contains].slice(0, 8);
}

function acRenderActive() {
  if (!acPopover) return;
  acPopover.querySelectorAll(".ac-item").forEach((el, i) => el.classList.toggle("active", i === acActiveIndex));
  const activeEl = acPopover.querySelector(".ac-item.active");
  if (activeEl) activeEl.scrollIntoView({ block: "nearest" });
}

function acSelect(product) {
  document.getElementById("manual-name").value = product.name;
  document.getElementById("manual-code").value = product.code || "";
  document.getElementById("manual-unit").value = product.unit || "kom";
  if (product.categoryId) document.getElementById("manual-category").value = product.categoryId;
  acClose();
  const qtyInput = document.getElementById("manual-qty");
  qtyInput.focus();
  qtyInput.select();
}

function acOpen(matches) {
  acClose();
  if (!matches.length) return;
  acMatches = matches;
  acActiveIndex = -1;

  acPopover = document.createElement("div");
  acPopover.className = "ac-popover";
  acPopover.innerHTML = matches.map((p, i) => `
    <button type="button" class="ac-item" data-index="${i}">
      <span class="ac-item-name">${escapeHtml(p.name)}</span>
      ${p.code ? `<span class="ac-item-code mono">${escapeHtml(p.code)}</span>` : ""}
    </button>
  `).join("");
  document.body.appendChild(acPopover);

  const rect = manualNameInput.getBoundingClientRect();
  acPopover.style.top = `${window.scrollY + rect.bottom + 4}px`;
  acPopover.style.left = `${window.scrollX + rect.left}px`;
  acPopover.style.width = `${rect.width}px`;

  acPopover.querySelectorAll(".ac-item").forEach((el) => {
    // mousedown (ne click) da se izvrši PRE nego što blur na inputu stigne da zatvori listu
    el.addEventListener("mousedown", (e) => {
      e.preventDefault();
      acSelect(matches[Number(el.dataset.index)]);
    });
    el.addEventListener("mouseenter", () => { acActiveIndex = Number(el.dataset.index); acRenderActive(); });
  });

  acOutsideHandler = (e) => {
    if (!acPopover.contains(e.target) && e.target !== manualNameInput) acClose();
  };
  document.addEventListener("mousedown", acOutsideHandler, true);
}

manualNameInput.addEventListener("input", () => acOpen(acFindMatches(manualNameInput.value)));

manualNameInput.addEventListener("keydown", (e) => {
  if (!acPopover || !acMatches.length) return;
  if (e.key === "ArrowDown") {
    e.preventDefault();
    acActiveIndex = (acActiveIndex + 1) % acMatches.length;
    acRenderActive();
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    acActiveIndex = acActiveIndex <= 0 ? acMatches.length - 1 : acActiveIndex - 1;
    acRenderActive();
  } else if (e.key === "Enter") {
    if (acActiveIndex >= 0) { e.preventDefault(); acSelect(acMatches[acActiveIndex]); }
    else { acClose(); }
  } else if (e.key === "Escape") {
    acClose();
  }
});

manualNameInput.addEventListener("blur", () => {
  // Odloženo za jedan tik da mousedown na stavci liste stigne da se obradi pre zatvaranja.
  setTimeout(() => { if (document.activeElement !== manualNameInput) acClose(); }, 0);
});

function addManualItemToCartAndOptionallyCatalog({ supplierId, name, qty, unit, note, productId = "", code = "", categoryId = "", createInCatalog = false, silent = false }) {
  const supplier = suppliers.find((s) => s.id === supplierId);
  const pickupSelect = document.getElementById("pickup-select");
  const pickupOpt = pickupSelect.options[pickupSelect.selectedIndex];

  const newItem = {
    tempId: uid("item"), supplierId, supplierName: supplier?.name || t("supplier"),
    productId, productName: name, code, unit, quantity: qty, note,
    pickupLocationId: pickupSelect.value, pickupLocationName: pickupOpt && pickupSelect.value ? pickupOpt.textContent : "",
    deliveryLocationId: chosenDeliveryLocations[0]?.locationId || "", deliveryLocationName: chosenDeliveryLocations[0]?.locationName || "",
    manualEntry: !productId,
  };
  cart.push(newItem);
  renderCart();

  if (createInCatalog) {
    addProduct(companyId, supplierId, { name, code, unit, categoryId, actorName, createdBy: uidValue, source: "auto_from_order" })
      .then((newId) => {
        currentSupplierCatalog.push({ id: newId, name, code, unit, categoryId });
        newItem.productId = newId;
        newItem.manualEntry = false;
        renderCart(); // osveži badge "Ručni unos" pošto je stavka sad povezana sa katalogom
        toast(t("toast_item_added_to_catalog", { name }), "success");
      })
      .catch((err) => {
        console.error(err);
        // Stavka ostaje u narudžbenici i ako upis u katalog ne uspe (npr. mrežni problem) —
        // korisnik ne treba da izgubi već uneti podatak zbog greške u katalogizaciji.
        toast(t("toast_item_added", { name }), "success");
      });
  } else if (productId) {
    if (!silent) toast(t("toast_item_matched_catalog", { name }), "success");
  } else {
    toast(t("toast_item_added", { name }), "success");
  }
}

let pendingSimilarItem = null; // { supplierId, name, qty, unit, note, categoryId, existingProduct }

function processManualItem({ supplierId, name, code, qty, unit, note, categoryId = "" }) {
  const match = findClosestCatalogMatch(name, currentSupplierCatalog);

  if (match?.type === "exact") {
    // Tačan duplikat -> ne upisujemo novi proizvod u katalog, samo povežemo stavku
    // sa postojećim proizvodom i dodamo je u narudžbenicu (bez pitanja korisniku).
    // Ako korisnik sada unese šifru za proizvod koji je u katalogu bez nje,
    // popuni je (ne prepisuje šifru koja već postoji).
    const finalCode = match.product.code || code || "";
    if (code && !match.product.code) {
      updateProduct(companyId, supplierId, match.product.id, { code }).then(() => { match.product.code = code; }).catch((err) => console.error(err));
    }
    addManualItemToCartAndOptionallyCatalog({
      supplierId, name: match.product.name, qty, unit, note, productId: match.product.id, code: finalCode, createInCatalog: false,
    });
    resetManualEntryForm();
    return;
  }

  // Isti artikal postoji u katalogu, ali je pasiviziran -> ponudi ponovnu aktivaciju.
  const passiveMatch = findClosestCatalogMatch(name, currentSupplierPassive);
  if (passiveMatch?.type === "exact") {
    openReactivateModal({ supplierId, name, code, qty, unit, note, categoryId, product: passiveMatch.product, type: "exact" });
    return;
  }

  if (match?.type === "similar") {
    pendingSimilarItem = { supplierId, name, code, qty, unit, note, categoryId, existingProduct: match.product };
    openSimilarItemModal(match.product.name, name);
    return; // sačekaj odgovor korisnika (DODAJ / ODBACI STAVKU)
  }

  // Sličan (ali pasiviziran) artikal -> ponudi aktivaciju, ili dodavanje kao novog artikla.
  if (passiveMatch?.type === "similar") {
    openReactivateModal({ supplierId, name, code, qty, unit, note, categoryId, product: passiveMatch.product, type: "similar" });
    return;
  }

  // Nema poklapanja -> nova stavka, automatski se katalogizuje sa izabranom kategorijom.
  addManualItemToCartAndOptionallyCatalog({ supplierId, name, code, qty, unit, note, categoryId, createInCatalog: true });
  resetManualEntryForm();
}

// --- Modal: "Slična stavka postoji" ---
const similarItemModal = document.getElementById("similar-item-modal");
function openSimilarItemModal(existingName, newName) {
  document.getElementById("similar-item-existing-name").textContent = existingName;
  document.getElementById("similar-item-new-name").textContent = newName;
  similarItemModal.classList.remove("hidden");
}
function closeSimilarItemModal() {
  similarItemModal.classList.add("hidden");
  pendingSimilarItem = null;
}
document.getElementById("close-similar-item-modal").addEventListener("click", closeSimilarItemModal);
document.getElementById("similar-item-discard-btn").addEventListener("click", () => {
  toast(t("toast_item_discarded"), "info");
  closeSimilarItemModal();
});
document.getElementById("similar-item-add-btn").addEventListener("click", () => {
  if (!pendingSimilarItem) return;
  const { supplierId, name, code, qty, unit, note, categoryId } = pendingSimilarItem;
  addManualItemToCartAndOptionallyCatalog({ supplierId, name, code, qty, unit, note, categoryId, createInCatalog: true });
  closeSimilarItemModal();
  resetManualEntryForm();
});

// DODAJ IZ KATALOGA — minorna (npr. sintaksna) razlika: umesto unetog naziva uzima se postojeći
// artikal iz kataloga, povezuje se sa njim (naziv i JM iz kataloga), bez novog upisa u katalog.
// Šifra se dopuni samo ako je katalog nema; postojeća šifra se ne prepisuje.
document.getElementById("similar-item-catalog-btn").addEventListener("click", () => {
  if (!pendingSimilarItem) return;
  const { supplierId, code, qty, unit, note, existingProduct } = pendingSimilarItem;
  const finalCode = existingProduct.code || code || "";
  if (code && !existingProduct.code) {
    updateProduct(companyId, supplierId, existingProduct.id, { code }).then(() => { existingProduct.code = code; }).catch((err) => console.error(err));
  }
  addManualItemToCartAndOptionallyCatalog({
    supplierId, name: existingProduct.name, qty, unit: existingProduct.unit || unit, note,
    productId: existingProduct.id, code: finalCode, createInCatalog: false,
  });
  closeSimilarItemModal();
  resetManualEntryForm();
});

// --- Modal: "Artikal je pasiviziran" — ponuda ponovne aktivacije pri slobodnom unosu ---
const reactivateModal = document.getElementById("reactivate-item-modal");
let pendingReactivation = null; // { supplierId, name, code, qty, unit, note, categoryId, product, type: "exact"|"similar" }

function openReactivateModal(pending) {
  pendingReactivation = pending;
  document.getElementById("reactivate-item-text").textContent = t(pending.type === "exact" ? "reactivate_item_text_exact" : "reactivate_item_text_similar");
  document.getElementById("reactivate-item-existing-name").textContent = pending.product.name;
  document.getElementById("reactivate-item-new-name").textContent = pending.name;
  // "Dodaj kao novi" ima smisla samo kad je naziv samo SLIČAN; za identičan bi pravio duplikat.
  document.getElementById("reactivate-item-new-btn").classList.toggle("hidden", pending.type === "exact");
  reactivateModal.classList.remove("hidden");
}
function closeReactivateModal() {
  reactivateModal.classList.add("hidden");
  pendingReactivation = null;
}
document.getElementById("close-reactivate-item-modal").addEventListener("click", closeReactivateModal);
document.getElementById("reactivate-item-discard-btn").addEventListener("click", () => {
  toast(t("toast_item_discarded"), "info");
  closeReactivateModal();
});
document.getElementById("reactivate-item-new-btn").addEventListener("click", () => {
  if (!pendingReactivation) return;
  const { supplierId, name, code, qty, unit, note, categoryId } = pendingReactivation;
  addManualItemToCartAndOptionallyCatalog({ supplierId, name, code, qty, unit, note, categoryId, createInCatalog: true });
  closeReactivateModal();
  resetManualEntryForm();
});
document.getElementById("reactivate-item-activate-btn").addEventListener("click", async (e) => {
  if (!pendingReactivation) return;
  const btn = e.currentTarget;
  const { supplierId, code, qty, unit, note, product } = pendingReactivation;
  btn.disabled = true;
  try {
    await setProductActive(companyId, supplierId, product.id, true, { name: product.name, actorName, actorUid: uidValue });
  } catch (err) {
    console.error(err);
    toast(t("toast_generic_error"), "error");
    btn.disabled = false;
    return; // modal ostaje otvoren — korisnik može ponovo ili da odbaci
  }
  btn.disabled = false;
  product.active = true;

  // Samo ako je isti dobavljač i dalje izabran, prebaci proizvod iz pasivnih u aktivne i osveži tabelu.
  if (document.getElementById("supplier-select").value === supplierId) {
    currentSupplierPassive = currentSupplierPassive.filter((x) => x.id !== product.id);
    currentSupplierCatalog.push(product);
    currentSupplierCatalog.sort((a, b) => (a.name || "").localeCompare(b.name || ""));
    refreshProductTableKeepingInput(supplierId);
  }

  // Isto kao kod tačnog poklapanja: dopuni šifru ako je katalog nema, ne prepisuj postojeću.
  const finalCode = product.code || code || "";
  if (code && !product.code) {
    updateProduct(companyId, supplierId, product.id, { code }).then(() => { product.code = code; }).catch((err) => console.error(err));
  }
  addManualItemToCartAndOptionallyCatalog({
    supplierId, name: product.name, qty, unit, note, productId: product.id, code: finalCode, createInCatalog: false, silent: true,
  });
  toast(t("toast_item_reactivated", { name: product.name }), "success");
  closeReactivateModal();
  resetManualEntryForm();
});

// --- Delivery locations ---
function renderDeliveryLocationOptions() {
  const host = document.getElementById("delivery-locations");
  const wasChecked = new Set(chosenDeliveryLocations.map((l) => l.locationId));
  const cards = [
    ...companyLocations.map((l) => ({ locationId: l.id, locationName: l.name, kind: "", badge: "" })),
    ...addedSupplierDests.map((d) => ({ ...d, badge: t("delivery_supplier_badge") })),
  ];
  if (!cards.length) { host.innerHTML = `<p class="muted">${t("no_company_locations_hint")}</p>`; return; }
  host.innerHTML = cards.map((l) => `
    <label class="checkbox-row" style="border:1px solid var(--line);border-radius:8px;padding:10px 12px;">
      <input type="checkbox" class="delivery-loc-check" value="${escapeHtml(l.locationId)}" data-name="${escapeHtml(l.locationName)}"
        ${l.kind === "supplier" ? `data-kind="supplier" data-supplier-id="${escapeHtml(l.supplierId)}" data-supplier-loc-id="${escapeHtml(l.supplierLocationId || "")}"` : ""}
        ${wasChecked.has(l.locationId) ? "checked" : ""} />
      <span>${escapeHtml(l.locationName)}</span>${l.badge ? ` <span class="badge">${escapeHtml(l.badge)}</span>` : ""}
    </label>
  `).join("");
  host.querySelectorAll(".delivery-loc-check").forEach((cb) => cb.addEventListener("change", () => { syncChosenFromDom(); applyAutoDeliveryLocation(); renderCart(); }));
  syncChosenFromDom();
}

function syncChosenFromDom() {
  const host = document.getElementById("delivery-locations");
  chosenDeliveryLocations = Array.from(host.querySelectorAll(".delivery-loc-check:checked")).map((c) => (
    c.dataset.kind === "supplier"
      ? { locationId: c.value, locationName: c.dataset.name, kind: "supplier", supplierId: c.dataset.supplierId, supplierLocationId: c.dataset.supplierLocId || "" }
      : { locationId: c.value, locationName: c.dataset.name }
  ));
  updateSupplierDestWarning();
}

// Padajuća lista dobavljača (odredište za povrat robe) — već dodati se ne nude ponovo.
function renderSupplierDestSelect() {
  const sel = document.getElementById("delivery-supplier-select");
  const added = new Set(addedSupplierDests.map((d) => d.locationId));
  const avail = supplierDestOptions.filter((d) => !added.has(d.locationId));
  sel.innerHTML = `<option value="">${t("delivery_supplier_placeholder")}</option>` +
    avail.map((d) => `<option value="${escapeHtml(d.locationId)}">${escapeHtml(d.locationName)}</option>`).join("");
}
document.getElementById("delivery-supplier-add").addEventListener("click", () => {
  const sel = document.getElementById("delivery-supplier-select");
  const opt = supplierDestOptions.find((d) => d.locationId === sel.value);
  if (!opt) return;
  addedSupplierDests.push(opt);
  chosenDeliveryLocations.push({ locationId: opt.locationId, locationName: opt.locationName, kind: "supplier", supplierId: opt.supplierId, supplierLocationId: opt.supplierLocationId });
  renderSupplierDestSelect();
  renderDeliveryLocationOptions();
  applyAutoDeliveryLocation();
  renderCart();
});

// Upozorenje (ne blokira): isti dobavljač je i odakle se roba preuzima i kamo se vraća.
function updateSupplierDestWarning() {
  const el = document.getElementById("delivery-supplier-warning");
  if (!el) return;
  const pickupIds = new Set(cart.map((i) => i.supplierId));
  const same = chosenDeliveryLocations.filter((l) => l.kind === "supplier" && pickupIds.has(l.supplierId));
  const names = [...new Set(same.map((l) => suppliers.find((s) => s.id === l.supplierId)?.name || l.locationName))];
  el.style.display = names.length ? "" : "none";
  el.textContent = names.length ? t("delivery_supplier_same_warning", { names: names.join(", ") }) : "";
}

// Kada je izabrana tačno jedna lokacija isporuke, automatski je dodeli svim artiklima u listi
// (bez potrebe za ručnim biranjem po artiklu). Kad ih ima više, ostaje ručni izbor po artiklu.
function applyAutoDeliveryLocation() {
  if (chosenDeliveryLocations.length === 1) {
    const only = chosenDeliveryLocations[0];
    cart.forEach((item) => {
      item.deliveryLocationId = only.locationId;
      item.deliveryLocationName = only.locationName;
    });
  }
}

// Dovodi lokacije preuzimanja u stavkama u red (npr. posle učitavanja šablona): jedna lokacija
// dobavljača -> postavi je; više lokacija -> ostavi prazno dok korisnik ne izabere u zaglavlju dobavljača.
async function normalizeCartPickup() {
  const ids = [...new Set(cart.map((i) => i.supplierId))];
  await Promise.all(ids.map((id) => loadSupplierLocs(id).catch(() => [])));
  cart.forEach((item) => {
    const locs = supplierLocsCache[item.supplierId] || [];
    if (!locs.length) { if (!item.pickupLocationId) { item.pickupLocationId = "any"; item.pickupLocationName = t("any_location"); } return; }
    const valid = locs.find((l) => l.id === item.pickupLocationId);
    if (valid) { item.pickupLocationName = valid.name; return; }
    if (locs.length === 1) { item.pickupLocationId = locs[0].id; item.pickupLocationName = locs[0].name; }
    else { item.pickupLocationId = ""; item.pickupLocationName = ""; }
  });
}

// Prva stavka kojoj nedostaje lokacija preuzimanja, ili null.
function findSupplierMissingPickup() {
  for (const item of cart) {
    const locs = supplierLocsCache[item.supplierId] || [];
    if (!item.pickupLocationId || (item.pickupLocationId === "any" && locs.length > 0)) return item;
  }
  return null;
}

// --- Cart rendering ---
// Stavke grupisane po dobavljaču (redosled prikaza). Isti redosled se koristi i za redne
// brojeve u listi i pri slanju narudžbenice, da brojevi ostanu isti i posle slanja.
function getCartInDisplayOrder() {
  const bySupplier = new Map();
  cart.forEach((i) => {
    if (!bySupplier.has(i.supplierId)) bySupplier.set(i.supplierId, []);
    bySupplier.get(i.supplierId).push(i);
  });
  return Array.from(bySupplier.values()).flat();
}

// Izbor lokacije preuzimanja u zaglavlju grupe dobavljača (samo kad dobavljač ima više lokacija);
// važi za sve artikle tog dobavljača u narudžbenici.
function supplierPickupSelectHtml(supplierId, items) {
  const locs = supplierLocsCache[supplierId] || [];
  if (locs.length < 2) return "";
  const ids = new Set(items.map((i) => i.pickupLocationId));
  const current = ids.size === 1 ? [...ids][0] : "";
  const invalid = !locs.some((l) => l.id === current);
  return `<select class="supplier-pickup${invalid ? " field-error" : ""}" data-supplier-id="${escapeHtml(supplierId)}" title="${t("pickup_location_label")}">` +
    `<option value="">${t("pickup_choose_placeholder")}</option>` +
    locs.map((l) => `<option value="${l.id}"${l.id === current ? " selected" : ""}>${escapeHtml(l.name)}</option>`).join("") +
    `</select>`;
}

function renderCart() {
  updateSupplierDestWarning();
  const host = document.getElementById("cart-host");
  if (!cart.length) { host.innerHTML = `<p class="muted">${t("no_items_added_yet")}</p>`; return; }

  const bySupplier = {};
  cart.forEach((i) => { (bySupplier[i.supplierId] ||= { name: i.supplierName, items: [] }).items.push(i); });

  // Kad je izabrana samo jedna lokacija isporuke, ona se automatski dodeljuje svim artiklima
  // i ne prikazuje se poseban izbor po artiklu. Kad ih ima više, izbor po artiklu je obavezan.
  const needsManualDeliveryPick = chosenDeliveryLocations.length > 1;
  const deliveryOptions = chosenDeliveryLocations.length
    ? chosenDeliveryLocations.map((l) => `<option value="${l.locationId}">${escapeHtml(l.locationName)}</option>`).join("")
    : `<option value="">${t("choose_delivery_location_placeholder")}</option>`;

  // Redni brojevi teku neprekidno kroz sve grupe dobavljača (1, 2, 3...), kao u detalju narudžbenice.
  const rowNumber = {};
  getCartInDisplayOrder().forEach((i, idx) => { rowNumber[i.tempId] = idx + 1; });

  host.innerHTML = Object.entries(bySupplier).map(([supplierId, group]) => `
    <div class="supplier-block">
      <div class="supplier-block-head"><h3>${escapeHtml(group.name)}</h3>${supplierPickupSelectHtml(supplierId, group.items)}<span class="muted">${t("items_count", { count: group.items.length })}</span></div>
      ${group.items.map((item) => `
        <div class="item-row" data-temp-id="${item.tempId}" style="grid-template-columns:32px 80px 1.5fr 90px 110px 1fr 90px auto;">
          <span class="cart-row-num muted" style="text-align:right;font-weight:600;">${rowNumber[item.tempId]}.</span>
          <input type="text" class="cart-code mono" value="${escapeHtml(item.code || "")}" placeholder="${t('code_optional_placeholder')}" />
          <div>
            <input type="text" class="cart-name" value="${escapeHtml(item.productName)}" style="width:100%;font-weight:600;" />
            ${item.manualEntry ? ` <span class="badge badge-gray">${t("manual_entry_badge")}</span>` : ""}
            <div class="muted" style="font-size:12px;">${item.pickupLocationId ? escapeHtml(item.pickupLocationName) : `<span class="field-error-text">⚠ ${t("pickup_not_selected")}</span>`}</div>
          </div>
          <input type="number" min="1" step="1" value="${item.quantity}" class="cart-qty" />
          <span class="muted">${escapeHtml(item.unit)}</span>
          <input type="text" value="${escapeHtml(item.note)}" placeholder="${t('note')}" class="cart-note" />
          ${needsManualDeliveryPick
            ? `<select class="cart-delivery">${deliveryOptions}</select>`
            : `<span class="muted" title="${escapeHtml(item.deliveryLocationName || "")}">${escapeHtml(item.deliveryLocationName || "—")}</span>`}
          <button class="btn btn-sm btn-danger" data-remove="${item.tempId}">✕</button>
        </div>
      `).join("")}
    </div>
  `).join("");

  host.querySelectorAll("select.supplier-pickup").forEach((sel) => {
    sel.addEventListener("change", () => {
      const locs = supplierLocsCache[sel.dataset.supplierId] || [];
      const loc = locs.find((l) => l.id === sel.value);
      cart.filter((i) => i.supplierId === sel.dataset.supplierId).forEach((i) => {
        i.pickupLocationId = loc ? loc.id : ""; i.pickupLocationName = loc ? loc.name : "";
      });
      renderCart();
    });
  });

  // Preselect delivery values + wire events
  cart.forEach((item) => {
    const row = host.querySelector(`.item-row[data-temp-id="${item.tempId}"]`);
    if (!row) return;
    const deliverySelect = row.querySelector(".cart-delivery");
    if (deliverySelect) {
      deliverySelect.value = item.deliveryLocationId || "";
      deliverySelect.addEventListener("change", (e) => {
        const opt = e.target.options[e.target.selectedIndex];
        item.deliveryLocationId = e.target.value;
        item.deliveryLocationName = opt ? opt.textContent : "";
      });
    }
    row.querySelector(".cart-qty").addEventListener("input", (e) => {
      // Količina ne sme ostati prazna/0/decimalna — dok korisnik kuca, prihvati samo
      // pozitivne cele brojeve; nevalidan unos (prazno, 0, minus, decimala) zadrži
      // poslednju važeću vrednost do blur-a, kad se polje svakako vraća na item.quantity.
      const val = Number(e.target.value);
      if (Number.isInteger(val) && val >= 1) { item.quantity = val; }
    });
    row.querySelector(".cart-qty").addEventListener("blur", (e) => {
      item.quantity = normalizeQuantity(e.target.value, item.quantity);
      e.target.value = item.quantity;
    });
    row.querySelector(".cart-note").addEventListener("input", (e) => { item.note = e.target.value; });
    // Šifra i naziv se mogu ispraviti i ovde (npr. kad se šifra slučajno slepi sa
    // nazivom pri slobodnom unosu) — na blur se ispravka upisuje i u katalog
    // dobavljača ako je stavka povezana sa postojećim proizvodom, da se ne ponavlja.
    row.querySelector(".cart-code").addEventListener("input", (e) => { item.code = e.target.value; });
    row.querySelector(".cart-name").addEventListener("input", (e) => { item.productName = e.target.value; });
    row.querySelector(".cart-code").addEventListener("blur", () => syncItemCorrectionToCatalog(item));
    row.querySelector(".cart-name").addEventListener("blur", () => syncItemCorrectionToCatalog(item));
    row.querySelector("button[data-remove]").addEventListener("click", () => {
      cart = cart.filter((i) => i.tempId !== item.tempId);
      renderCart();
    });
  });
}

// Ako je stavka povezana sa proizvodom iz kataloga i korisnik je ovde ispravio
// šifru/naziv, upiši ispravku i u katalog dobavljača (ne dira stavke bez productId
// — ručni unos koji nikad nije katalogizovan).
function syncItemCorrectionToCatalog(item) {
  if (!item.productId) return;
  const catalogEntry = currentSupplierCatalog.find((p) => p.id === item.productId);
  const currentCode = catalogEntry?.code || "";
  const currentName = catalogEntry?.name || "";
  const newName = item.productName.trim() || currentName;
  if (item.code === currentCode && newName === currentName) return;
  updateProduct(companyId, item.supplierId, item.productId, { code: item.code, name: newName })
    .then(() => {
      if (catalogEntry) { catalogEntry.code = item.code; catalogEntry.name = newName; }
      toast(t("toast_catalog_entry_updated", { name: newName }), "success");
    })
    .catch((err) => console.error(err));
}

// --- Template loading ---
document.getElementById("template-select").addEventListener("change", async (e) => {
  const id = e.target.value;
  if (!id) return;
  const templates = await getTemplates(companyId);
  const tpl = templates.find((tp) => tp.id === id);
  if (!tpl) return;
  cart = tpl.items.map((i) => ({ ...i, tempId: uid("item"), deliveryLocationId: chosenDeliveryLocations[0]?.locationId || "", deliveryLocationName: chosenDeliveryLocations[0]?.locationName || "" }));
  await normalizeCartPickup();
  toast(t("toast_loaded_from_template", { name: tpl.name }), "success");
  renderCart();
});

document.getElementById("save-as-type").addEventListener("change", (e) => {
  document.getElementById("recurring-days").classList.toggle("hidden", e.target.value !== "ponavljajuca");
});

// --- Submit ---
document.getElementById("submit-order").addEventListener("click", async () => {
  if (!cart.length) { toast(t("toast_add_at_least_one_item"), "error"); return; }
  const missingName = cart.find((i) => !i.productName || !i.productName.trim());
  if (missingName) { toast(t("toast_enter_item_name"), "error"); return; }
  const invalidQty = cart.find((i) => !(i.quantity > 0));
  if (invalidQty) { toast(t("toast_invalid_quantity", { name: invalidQty.productName }), "error"); return; }
  await normalizeCartPickup();
  const missingPickup = findSupplierMissingPickup();
  if (missingPickup) {
    toast(t("toast_select_pickup_for", { name: missingPickup.supplierName }), "error");
    renderCart();
    const sel = document.querySelector(`select.supplier-pickup[data-supplier-id="${CSS.escape(missingPickup.supplierId)}"]`);
    if (sel) { sel.scrollIntoView({ block: "center", behavior: "smooth" }); sel.focus(); }
    return;
  }
  if (!chosenDeliveryLocations.length) { toast(t("toast_select_at_least_one_delivery_location"), "error"); return; }
  const missingDelivery = cart.find((i) => !i.deliveryLocationId);
  if (missingDelivery) { toast(t("toast_select_delivery_location_for", { name: missingDelivery.productName }), "error"); return; }
  const isporucilacSelect = document.getElementById("isporucilac-select");
  if (assignmentMode === "narucilac_bira" && !isporucilacSelect.value) {
    toast(t("toast_select_fulfiller"), "error"); return;
  }

  const priority = document.querySelector('input[name="priority"]:checked').value;
  const requestedByName = document.getElementById("requested-by").value.trim();
  const btn = document.getElementById("submit-order");
  btn.disabled = true;

  try {
    const items = getCartInDisplayOrder().map(({ tempId, ...rest }) => rest);
    const chosenOpt = isporucilacSelect.options[isporucilacSelect.selectedIndex];
    const { orderId, assignFailed } = await submitOrder(companyId, {
      createdByUid: uidValue, createdByName: actorName, priority, requestedByName, items,
      deliveryLocations: chosenDeliveryLocations, assignmentMode,
    }, {
      assignedTo: assignmentMode === "narucilac_bira" && isporucilacSelect.value ? { uid: isporucilacSelect.value, name: chosenOpt.textContent } : null,
      actorName,
    });
    if (assignFailed) toast(t("toast_order_created_not_assigned"), "error");

    const saveAsType = document.getElementById("save-as-type").value;
    const saveAsName = document.getElementById("save-as-name").value.trim();
    if (saveAsType && saveAsName) {
      const recurringDays = Array.from(document.querySelectorAll(".recur-day:checked")).map((c) => c.value);
      await saveTemplate(companyId, { name: saveAsName, type: saveAsType, items, ownerUid: uidValue, recurringDays, actorName });
    }

    toast(t("toast_order_submitted"), "success");
    window.location.replace(`./order-detail.html?order=${orderId}`); // replace: obrazac nove narudžbine ne ostaje u istoriji, pa "Nazad" vodi na prethodnu listu
  } catch (err) {
    console.error(err);
    toast(t("toast_order_submit_error"), "error");
    btn.disabled = false;
  }
});
