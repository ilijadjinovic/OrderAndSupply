import { requireAuth } from "./auth.js";
import { renderNav } from "./nav.js";
import { loadLang, t } from "./i18n.js";
import { getCompanySettings, updateCompanySettings } from "./settings.js";
import { getNarucioci } from "./users.js";
import { toast, ROLES, escapeHtml } from "./utils.js";

await loadLang();
let companyId, actorName, visLoaded = false;

requireAuth([ROLES.ADMIN], async (user, profile) => {
  companyId = profile.companyId; actorName = profile.name;
  renderNav({ companyId, uid: user.uid, profile });

  const s = await getCompanySettings(companyId);
  if (!s) return;
  document.getElementById("s-name").value = s.name || "";
  document.getElementById("s-pib").value = s.pib || "";
  document.getElementById("s-address").value = s.address || "";
  document.getElementById("s-phone").value = s.phone || "";
  document.getElementById("s-hours").value = s.workingHours || "";
  document.getElementById("s-currency").value = s.currency || "RSD";
  document.getElementById("s-language").value = s.language || "sr";
  document.getElementById("s-assignment").value = s.assignmentMode || "admin_bira";
  document.getElementById("s-gps").checked = !!s.gpsTrackingEnabled;

  const mode = document.getElementById("s-visibility"), host = document.getElementById("vis-list");
  mode.value = s.ordererVisibility || "svoje";
  const people = await getNarucioci(companyId);
  const map = s.ordererVisibilityMap || {};
  host.innerHTML = people.map((p) => `
    <fieldset data-uid="${escapeHtml(p.uid)}" style="margin-bottom:10px;"><legend><strong>${escapeHtml(p.name)}</strong></legend>
    ${people.filter((o) => o.uid !== p.uid).map((o) => `<label style="display:inline-block;margin-right:16px;"><input type="checkbox" value="${escapeHtml(o.uid)}" ${(map[p.uid] || []).includes(o.uid) ? "checked" : ""} style="width:auto;" /> ${escapeHtml(o.name)}</label>`).join("")}
    </fieldset>`).join("");
  const sync = () => host.classList.toggle("hidden", mode.value !== "izbor");
  mode.addEventListener("change", sync); sync();
  visLoaded = true;
});

document.getElementById("settings-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const visibility = !visLoaded ? {} : {
    ordererVisibility: document.getElementById("s-visibility").value,
    ordererVisibilityMap: Object.fromEntries(Array.from(document.querySelectorAll("#vis-list fieldset"), (f) =>
      [f.dataset.uid, Array.from(f.querySelectorAll("input:checked"), (i) => i.value).slice(0, 29)])),
  };
  await updateCompanySettings(companyId, {
    ...visibility,
    name: document.getElementById("s-name").value.trim(),
    pib: document.getElementById("s-pib").value.trim(),
    address: document.getElementById("s-address").value.trim(),
    phone: document.getElementById("s-phone").value.trim(),
    workingHours: document.getElementById("s-hours").value.trim(),
    currency: document.getElementById("s-currency").value,
    language: document.getElementById("s-language").value,
    assignmentMode: document.getElementById("s-assignment").value,
    gpsTrackingEnabled: document.getElementById("s-gps").checked,
  }, actorName);
  toast(t("toast_settings_saved"), "success");
});
