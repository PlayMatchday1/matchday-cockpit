// FIELD OWNER (Field Ops > Owner, Ryan 2026-12-10): who on our team owns the relationship with a
// field. Stored in venue_owners (migration 0282), one row per field that has an owner; no row is
// Unassigned. Read and written only through /api/field-ops/board and /api/field-ops/write.
//
// PURE: no imports, so the bare node test runner can load it.

/** Who can be picked. Every Clubhouse account except service and test accounts (Ryan, 2026-12-10). */
export type StaffCandidateRow = { id?: unknown; email?: unknown; full_name?: unknown; is_service_account?: unknown };

export const E2E_EMAIL = "clubhouse-e2e@playmatchday.com";

export function isOwnerCandidate(row: StaffCandidateRow): boolean {
  if (row.is_service_account === true) return false;
  const email = String(row.email ?? "").trim().toLowerCase();
  if (!email || email === E2E_EMAIL) return false;
  const [local, domain = ""] = email.split("@");
  // A test account: a .test or invalid domain, or "test" in the address (staff-app-test@, e2e-test@).
  if (/\.test$/.test(domain) || /(^|\.)invalid(\.|$)/.test(domain)) return false;
  if (/test/.test(local)) return false;
  return true;
}

export type StaffOption = { id: string; name: string; initial: string };

export function staffName(row: StaffCandidateRow): string {
  const full = String(row.full_name ?? "").trim();
  if (full) return full;
  return String(row.email ?? "").split("@")[0] || "Unknown";
}

export function staffInitial(name: string): string {
  const c = name.trim().charAt(0);
  return c ? c.toUpperCase() : "?";
}

/** The dropdown, sorted by name. */
export function staffOptions(rows: StaffCandidateRow[]): StaffOption[] {
  return rows
    .filter(isOwnerCandidate)
    .map((r) => { const name = staffName(r); return { id: String(r.id), name, initial: staffInitial(name) }; })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The Owner filter at the top: all, mine, unassigned, or one person's id. */
export type OwnerFilter = "all" | "mine" | "unassigned" | string;

export function matchesOwnerFilter(ownerId: string | null, filter: OwnerFilter, meId: string | null): boolean {
  if (filter === "all") return true;
  if (filter === "unassigned") return ownerId == null;
  if (filter === "mine") return !!meId && ownerId === meId;
  return ownerId === filter;
}

/** The change_log sentence for an owner change. Names only, never an email. */
export function ownerChangeWords(before: string | null, after: string | null): { before: string; after: string } {
  return { before: before ?? "Unassigned", after: after ?? "Unassigned" };
}
