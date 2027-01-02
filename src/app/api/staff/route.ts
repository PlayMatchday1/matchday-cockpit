// GET /api/staff: the staff names pages need (owner pickers, who marked a review), so no browser reads app_users itself.
// An account held to one city gets ids and names, nothing else, and only of people it works with: its own city's and those with
// no city (head office). Another city's staff are left out (2027-01-02). Everyone else also gets what the pickers use: the email,
// and whether the person is an admin or opens Home. Never a phone number or a permission.
import { resolveSessionUser } from "@/lib/adminAuth";
import { confinedCity, isConfined, worksWith } from "@/lib/cityConfinement";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function staffFor(rows: Record<string, unknown>[], confined: boolean, city: string | null = null) {
  return rows.filter((r) => !confined || worksWith(r, city)).map((r) => confined
    ? { id: r.id, full_name: r.full_name ?? null }
    : { id: r.id, full_name: r.full_name ?? null, email: r.email, is_admin: r.is_admin === true, can_access_home: !isConfined(r) && (r.is_admin === true || r.can_access_home === true) })
    .sort((a, b) => String(a.full_name ?? "\uffff").localeCompare(String(b.full_name ?? "\uffff")));
}

export async function GET(req: Request) {
  const r = await resolveSessionUser(req);
  if (!r.ok) return Response.json({ error: r.error }, { status: r.status });
  const q = await r.supabase.from("app_users").select("*");
  if (q.error) return Response.json({ error: q.error.message }, { status: 500 });
  return Response.json({ staff: staffFor(q.data as Record<string, unknown>[], isConfined(r.row), confinedCity(r.row)) }, { headers: { "Cache-Control": "no-store" } });
}
