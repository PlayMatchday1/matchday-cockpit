import "server-only";
/* THE WARSAW VIEW'S LIST, SEARCH, CSV AND CITY SETTINGS, from rows read live (warsawMembersData). The route
 * /api/membership/warsaw asks who is calling first; this answers. */
import { loadWarsaw, readFine, readPlan } from "./warsawMembersData";
import type { MatchdayEnv } from "./matchdayStageApi";
import { isSortKey, pageOf, searchMembers, sortRows, type Sort } from "./membersPageModel";
import { fold, inWTab, kindSplit, warsawCsv, wCounts, wView, W_TABS, type WarsawView, type WTab } from "./warsawMembers";

const why = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

export async function warsawList(env: MatchdayEnv, p: URLSearchParams, canEdit: boolean): Promise<Response> {
  const now = Date.now();
  try {
    const list = await loadWarsaw(env, p.get("fresh") === "1");
    if (!list.live) return Response.json({ live: false });
    const counts = wCounts(list.rows, now);
    if (p.get("status") === "1") return Response.json({ live: true, count: counts.current });

    const [plan, fine] = await Promise.allSettled([readPlan(env), readFine(env)]);
    const planCents = plan.status === "fulfilled" ? plan.value.cents : null;
    const sk = p.get("sort");
    const asked: Sort | null = isSortKey(sk) ? { key: sk, dir: p.get("dir") === "desc" ? "desc" : "asc" } : null;
    const views = (rows: typeof list.rows) => rows.map((r) => wView(r, planCents, now));
    const csv = (rows: WarsawView[], name: string) => new Response(warsawCsv(rows), { headers: {
      "Content-Type": "text/csv; charset=utf-8", "Cache-Control": "no-store",
      "Content-Disposition": `attachment; filename="${name}-${new Date(now).toISOString().slice(0, 10)}.csv"` } });

    const q = (p.get("q") ?? "").trim();
    if (q) {
      const byId = new Map(list.rows.map((r) => [r.membershipId, r]));
      const hits = searchMembers(list.rows.map((r) => ({ ...r, firstName: fold(r.firstName ?? ""), lastName: fold(r.lastName ?? "") })), fold(q));
      const found = views(hits.map((h) => byId.get(h.membershipId)!));
      const ordered = asked ? sortRows(found, asked) : found;
      if (p.get("format") === "csv") return csv(ordered, "members-search-WAW");
      const pg = pageOf(ordered, Number(p.get("page") ?? 1));
      return Response.json({ live: true, mode: "search", q, sort: asked, summary: `${pg.total} member${pg.total === 1 ? "" : "s"} in Warsaw`, ...pg });
    }
    const tab: WTab = W_TABS.find((t) => t.tab === p.get("tab"))?.tab ?? "current";
    const sort: Sort = asked ?? (tab === "past" ? { key: "next", dir: "desc" } : { key: "since", dir: "asc" });
    const ordered = sortRows(views(list.rows.filter((r) => inWTab(r, tab, now))), sort);
    if (p.get("format") === "csv") return csv(ordered, `members-WAW-${tab}`);
    return Response.json({
      live: true, mode: "list", tab, counts, split: kindSplit(list.rows), sort, readAt: list.readAt, canEdit,
      settings: {
        // `off`: MatchDay says there is no price. Never shown on a failed read, which is an error instead.
        planCents, off: plan.status === "fulfilled" && planCents == null,
        fineCents: fine.status === "fulfilled" ? fine.value.cents : null, noFine: fine.status === "fulfilled" && fine.value.cents == null,
        errors: [...(plan.status === "rejected" ? [`member price: ${why(plan.reason)}`] : []), ...(fine.status === "rejected" ? [`strike fine: ${why(fine.reason)}`] : [])],
      },
      ...pageOf(ordered, Number(p.get("page") ?? 1)),
    });
  } catch (e) { return Response.json({ error: `Could not read Warsaw's members: ${why(e)}` }, { status: 502 }); }
}
