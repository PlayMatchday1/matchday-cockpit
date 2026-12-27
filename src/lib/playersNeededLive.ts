import "server-only";
/* IS THIS MATCH STILL FILLING, asked of the backend (GET admin/matches/:id/players-needed). One read, and only for a
 * match the API itself marks holdRules: no other match can be waiting, so every other match, and every match on an
 * API without 1.93, costs nothing and behaves as it always has. */
import { apiGet, WriteFailedError } from "@/lib/matchdayStageApi";
import type { PathEnv } from "@/lib/localMode";
import { pickPlayersNeeded, type NeededRead } from "@/lib/playersNeeded";

export async function readPlayersNeeded(env: PathEnv, id: string | number, match: object): Promise<NeededRead> {
  if ((match as Record<string, unknown>).holdRules !== true) return { state: "none" };
  try {
    const reading = pickPlayersNeeded(await apiGet<unknown>(env, `/admin/matches/${id}/players-needed`));
    return reading ? { state: "reading", reading } : { state: "none" };
  } catch (e) {
    if (e instanceof WriteFailedError && e.status === 404) return { state: "none" };
    return { state: "unreadable", error: e instanceof Error ? e.message : String(e) };
  }
}
