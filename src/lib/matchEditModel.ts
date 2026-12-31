// The ONE model behind the staging match editor: which fields are editable, how
// they're typed, and — critically — the single null-safe comparison that decides
// whether a field changed. The diff panel, the request builder, the server-side
// allowlist, and the tests all import `fieldChanged` from here, so they cannot
// drift. No "use client", no "server-only": shared by browser, route, and scripts.

// Fields editable through the match PUT (a proven partial update). NOT
// startDate/endDate (own action), scores/teamHomeId/teamAwayId (results), teams
// (separate endpoint), or id/updatedAt/relations.
//
// UNIT CORRECTION - autoCanceledMinutes is in MINUTES, not hours. The OpenAPI
// spec labels it "hours"; the spec is WRONG. Confirmed by Ryan, who operates the
// product. This is the authority order in action: observed behaviour and the
// operator's word beat the spec. Any control for this field is a minutes input;
// do not divide or multiply by 60. See docs/matchday-api-facts.md.
// PHASE 7: maxPlayerCount joins the modeled set. It is the total match-capacity
// cap and was surfaced to close the silent-cap bug (raising team size while the
// cap stays low silently limits signups — see docs/matchday-api-facts.md). It is
// NULLABLE, not a NUMERIC_KEY: for this field null and 0 are BOTH meaningful (the
// Soccer Central rule reads null/0 as "special event"), so a blank box must
// become null (not 0) and 0 must stay 0 — clearing it is a real change, unlike a
// blank price which is just a half-typed number.
export const EDITABLE_KEYS = [
  "name", "fieldId", "category", "type", "managerId", "secondManagerId", "description", "managerIntro",
  "registrationPrice", "additionalSpotPrice", "guestCount", "fakeSpotLeft36h", "fakeSpotLeft24h",
  "fakeSpotLeft12h", "fakeSpotLeft6h", "fakeSpotLeft3h", "autoCanceled", "autoCanceledMinutes",
  "minPlayerCount", "isFreeMember", "isAutoBump", "maxTeamSize2Team", "maxTeamSize4Team", "maxPlayerCount",
] as const;

/* ── FREE FIRST MATCH — DELIBERATELY NOT IN EDITABLE_KEYS ─────────────────────────────────────
 * `firstMatchFreeEnabled` (backend 1.89: ~/Code/backend-189 create-match.dto.ts:195, default true)
 * is ADMIN-ONLY and does NOT EXIST on production yet. EDITABLE_KEYS is read by MatchEditor (which
 * seeds a missing toggle as `false`, so an absent field would read as a change and send false), by
 * copyMatch and by the create route (which would carry an absent field into a POST body as null).
 * Every one of those would put the key on the wire against a backend that has no such column.
 *
 * So it is its own key, handled only by Match panel and the PUT route, and a match only HAS the
 * field when the API returned a real boolean for it. Absent means: no control, never sent. */
export const FIRST_MATCH_FREE_KEY = "firstMatchFreeEnabled" as const;
export function hasFirstMatchFree(m: Record<string, unknown> | null | undefined): boolean {
  return !!m && typeof m[FIRST_MATCH_FREE_KEY] === "boolean";
}

/* ── A COPY KEEPS THE SWITCH (Ryan, 2026-11-21) ───────────────────────────────────────────────
 * A switched-off field must stay off when its matches are copied, so both Clubhouse copy paths
 * (copyMatch.ts buildCopyBody, MatchEditor's Copy match) carry the source's value, and the create
 * route takes it. Turning the free match OFF stays admin-only (the PUT route, the field switch):
 * a non-admin create may carry `false` ONLY as a copy of a match that is off, which the route checks
 * on the live source named by `copiedFrom`. `true` is the backend default (schema @default(true)) and
 * is never a change. Production backend createMatch applies the same rule to the API account, which
 * is admin, so it is this function that enforces it for a Clubhouse user. */
export function firstMatchFreeOnCreate(
  value: unknown, isAdmin: boolean, sourceValue: boolean | null,
): { ok: true } | { ok: false; status: number; error: string } {
  if (value === undefined) return { ok: true };
  if (typeof value !== "boolean") return { ok: false, status: 400, error: `${FIRST_MATCH_FREE_KEY} must be true or false` };
  if (isAdmin || value === true) return { ok: true };
  if (sourceValue === false) return { ok: true };
  return {
    ok: false, status: 403,
    error: "Only an admin can create a match with the free first match off, unless it is a copy of a match that is already off.",
  };
}

// discountedPrice and normalPrice are here for DISPLAY only (a staged change reads "$8.00"): neither is in
// EDITABLE_KEYS, so no create, copy or seed ever carries one (src/lib/matchDiscount.ts).
export const MONEY_KEYS = new Set<string>(["registrationPrice", "additionalSpotPrice", "discountedPrice", "normalPrice"]);
export const TOGGLE_KEYS = new Set<string>(["autoCanceled", "isFreeMember", "isAutoBump"]);
export const NULLABLE_NUM = new Set<string>(["managerId", "secondManagerId", "maxPlayerCount"]);
// Non-nullable numeric fields. Empty ("") or non-numeric input for one of these is
// NOT a value the user is committing — it must never enter the diff or the body.
export const NUMERIC_KEYS = new Set<string>([
  "registrationPrice", "additionalSpotPrice", "guestCount", "minPlayerCount", "autoCanceledMinutes",
  "maxTeamSize2Team", "maxTeamSize4Team", "fakeSpotLeft36h", "fakeSpotLeft24h", "fakeSpotLeft12h", "fakeSpotLeft6h", "fakeSpotLeft3h",
]);

// True when a value is not a usable number: "", null/undefined, NaN, or a string
// that doesn't parse. The editor stores "" for a cleared numeric input.
export function isBlankNumber(v: unknown): boolean {
  if (v === "" || v === null || v === undefined) return true;
  if (typeof v === "number") return Number.isNaN(v);
  return !Number.isFinite(Number(v));
}

// Collapse "absence" to one canonical value. null, undefined and "" are the same
// absence for these fields — an empty text box is not a change from a stored null,
// and we must never send "" to overwrite a real null (or vice-versa). 0 and false
// are REAL values, not absence, so they are preserved and compared by value.
export function normValue(v: unknown): unknown {
  if (v === null || v === undefined || v === "") return null;
  return v;
}

// THE comparison. A field is changed only if the user's value would be a different
// value on the server. Used by the diff panel AND the request builder AND the
// tests — one definition, so they can never disagree. Takes the key so numeric
// fields can be handled correctly: a blank/non-numeric numeric input is NOT a
// committed change (it never enters the diff, so pick(state, changed) can never
// put "" or NaN into the body — it would be a different, invalid "value").
export function fieldChanged(key: string, loadedVal: unknown, stateVal: unknown): boolean {
  if (NUMERIC_KEYS.has(key) && isBlankNumber(stateVal)) return false;
  return JSON.stringify(normValue(loadedVal)) !== JSON.stringify(normValue(stateVal));
}

// THE two builders every editor shares. `diffKeys` is the changed-key list;
// `pick` turns that list into the request body. Because the diff panel and the
// body are both built from these, they cannot disagree about what is sent — the
// bug this whole model exists to prevent. Import them; never re-implement.
export function diffKeys(keys: readonly string[], loaded: Record<string, unknown>, state: Record<string, unknown>): string[] {
  return keys.filter((k) => fieldChanged(k, loaded[k], state[k]));
}
export function pick(source: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) out[k] = source[k];
  return out;
}
