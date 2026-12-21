// Vidljivost narudžbina za naručioce (companies/{id}: ordererVisibility, ordererVisibilityMap).
// Određuje samo šta se PRIKAZUJE; ko sme šta da menja određuju firestore.rules.
// Vraća null (sve narudžbine firme) ili listu uid-ova (uvek uključuje svoj, najviše 30).
export function visibleUids(settings, uid) {
  const mode = settings?.ordererVisibility || "svoje";
  if (mode === "sve") return null;
  const extra = mode === "izbor" ? settings.ordererVisibilityMap?.[uid] || [] : [];
  return [...new Set([uid, ...extra])].slice(0, 30);
}
export const canSee = (settings, uid, ownerUid) => visibleUids(settings, uid)?.includes(ownerUid) ?? true;
