// GET /api/view-as/db?p=<table?query>: a page's own read of the database during a View as, answered as the viewed person's
// (lib/viewAsDb.ts). Reads only: the proxy refuses any other method while viewing, and there is no other handler here. The
// read runs with the admin's own sign-in and the public key, so row security still applies to it.
import { resolveSessionUser } from "@/lib/adminAuth";
import { viewedRead } from "@/lib/viewAsDb";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const no = (message: string, status: number) => Response.json({ message, error: message, code: "VIEW_AS", details: null, hint: null }, { status, headers: { "Cache-Control": "no-store" } });

export async function GET(req: Request) {
  const r = await resolveSessionUser(req);
  if (!r.ok) return no(r.error, r.status);
  if (!r.viewAs) return no("This is for a View as only.", 409);
  const ask = viewedRead(new URL(req.url).searchParams.get("p") ?? "", r.row);
  if ("refuse" in ask) return no(ask.refuse, 403);
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!.trim(), key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!.trim();
  const h: Record<string, string> = { apikey: key, authorization: req.headers.get("authorization") ?? "" };
  for (const k of ["accept", "prefer", "range", "range-unit"]) { const v = req.headers.get(k); if (v) h[k] = v; }
  const res = await fetch(`${url}/rest/v1/${ask.path}`, { method: req.method === "HEAD" ? "HEAD" : "GET", headers: h, cache: "no-store" });
  const out: Record<string, string> = { "Cache-Control": "no-store", "content-type": res.headers.get("content-type") ?? "application/json" };
  const range = res.headers.get("content-range"); if (range) out["content-range"] = range;
  return new Response(req.method === "HEAD" ? null : await res.text(), { status: res.status, headers: out });
}
export const HEAD = GET;
