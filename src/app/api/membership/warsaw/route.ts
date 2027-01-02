// WARSAW ON THE MEMBERS PAGE: the list, search, CSV and city settings. Reads only.
//
//   GET ?env=&status=1                              is it live, and how many Current members (the city button)
//   GET ?env=&tab=current&page=1[&sort=&dir=]       one page of one status
//   GET ?env=&q=nowak&page=1                        search: Warsaw only, every status
//   …&format=csv                                    the same rows, every page
//   …&fresh=1                                       re-read after a change
//
// Every row and setting is read live from the MatchDay backend (warsawMembersData). { live: false } while the
// environment's backend does not have the endpoints: the page then shows no Warsaw button.
import { authenticateWarsaw } from "@/lib/warsawMembersAuth";
import { warsawList } from "@/lib/warsawList";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request) {
  const auth = await authenticateWarsaw(req, "see");
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const p = new URL(req.url).searchParams;
  const env = p.get("env");
  if (env !== "production" && env !== "staging") return Response.json({ error: "env must be production or staging" }, { status: 400 });
  return warsawList(env, p, auth.canEdit);
}
