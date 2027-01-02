import "server-only";
/* THE GATE ON EVERY WARSAW MEMBERS ROUTE. The staff row is read fresh on each request (resolveSessionUser), the
 * confined-route allowlist still applies, and warsawMembersAccess decides. View as stays read-only: applyViewAs
 * refuses every write before this runs. */
import { resolveSessionUser } from "./adminAuth";
import { assertConfinedRoute } from "./cityConfinement";
import { canEditWarsawMembers, canSeeWarsawMembers, NO_WARSAW_EDIT } from "./warsawMembersAccess";

export type WarsawAuth = { ok: true; email: string; userId: string; canEdit: boolean } | { ok: false; status: number; error: string };
export async function authenticateWarsaw(req: Request, need: "see" | "edit"): Promise<WarsawAuth> {
  const r = await resolveSessionUser(req);
  if (!r.ok) return r;
  const route = assertConfinedRoute(r.row, req.url);
  if (!route.ok) return route;
  const canEdit = canEditWarsawMembers(r.row, r.email);
  if (!canSeeWarsawMembers(r.row, r.email)) return { ok: false, status: 403, error: "You do not have access to Warsaw's members." };
  if (need === "edit" && !canEdit) return { ok: false, status: 403, error: NO_WARSAW_EDIT };
  return { ok: true, email: r.email, userId: r.row.id as string, canEdit };
}
