// MATCHDAY'S OWN WORDS FROM A REFUSAL (Ryan, 2026-11-07). A rejected write carries the first 200
// characters of MatchDay's body (WriteFailedError.bodySnippet). The usual shape is JSON with
// `message` (a string, or a list of strings from validation) or `error`; anything else that is short
// plain text is returned as-is; HTML or nothing is null. PURE.

export function matchdayMessage(snippet: string | null | undefined): string | null {
  const s = (snippet ?? "").trim();
  if (!s) return null;
  try {
    const j = JSON.parse(s) as Record<string, unknown>;
    const m = j.message ?? j.error;
    if (Array.isArray(m)) { const t = m.filter((x) => typeof x === "string").join("; ").trim(); return t || null; }
    if (typeof m === "string" && m.trim()) return m.trim();
    return null;
  } catch {
    return s.startsWith("<") ? null : s.slice(0, 200);
  }
}

/** MatchDay's errorCode from the same snippet ("TOURNAMENT_MAX_BELOW_MIN"), or null. Read by pattern, so a
 *  body cut off at 200 characters still gives its code. PURE. */
export function matchdayErrorCode(snippet: string | null | undefined): string | null {
  return /"errorCode"\s*:\s*"([A-Z0-9_]+)"/.exec(snippet ?? "")?.[1] ?? null;
}

/* FAKE_PLAYERS_AT_LIMIT (backend-193 docs/1.93-plan.md section 27): a hand add of fake players on a match
 * waiting for its minimum, past one short of that minimum, answers 403 with a full sentence ("This match
 * needs 10 real players to be made and has 4. ..."). The screens show that sentence as it is. Null for any
 * other refusal, or when the sentence did not come whole. PURE. */
export const FAKE_PLAYERS_AT_LIMIT = "FAKE_PLAYERS_AT_LIMIT";
export function fakeLimitSentence(snippet: string | null | undefined): string | null {
  if (matchdayErrorCode(snippet) !== FAKE_PLAYERS_AT_LIMIT) return null;
  try {
    const m = (JSON.parse((snippet ?? "").trim()) as Record<string, unknown>).message;
    return typeof m === "string" && m.trim() ? m.trim() : null;
  } catch { return null; }
}
