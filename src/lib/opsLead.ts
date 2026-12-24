// OPS LEAD: ONE ACCESS LEVEL FOR ALL OF MATCH OPS (Ryan, 2026-12-22).
//
// THE RULE. An Ops lead does everything in Ops: every page and every action under Match Ops (Daily Ops
// and Back Office), in every city, the same as an admin there. Finance, Growth, Tech, Home, Org and
// User access are NOT part of it and stay on their own boxes.
//
// WHY THIS FILE EXISTS. Deonna Garcia runs Ops and is not an admin. Every new check written as
// "admin, or a city manager for their city" shut her out again (Field Ops' pencil, 2026-12-10). The
// level is one column, app_users.is_ops_lead (migration 0288), and it reaches every check two ways:
//
//   1. withOpsLead(row), applied WHERE THE STAFF ROW IS LOADED (adminAuth.resolveSessionUser, crmAuth,
//      adminSession, useAuth in the browser): every Ops box reads as ticked, so every check that asks
//      for a box passes without knowing about this level.
//   2. isOpsAdmin(row), asked WHERE OPS USED TO ASK is_admin: an admin or an Ops lead.
//
// A NEW OPS CHECK MUST ASK isOpsAdmin (or the gate's isOpsAdmin), NEVER is_admin. scripts/ops-lead-test.ts
// lists every is_admin term left in the Ops files, each with its reason, and fails on a new one.
//
// NOT A WAY AROUND A BOUNDARY. A service account, a city manager and a city-confined account are never
// an Ops lead, whatever the column says: the city boundary and the machine-account refusal win.
//
// PURE: no imports, so the server gates, the browser and the bare node test runner all load it.

export type OpsLeadRow = Record<string, unknown>;

/** The column. Read off a row loaded with select("*"), never named in a query: code deploys before
 *  migrations apply, and a missing column must read as "not an Ops lead", not as an error. */
export const OPS_LEAD_COLUMN = "is_ops_lead";

/** Every Ops box on User access. An Ops lead's row reads as holding all of them. Finance, Growth, Tech,
 *  Home, Lifecycle and Org are not here. Membership is: the Members page is in Daily Ops. */
export const OPS_LEAD_GRANTS: readonly string[] = [
  "can_access_matchops", "can_access_chats", "can_access_membership",
  "can_edit_matches", "can_manage_players", "can_manage_promos", "can_edit_credits", "can_edit_memberships",
  "can_send_messages", "can_view_activity", "can_change_manager_pay", "can_teach_bot",
];

const E2E_SERVICE_EMAIL = "clubhouse-e2e@playmatchday.com";

export function isOpsLead(row: OpsLeadRow | null | undefined): boolean {
  if (!row || row[OPS_LEAD_COLUMN] !== true) return false;
  if (row.is_service_account === true || String(row.email ?? "").toLowerCase() === E2E_SERVICE_EMAIL) return false;
  if (row.is_city_manager === true) return false;
  if (String(row.city_identifier ?? "").trim() !== "") return false;
  return true;
}

/** THE OPS ADMIN CHECK: an admin, or an Ops lead. What every "admins only" inside Ops asks. */
export function isOpsAdmin(row: OpsLeadRow | null | undefined): boolean {
  return !!row && (row.is_admin === true || isOpsLead(row));
}

/** The row as every check should read it: unchanged unless it is an Ops lead's, then a copy with every
 *  Ops box ticked. Never sets is_admin, and never touches a box outside OPS_LEAD_GRANTS. */
export function withOpsLead<R extends OpsLeadRow>(row: R): R {
  if (!isOpsLead(row)) return row;
  const out: OpsLeadRow = { ...row };
  for (const k of OPS_LEAD_GRANTS) out[k] = true;
  return out as R;
}
