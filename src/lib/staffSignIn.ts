import "server-only";
/* A STAFF MEMBER'S SIGN-IN, WITH SIGN-UPS TURNED OFF IN SUPABASE (Ryan, 2027-01-02).
 *
 * The login page asks for a code with shouldCreateUser: false. For a sign-in that exists but was never confirmed, Supabase
 * treats that request as a sign-up, which is now refused. An emailed invite leaves the sign-in unconfirmed until its link is
 * opened, so a new person who went to the login page instead could never get in, and Re-send failed the same way.
 * So a staff sign-in is made, by an admin, already confirmed: the code sent to their address is what proves it is theirs. */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

type AuthUserLite = { id: string; email?: string; email_confirmed_at?: string | null };

/** The sign-in with this address, or null. A failed read throws: "could not look" is never "has none". */
export async function findAuthUser(
  admin: { listUsers: (p: { page: number; perPage: number }) => Promise<{ data: { users: AuthUserLite[] } | null; error?: { message: string } | null }> },
  email: string,
): Promise<AuthUserLite | null> {
  const target = email.toLowerCase();
  // Paged rather than a single big fetch: listUsers caps perPage, and a silent truncation here
  // would report "no auth user" for somebody who has one — which is the failure this route exists
  // to stop, in a new costume.
  for (let page = 1; page <= 20; page++) {
    const { data, error } = await admin.listUsers({ page, perPage: 200 });
    if (error) throw new Error(`sign-ins could not be read: ${error.message}`);
    const users = data?.users ?? [];
    const hit = users.find((u) => (u.email ?? "").toLowerCase() === target);
    if (hit) return hit;
    if (users.length < 200) break;
  }
  return null;
}

export async function findAuthUserByEmail(admin: Parameters<typeof findAuthUser>[0], email: string): Promise<string | null> {
  return (await findAuthUser(admin, email))?.id ?? null;
}

/** Make sure a staff address has a confirmed sign-in. ONLY for an address already on app_users: the caller checks. */
export async function readySignIn(sb: SupabaseClient, email: string, fullName?: string | null): Promise<{ ok: true; created: boolean; userId: string } | { ok: false; error: string }> {
  try {
    const u = await findAuthUser(sb.auth.admin, email);
    if (u?.email_confirmed_at) return { ok: true, created: false, userId: u.id };
    const r = u ? await sb.auth.admin.updateUserById(u.id, { email_confirm: true })
      : await sb.auth.admin.createUser({ email, email_confirm: true, ...(fullName ? { user_metadata: { full_name: fullName } } : {}) });
    if (r.error || !r.data.user) return { ok: false, error: r.error?.message ?? "no sign-in came back" };
    return { ok: true, created: !u, userId: r.data.user.id };
  } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
}

/** The same code email the login page asks for. Accepted is not delivered. */
export async function sendSignInCode(email: string): Promise<{ message: string; status?: number } | null> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim(), anonKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim();
  if (!url || !anonKey) return { message: "Supabase env not configured", status: 500 };
  const anon = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { error } = await anon.auth.signInWithOtp({ email, options: { shouldCreateUser: false } });
  return error ? { message: error.message ?? "", status: error.status } : null;
}
