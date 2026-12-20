// GET /api/matchday/{env}/categories: the match categories this environment's API accepts.
//
// READ-ONLY. The API has no categories endpoint, so this reads its public description
// (GET {origin}/api-docs-json, no token) and takes the `category` values listed on GET /admin/matches.
// Why that list is the right one is in src/lib/matchCategories.ts. The document is ~600 KB, so the
// answer is kept per environment for ten minutes; a failed read is not kept.
//
// Answer: { categories: string[] (enum values, the API's order, TOURNAMENT included as listed),
// source: "api" }, or 502 { error } when it cannot be read; the pickers then keep their fallback list.
import { authenticateMatchOpsRead } from "@/lib/matchOpsAuth";
import { apiDocsJson } from "@/lib/matchdayStageApi";
import { pathEnv, type PathEnv } from "@/lib/localMode";
import { categoriesFromApiDocs } from "@/lib/matchCategories";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const TTL_MS = 10 * 60 * 1000;
const kept = new Map<PathEnv, { at: number; categories: string[] }>();

export async function GET(req: Request, ctx: { params: Promise<{ env: string }> }) {
  const auth = await authenticateMatchOpsRead(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const { env: raw } = await ctx.params;
  const env = pathEnv(raw);
  if (!env) return Response.json({ error: `unknown environment ${JSON.stringify(raw)}` }, { status: 400 });

  const hit = kept.get(env);
  if (hit && Date.now() - hit.at < TTL_MS) {
    return Response.json({ categories: hit.categories, source: "api" }, { headers: { "Cache-Control": "no-store" } });
  }
  try {
    const categories = categoriesFromApiDocs(await apiDocsJson(env));
    if (!categories) {
      return Response.json({ error: "The API's description has no category list on GET /admin/matches." }, { status: 502 });
    }
    kept.set(env, { at: Date.now(), categories });
    return Response.json({ categories, source: "api" }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 502 });
  }
}
