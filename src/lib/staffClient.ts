import { supabase } from "./supabase";
/** One staff member as /api/staff sends them. For an account held to one city only id and full_name are there. */
export type StaffName = { id: string; full_name: string | null; email: string; is_admin: boolean; can_access_home: boolean };
export async function readStaff(): Promise<StaffName[]> {
  const { data } = await supabase.auth.getSession();
  const r = await fetch("/api/staff", { headers: { Authorization: `Bearer ${data.session?.access_token ?? ""}` } });
  const j = (await r.json().catch(() => ({}))) as { staff?: StaffName[]; error?: string };
  if (!r.ok || !j.staff) throw new Error(j.error ?? `Staff names: HTTP ${r.status}`);
  return j.staff;
}
