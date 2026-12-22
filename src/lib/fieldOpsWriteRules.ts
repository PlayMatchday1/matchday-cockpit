// FIELD OPS WRITE RULES. PURE: no imports, so the bare node test runner can load it.
//
// Who changes what on Field Ops (Ryan, 2026-12-10):
//   - Owner and "No document": anyone the Field Ops gate admits, inside their own city if confined.
//   - The field record (name, contact, capacity, link, area), Add field, Remove, and the schedule end
//     date: an admin or an Ops lead (opsLead.ts; the routes pass isOpsAdmin as isAdmin), in every city,
//     and a city manager, for their own city's fields only.
// The city boundary is applied by the route on the venue's own city, never on anything the browser sends.

export function canEditFieldRecords(who: { isAdmin: boolean; isCityManager: boolean }): boolean {
  return who.isAdmin || who.isCityManager;
}

/** The fields the Change Log may show by value. A contact's name and number are logged as "changed". */
export const FIELD_LOG_KEYS = ["venue_name", "city", "contact_name", "contact_number", "min_players", "max_players", "schedule_url", "neighborhood"] as const;
const HIDDEN = new Set(["contact_name", "contact_number"]);

export type FieldChange = { key: string; field: string; before: string | null; after: string | null };

const LABEL: Record<string, string> = {
  venue_name: "Field", city: "City", contact_name: "Field contact name", contact_number: "Field contact",
  min_players: "Min players", max_players: "Max players", schedule_url: "Schedule link", neighborhood: "Area",
};

const str = (v: unknown): string | null => (v == null || v === "" ? null : String(v));

/** The changed keys between two fin_venues rows, for the Change Log. Empty when nothing changed. */
export function fieldChanges(before: Record<string, unknown>, after: Record<string, unknown>): FieldChange[] {
  const out: FieldChange[] = [];
  for (const k of FIELD_LOG_KEYS) {
    const b = str(before[k]), a = str(after[k]);
    if (b === a) continue;
    out.push(HIDDEN.has(k)
      ? { key: k, field: LABEL[k], before: b == null ? null : "(set)", after: a == null ? null : "(changed)" }
      : { key: k, field: LABEL[k], before: b, after: a });
  }
  return out;
}

/** Only the keys that changed: the update body is the diff. */
export function diffPayload<T extends Record<string, unknown>>(before: Record<string, unknown>, payload: T): Partial<T> {
  const out: Partial<T> = {};
  for (const k of Object.keys(payload) as (keyof T)[]) if (str(before[k as string]) !== str(payload[k])) out[k] = payload[k];
  return out;
}
