// ONE WARSAW MEMBER, for the panel: what the list does not carry. Read live from the MatchDay backend.
//   GET ?env=  -> the BLIK months paid and kept, the Stripe id when MatchDay sends one, and who wrote the comment.
// The player's strikes come from GET /api/lookup/{env}?id=, as for any member.
import { authenticateWarsaw } from "@/lib/warsawMembersAuth";
import { loadWarsaw, readHeld, readMonths } from "@/lib/warsawMembersData";
import { commentMeta } from "@/lib/membersPageData";
import { isBlik, isPastW, monthsLabel, monthsOf, paidLabel } from "@/lib/warsawMembers";
import { makeServerClient } from "@/lib/supabaseServer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function GET(req: Request, ctx: { params: Promise<{ membershipId: string }> }) {
  const auth = await authenticateWarsaw(req, "see");
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const { membershipId } = await ctx.params;
  const env = new URL(req.url).searchParams.get("env");
  if (!/^\d+$/.test(membershipId)) return Response.json({ error: "membershipId must be numeric" }, { status: 400 });
  if (env !== "production" && env !== "staging") return Response.json({ error: "env must be production or staging" }, { status: 400 });
  try {
    const id = Number(membershipId), list = await loadWarsaw(env);
    const row = list.live ? list.rows.find((r) => r.membershipId === id) : undefined;
    if (!row) return Response.json({ error: `Membership ${id} is not in Warsaw's member list.` }, { status: 404 });
    const [held, months, comment] = await Promise.all([
      isPastW(row) ? null : readHeld(env, row.userId, id),
      isBlik(row) ? readMonths(env, row.userId) : null,
      commentMeta(makeServerClient(), env, id),
    ]);
    const m = months ? monthsOf(months, id) : null;
    return Response.json({
      onRecord: !!held, stripeId: held?.stripeId ?? null,
      months: m && { label: monthsLabel(m, row.timeZone, Date.now()), paid: paidLabel(m) }, comment,
    });
  } catch (e) { return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 502 }); }
}
