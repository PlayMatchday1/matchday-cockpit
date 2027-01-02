// The Reviews page's "Replied" and "No reply needed" marks (review_replies). Moved off the browser 2027-01-02: the page is
// open to one-city accounts, and the table holds every city's marks. Who may use it is who may open Reviews; a one-city
// account reads and changes only marks on its own city's reviews. The city comes from the session, never the request.
import { resolveSessionUser } from "@/lib/adminAuth";
import { can } from "@/lib/capabilities";
import { assertConfinedRoute, confinedCity, isConfined } from "@/lib/cityConfinement";
import { cityManagerGate } from "@/lib/cityManagerAuth";
import { rawCityNamesFor } from "../route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const KINDS = ["replied", "no_reply_needed"];
type Mark = { review_id: number };
const no = (error: string, status: number) => Response.json({ error }, { status });

async function gate(req: Request) {
  const s = await resolveSessionUser(req);
  if (!s.ok) return { refused: no(s.error, s.status) };
  const route = assertConfinedRoute(s.row, req.url);
  if (!route.ok) return { refused: no(route.error, route.status) };
  const cm = cityManagerGate(s.row, s.email);
  if (!can(s.row, "matchops", s.email) && !cm.ok) return { refused: no("Reviews needs Match Ops access.", 403) };
  const city = confinedCity(s.row) ?? (cm.ok ? cm.cityIdentifier : null);
  if (isConfined(s.row) && !city) return { refused: no("Your account's city is not one the Clubhouse recognises.", 403) };
  const names = city ? rawCityNamesFor(city) : null;
  /** Which of these reviews the account may see. Null names: every city. */
  const mine = async (ids: number[]): Promise<Set<number>> => {
    if (!names) return new Set(ids);
    const out = new Set<number>();
    for (let i = 0; i < ids.length && names.length; i += 300) {
      const { data, error } = await s.supabase.from("mdapi_reviews").select("api_id").in("api_id", ids.slice(i, i + 300)).in("city_name", names);
      if (error) throw new Error(error.message);
      for (const r of data ?? []) out.add(Number((r as { api_id: number }).api_id));
    }
    return out;
  };
  return { s, mine };
}

export async function GET(req: Request) {
  const g = await gate(req);
  if ("refused" in g) return g.refused;
  try {
    const rows: Mark[] = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await g.s!.supabase.from("review_replies").select("review_id, replied_at, replied_by, kind, note").order("review_id").range(from, from + 999);
      if (error) return no(error.message, 500);
      rows.push(...((data ?? []) as Mark[]));
      if ((data ?? []).length < 1000) break;
    }
    const mine = await g.mine!(rows.map((r) => Number(r.review_id)));
    return Response.json({ replies: rows.filter((r) => mine.has(Number(r.review_id))) }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) { return no(e instanceof Error ? e.message : String(e), 500); }
}

async function change(req: Request, run: (sb: { from: (t: string) => unknown }, id: number, body: Record<string, unknown>, by: string) => Promise<{ error: { message: string } | null }>) {
  const g = await gate(req);
  if ("refused" in g) return g.refused;
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const id = Number(body?.reviewId);
  if (!body || !Number.isInteger(id) || id <= 0) return no("reviewId is required", 400);
  if (body.kind !== undefined && !KINDS.includes(String(body.kind))) return no("Unknown kind.", 400);
  try {
    if (!(await g.mine!([id])).has(id)) return no("That review is outside your city.", 403);
    const { error } = await run(g.s!.supabase as never, id, body, g.s!.row.id as string);
    return error ? no(error.message, 500) : Response.json({ ok: true });
  } catch (e) { return no(e instanceof Error ? e.message : String(e), 500); }
}

type Table = { upsert: (r: unknown, o: unknown) => Promise<{ error: { message: string } | null }>; delete: () => { eq: (c: string, v: unknown) => Promise<{ error: { message: string } | null }> } };
/** One mark per review; a second press keeps the first. The marker is the session's own person, never the request's. */
export const POST = (req: Request) => change(req, (sb, id, b, by) => (sb.from("review_replies") as Table)
  .upsert({ review_id: id, replied_by: by, kind: b.kind ?? "replied", note: typeof b.note === "string" && b.note.trim() ? b.note.trim().slice(0, 500) : null }, { onConflict: "review_id", ignoreDuplicates: true }));
export const DELETE = (req: Request) => change(req, (sb, id) => (sb.from("review_replies") as Table).delete().eq("review_id", id));
