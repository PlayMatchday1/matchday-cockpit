// The match panel's ROSTER EDIT model — pure, so the rules that matter can be tested without a
// browser and can never disagree between the preview and the request.
//
// WHY THIS EXISTS. The panel's TEAMS section used to fire every roster action the moment it was
// clicked: a move, a removal, a rename and the team count each went straight to a real player's
// record with no confirmation step and no way back. Save and Revert did not reach it, which is why
// it needed a red banner explaining that they did not. That is now gone — roster edits STAGE like
// every other section, and this model owns what "staged" means.
//
// THREE RULES CARRIED FROM THE MATCH-FIELD MODEL:
//
//  1. THE DIFF IS THE REQUEST BODY. A field touched and returned to its original value is NOT a
//     change and is not sent. normalizePending() is the only place that decides this, so the
//     "N changes" count, the pending marks and the write plan can never disagree.
//
//  2. ORDER IS LOAD-BEARING, AND THE WRITES ARE NOT ATOMIC. Team count goes FIRST: a move to team 3
//     is rejected while the match still has two teams. Renames go LAST because they are the only
//     edit that cannot invalidate another. savePlan() returns the order; the caller walks it one at
//     a time, re-reads between, and STOPS at the first failure.
//
//  3. NOTHING IS AUTO-REVERTED. A revert is another write that can also fail, and a failed revert
//     on top of a half-applied batch leaves nobody able to say what is true. Writes that landed
//     stay landed; the caller reports per write and leaves the rest pending for a deliberate retry.
//
// Writes never retry — there is no Idempotency-Key, and a duplicate move is visible to a player.

import { normalizePhone } from "./phone";

export type EditRow = {
  umId: number;
  team: number;
  playerNumber: number | null;   // NULL IS REAL in the type; it sorts LAST, never as zero
  name: string;
  phone: string | null;
  fake: boolean;
  /* THE PERSON BEHIND THE ROW. Two rows can carry the same playerId — that is what an additional
   * spot looks like, and it is the whole of the guest rule below. It is also the id the notify
   * route narrows on, so a selected row can name a recipient without the client sending a phone. */
  playerId: number;
  /* Off mdapi_subscriptions, resolved for the whole roster in ONE query by the roster route.
   * NOT off the API payload's `user.isMember`: measured across 5 production matches, that field
   * disagreed with the subscriptions mirror on 39 of 120 real rows, always by calling somebody
   * with an ACTIVE subscription a non-member. */
  member: boolean;
  email: string | null;
  /* MONEY, IN DOLLARS — converted once, in the roster route, from the cents the API returns.
   *   paid    `amount`       the spot price on this row, before the card fee
   *   charged `totalAmount`  what Stripe took, INCLUDING the card fee
   *   credit  `creditAmount` how much of it came off the player's credit balance
   * THE THREE DO NOT RECONCILE TO THE CENT and nothing here derives one from another — the
   * codebase describes the relationship in two places that disagree about the fee, and a real row
   * settles it against both: match 19104 has paid 8.00, credit 0.66, charged 7.95. */
  paid: number;
  charged: number;
  credit: number;
  /** The API's own word: PAID, FREE, WAITING. It is what separates a comped row from a shared one. */
  paidStatus: string | null;
};

/* ── THE THREE KINDS ──────────────────────────────────────────────────────────────────────────
 * MEMBER  an active subscription.
 * DAILY   no subscription. They paid for this match. The ordinary case.
 * GUEST   the SECOND (or third) row for the same person on this match — an additional spot they
 *         booked. It shares their phone and their email, which is why the notify recipient
 *         resolver has always deduped by E.164 and describes additional spots as "the same booker".
 *
 * DERIVED, NEVER STORED. Guest is a property of THIS roster, not of a person: the same player is a
 * guest on the match where they booked twice and an ordinary daily player on every other one.
 * A FAKE ROW HAS NO KIND — it is padding, not a person who is or is not a member. */
export type PlayerKind = "member" | "daily" | "guest";

const forKinds = (a: EditRow, b: EditRow) =>
  a.team - b.team
  || (a.playerNumber ?? Number.MAX_SAFE_INTEGER) - (b.playerNumber ?? Number.MAX_SAFE_INTEGER)
  || a.umId - b.umId;

export function playerKinds(rows: EditRow[]): Map<number, PlayerKind> {
  const seen = new Set<number>();
  const out = new Map<number, PlayerKind>();
  /* READ IN THE ORDER THE PANEL DRAWS THEM, so the row that reads Guest is the second one down the
   * screen and not whichever the API happened to return first. */
  for (const r of [...rows].sort(forKinds)) {
    if (r.fake) continue;
    if (seen.has(r.playerId)) { out.set(r.umId, "guest"); continue; }
    seen.add(r.playerId);
    out.set(r.umId, r.member ? "member" : "daily");
  }
  return out;
}

/* ── WHAT A ROW'S MONEY CELL SAYS ─────────────────────────────────────────────────────────────
 * `on-booking` is the row that was paid for on ANOTHER row of the same person's booking. It is not
 * the same thing as a comped row, and both are zero, so zero alone cannot tell them apart:
 * the API marks a shared spot PAID with no payment intent, and a comped one FREE.
 *
 * THE MONEY BELONGS TO THE ROW, AND THE ROW'S OWN AMOUNT IS ALWAYS SAFE TO ADD UP. Measured on
 * production: user 89343 on match 18281 booked two spots on ONE charge and the API put 24.00 on the
 * first row and 0 on the second — but user 74713 on match 18343 has FOUR rows and THREE payment
 * intents, 24.00 + 0 + 12.00 + 12.00, because they came back and booked again. Treating every
 * repeat as "already paid for on the booking" and dropping it from the total would report that
 * match 24.00 when 48.00 was taken. The API never puts the same money on two rows, so summing every
 * row's own amount is both safe and the only correct rule. */
export type MoneyKind = "paid" | "free" | "on-booking" | "fake";

export function moneyKinds(rows: EditRow[]): Map<number, MoneyKind> {
  const paying = new Set<number>();
  for (const r of rows) if (!r.fake && r.paid > 0) paying.add(r.playerId);
  const out = new Map<number, MoneyKind>();
  for (const r of [...rows].sort(forKinds)) {
    if (r.fake) { out.set(r.umId, "fake"); continue; }
    if (r.paid > 0) { out.set(r.umId, "paid"); continue; }
    /* Zero, and somebody with this player's id DID pay on this match — so this spot rode in on
     * that booking rather than being given away. */
    if (paying.has(r.playerId)) { out.set(r.umId, "on-booking"); continue; }
    out.set(r.umId, "free");
  }
  return out;
}

/* THE ONE MONEY FORMATTER FOR THIS PANEL, and it lives here rather than in the component on
 * purpose: money-input-test forbids `toFixed(2)}` inside MatchPanel, because binding a formatted
 * string into a field's value is the reformat-on-every-keystroke bug that made "9.00" impossible to
 * edit. These are read-only figures, but the guard is a source check and it is right to be blunt —
 * so the formatting happens out here and the panel keeps no way to reformat anything. */
export const usd = (n: number): string => `$${(Math.round(n * 100) / 100).toFixed(2)}`;
export const usdPlain = (n: number): string => (Math.round(n * 100) / 100).toFixed(2);

export type MoneySum = { booked: number; charged: number; credit: number; rows: number };

/** Adds up the rows given. Every figure is a sum of one real column; none is derived from another. */
export const sumMoney = (rows: EditRow[]): MoneySum => rows.reduce(
  (a, r) => ({ booked: a.booked + r.paid, charged: a.charged + r.charged, credit: a.credit + r.credit, rows: a.rows + 1 }),
  { booked: 0, charged: 0, credit: 0, rows: 0 },
);

/** One team's own rows, added up. */
export const teamMoney = (rows: EditRow[], teamNumber: number): MoneySum =>
  sumMoney(rows.filter((r) => r.team === teamNumber));

/* ── THE REARRANGE BOARD'S VIEW OF THE ROSTER ─────────────────────────────────────────────────
 * One entry per SLOT — every spot on every team, occupied or not — read through the pending plan,
 * so the board draws where everyone WILL be rather than where the server last said they were.
 *
 * A SLOT IS THE UNIT, NOT A PLAYER. An empty slot is a drop target and has to exist in the model to
 * be one, and a player holding three spots (Patrick Ndayirata on match 18969) occupies three slots
 * and is drawn three times. */
export type BoardSlot = { team: number; spot: number; row: EditRow | null; moved: boolean; removed: boolean };

export function boardSlots(origin: RosterOrigin, p: Pending, perTeam: number): BoardSlot[] {
  const out: BoardSlot[] = [];
  for (const t of origin.teams) {
    const here = sortedTeam(origin, p, t.teamNumber);
    for (let spot = 1; spot <= Math.max(perTeam, 0); spot++) {
      const s = here.find((x) => x.spot === spot && !x.removed);
      out.push({ team: t.teamNumber, spot, row: s?.row ?? null, moved: s?.moved ?? false, removed: s?.removed ?? false });
    }
  }
  return out;
}

/** How full each team is once the pending plan is applied — the header's own count. */
export const boardTeamFill = (origin: RosterOrigin, p: Pending): Map<number, number> => {
  const m = new Map<number, number>();
  for (const t of origin.teams) m.set(t.teamNumber, sortedTeam(origin, p, t.teamNumber).filter((s) => !s.removed).length);
  return m;
};

/* WHAT A DROP WOULD DO, as a sentence, computed without performing it — so the hint can be read
 * and tested without a gesture. An occupied spot is a SWAP and the person you displace goes to the
 * place you came from, which the hint names because it is often another team entirely. */
export function dropHint(origin: RosterOrigin, p: Pending, mover: EditRow, toTeam: number, toSpot: number): string {
  const teamName = (n: number) => origin.teams.find((t) => t.teamNumber === n)?.name ?? `Team ${n}`;
  const occupant = sortedTeam(origin, p, toTeam).find((s) => s.spot === toSpot && !s.removed && s.row.umId !== mover.umId)?.row;
  if (!occupant) return `to ${teamName(toTeam)} ${toSpot}`;
  const from = effectiveRow(mover, p, origin);
  return `swap with ${occupant.name} → ${teamName(from.team)} ${from.playerNumber ?? toSpot}`;
}

/* WHAT THE GESTURE WAS, in the operator's words. ONE swap is ONE gesture and TWO writes, and the
 * two lists are shown separately because collapsing them made a pair of swaps read as a four-step
 * rotation nobody performed. */
export type Gesture = { text: string; writes: number };

export function gestureFor(origin: RosterOrigin, p: Pending, mover: EditRow, toTeam: number, toSpot: number): Gesture {
  const teamName = (n: number) => origin.teams.find((t) => t.teamNumber === n)?.name ?? `Team ${n}`;
  const occupant = sortedTeam(origin, p, toTeam).find((s) => s.spot === toSpot && !s.removed && s.row.umId !== mover.umId)?.row;
  return occupant
    ? { text: `Swap ${mover.name} and ${occupant.name}`, writes: 2 }
    /* THE DESTINATION RECORDED AT THE TIME, not where the player ends up later: move somebody
     * twice and the first line must still say where the first drop put them. */
    : { text: `Move ${mover.name} to ${teamName(toTeam)} ${toSpot}`, writes: 1 };
}

/* WHAT THE ROSTER IS MADE OF, counted in SPOTS rather than people. A player holding two spots is
 * counted twice, because the line describes the field and not the address book — which is the
 * opposite of the text count beside it, where two spots on one phone is one message. The two
 * numbers disagree on purpose and each says which it means.
 *
 * Fakes are not counted: they hold a spot but they are not a member, a daily or a guest, and the
 * three figures are meant to add up to the real spots on the roster. */
export type RosterCounts = { members: number; daily: number; guests: number; real: number; fake: number };

export function rosterCounts(rows: EditRow[]): RosterCounts {
  const kinds = playerKinds(rows);
  let members = 0, daily = 0, guests = 0, fake = 0;
  for (const r of rows) {
    if (r.fake) { fake++; continue; }
    const k = kinds.get(r.umId);
    if (k === "member") members++;
    else if (k === "guest") guests++;
    else daily++;
  }
  return { members, daily, guests, real: members + daily + guests, fake };
}

/** How many of one team's own rows are members. Counted from the rows, never passed in. */
export const teamMemberCount = (rows: EditRow[], teamNumber: number): number => {
  const kinds = playerKinds(rows);
  return rows.filter((r) => r.team === teamNumber && kinds.get(r.umId) === "member").length;
};

/* HOW MANY TEXTS A SELECTION IS. One person with two spots is one text, and the panel must never
 * label a button with the row count — the number that matters is the number of phones. */
export const textsForSelection = (rows: EditRow[], selected: Set<number>): { texts: number; rows: number; noPhone: number } => {
  const picked = rows.filter((r) => selected.has(r.umId) && !r.fake);
  const phones = new Set<string>();
  let noPhone = 0;
  for (const r of picked) {
    /* THE SAME NORMALIZER THE SEND USES. Stripping punctuation by hand counted "+15125551000" and
     * "(512) 555-1000" as two people and would have promised two texts where the route sends one —
     * the panel's number has to be the route's number, not a second opinion about it. */
    const e164 = normalizePhone(r.phone);
    if (!e164) { noPhone++; continue; }
    phones.add(e164);
  }
  return { texts: phones.size, rows: picked.length, noPhone };
};
export type EditTeam = { id: number; teamNumber: number; name: string };
export type RosterOrigin = { rows: EditRow[]; teams: EditTeam[] };

export type MoveTarget = { team: number; playerNumber: number };
export type Pending = {
  teamCount: number | null;                 // null = unchanged
  moves: Record<number, MoveTarget>;        // umId → where it will land
  removes: number[];                        // umIds
  names: Record<number, string>;            // teamId → new name
};

export const emptyPending = (): Pending => ({ teamCount: null, moves: {}, removes: [], names: {} });

const teamCountOf = (o: RosterOrigin) => o.teams.length;

// ── RULE 1 — drop everything that is not actually a change ───────────────────────────────────────
// Called on every read of pending state, so a no-op edit can never reach the count, the marks or
// the request body. It also resolves the interactions BETWEEN pending edits, which is the part that
// is easy to get wrong:
//   • a move onto the row's own current team+spot is not a change
//   • a rename to the committed name is not a change
//   • a move belonging to a row that is also being REMOVED is dropped — sending a move for a row
//     you are about to delete is a wasted write against a real player
//   • a move onto a team that a pending team-count REDUCTION is about to delete is dropped, because
//     team count applies first and that move would be sent into a team that no longer exists
export function normalizePending(p: Pending, origin: RosterOrigin): Pending {
  const byUm = new Map(origin.rows.map((r) => [r.umId, r]));
  const liveTeams = p.teamCount ?? teamCountOf(origin);

  const removes = p.removes.filter((um) => byUm.has(um));
  const removed = new Set(removes);

  const moves: Record<number, MoveTarget> = {};
  for (const [k, t] of Object.entries(p.moves)) {
    const um = Number(k);
    const row = byUm.get(um);
    if (!row || removed.has(um)) continue;                       // gone, or being removed
    if (t.team > liveTeams) continue;                            // the target team will not exist
    if (row.team === t.team && row.playerNumber === t.playerNumber) continue; // back where it started
    moves[um] = t;
  }

  const names: Record<number, string> = {};
  for (const [k, v] of Object.entries(p.names)) {
    const id = Number(k);
    const team = origin.teams.find((t) => t.id === id);
    const nm = v.trim();
    if (!team || nm === "" || nm === team.name) continue;
    names[id] = nm;
  }

  const teamCount = p.teamCount != null && p.teamCount !== teamCountOf(origin) ? p.teamCount : null;
  return { teamCount, moves, removes, names };
}

export function pendingCount(p: Pending, origin: RosterOrigin): number {
  const n = normalizePending(p, origin);
  return (n.teamCount != null ? 1 : 0) + Object.keys(n.moves).length + n.removes.length + Object.keys(n.names).length;
}

// Where a row will BE once the pending edits are applied. Sorting reads this, not the stored row,
// so the list reads the way it will look after Save rather than the way the API last returned it.
export function effectiveRow(row: EditRow, p: Pending, origin: RosterOrigin): { team: number; playerNumber: number | null; moved: boolean; removed: boolean } {
  const n = normalizePending(p, origin);
  const mv = n.moves[row.umId];
  return {
    team: mv ? mv.team : row.team,
    playerNumber: mv ? mv.playerNumber : row.playerNumber,
    moved: !!mv,
    removed: n.removes.includes(row.umId),
  };
}

export type SortedRow = {
  row: EditRow;
  spot: number | null;
  moved: boolean;
  removed: boolean;
  collision: boolean;   // another row on this team holds the SAME spot number
};

// ── ITEM 5 — one team's roster, in the order a human reads it ────────────────────────────────────
// The API returns whatever order it likes: measured on production, 55 of 95 teams (58%) came back
// NOT in ascending spot order — e.g. [9,6,4,7,2] and [6,3,1,4,8,7,5].
//
// A NULL SPOT SORTS LAST, NOT AS ZERO. Treating null as 0 would park an unnumbered player at the
// top of the team, above spot 1, which reads as "first" — the opposite of what it means.
//
// A DUPLICATE SPOT IS NOT HIDDEN. The move control writes playerNumber, so two rows sharing a
// number is a real problem; silently rendering one of them lets it survive. They sort ADJACENT (a
// numeric sort already does that) and both are marked. Measured on production, 0 of 95 teams had a
// duplicate among the rows the panel actually renders — every duplicate in the raw payload came
// from hidden WAITING retries — so this marks a state that is rare, not routine, and would
// otherwise be invisible precisely because it is rare.
export function sortedTeam(origin: RosterOrigin, p: Pending, teamNumber: number): SortedRow[] {
  const n = normalizePending(p, origin);
  const here = origin.rows
    .map((row) => ({ row, eff: effectiveRow(row, n, origin) }))
    .filter((x) => x.eff.team === teamNumber);

  const counts = new Map<number, number>();
  for (const x of here) if (x.eff.playerNumber != null) counts.set(x.eff.playerNumber, (counts.get(x.eff.playerNumber) ?? 0) + 1);

  return here
    .map(({ row, eff }): SortedRow => ({
      row,
      spot: eff.playerNumber,
      moved: eff.moved,
      removed: eff.removed,
      collision: eff.playerNumber != null && (counts.get(eff.playerNumber) ?? 0) > 1,
    }))
    .sort((a, b) => {
      if (a.spot == null && b.spot == null) return a.row.umId - b.row.umId;
      if (a.spot == null) return 1;    // nulls LAST
      if (b.spot == null) return -1;
      return a.spot - b.spot || a.row.umId - b.row.umId; // stable within a collision
    });
}

// The spots of one team, for the move picker's second step. An occupied spot is offered, not
// blocked — picking it is a SWAP, which is the same gesture as picking an empty one.
export type PickSpot = { n: number; who: EditRow | null };
export function spotsOfTeam(origin: RosterOrigin, p: Pending, teamNumber: number, capacity: number): PickSpot[] {
  const rows = sortedTeam(origin, p, teamNumber).filter((s) => !s.removed);
  const out: PickSpot[] = [];
  for (let i = 1; i <= Math.max(capacity, 0); i++) out.push({ n: i, who: rows.find((s) => s.spot === i)?.row ?? null });
  return out;
}

// A move onto an OCCUPIED spot is a SWAP: two pending moves, the occupant taking the mover's old
// place. Staged, so both land in the same Save — but still as two separate writes, because the API
// has no swap and no transaction.
export function planMove(p: Pending, origin: RosterOrigin, mover: EditRow, toTeam: number, toSpot: number): Pending {
  const occupant = sortedTeam(origin, p, toTeam).find((s) => s.spot === toSpot && !s.removed && s.row.umId !== mover.umId)?.row;
  const from = effectiveRow(mover, p, origin);
  const moves = { ...p.moves, [mover.umId]: { team: toTeam, playerNumber: toSpot } };
  if (occupant) moves[occupant.umId] = { team: from.team, playerNumber: from.playerNumber ?? toSpot };
  return normalizePending({ ...p, moves }, origin);
}

// ── RULE 2 — the write plan, in the only order that can work ─────────────────────────────────────
export type PlannedWrite =
  | { kind: "shape"; label: string; fields: { teamNumbers: number } }
  | { kind: "move"; label: string; umId: number; team: number; playerNumber: number }
  | { kind: "remove"; label: string; umId: number }
  | { kind: "teams"; label: string; teamId: number; fields: { name: string } };

export function savePlan(p: Pending, origin: RosterOrigin): PlannedWrite[] {
  const n = normalizePending(p, origin);
  const byUm = new Map(origin.rows.map((r) => [r.umId, r]));
  const out: PlannedWrite[] = [];

  // 1 — TEAM COUNT FIRST. Every move below may name a team that does not exist yet.
  /* EXCEPT A REDUCTION, which goes AFTER the moves and removals (2026-12-14). Every move on a
   * reduction lands on a team that already exists (normalizePending drops the rest), and the rows
   * on the teams being removed must be off them BEFORE the teams go: MatchDay does not move them,
   * it leaves them seated on a team that no longer exists. See teamDropStranded below. */
  const reducing = n.teamCount != null && n.teamCount < teamCountOf(origin);
  const shape: PlannedWrite | null = n.teamCount != null
    ? { kind: "shape", label: `Set ${n.teamCount} teams`, fields: { teamNumbers: n.teamCount } } : null;
  if (shape && !reducing) out.push(shape);

  // 2 — moves and removals, ONE PLAYER AT A TIME. Deterministic order (by umId) so a retry after a
  //     partial failure walks the same sequence rather than a fresh shuffle.
  for (const um of Object.keys(n.moves).map(Number).sort((a, b) => a - b)) {
    const t = n.moves[um];
    out.push({ kind: "move", label: `Move ${byUm.get(um)?.name ?? `user-match ${um}`} to team ${t.team} spot ${t.playerNumber}`, umId: um, team: t.team, playerNumber: t.playerNumber });
  }
  for (const um of [...n.removes].sort((a, b) => a - b)) {
    out.push({ kind: "remove", label: `Remove ${byUm.get(um)?.name ?? `user-match ${um}`}`, umId: um });
  }
  if (shape && reducing) out.push(shape);

  // 3 — renames LAST: the only edit that cannot invalidate another.
  for (const id of Object.keys(n.names).map(Number).sort((a, b) => a - b)) {
    const t = origin.teams.find((x) => x.id === id);
    out.push({ kind: "teams", label: `Rename team ${t?.teamNumber ?? id} to “${n.names[id]}”`, teamId: id, fields: { name: n.names[id] } });
  }
  return out;
}

/* ── STRANDED ON A REMOVED TEAM (2026-12-14) ─────────────────────────────────────────────────────
 *
 * PROVEN ON PRODUCTION. Match 21868 (Soccer Central, Dec 14 10 PM) went from 4 teams to 2 through
 * this panel at 6:27 AM Central: PUT {teamNumbers: 2, maxPlayerCount: 18}. MatchDay removed teams 3
 * and 4 and LEFT THE FOUR FAKES SEATED ON THEM (team 3 #1 and #4, team 4 #2 and #3, read off the
 * live roster that evening). The same save on 21873, 21883 and 21937 left 1, 4 and 4. So "the
 * SERVER decides where they go" was wrong: the server does not move them at all.
 *
 * WHY IT MATTERS. The player app counts those rows as taken spots; the backend fake cron
 * (runFakeSpots) counts free seats only on teams that exist, so it cannot see them. It holds the
 * spots-left rung by ITS count, and the app shows rung minus the stranded rows: 21868 had rung 7
 * and showed 3 spots left all evening, re-inflating within 5 minutes of every manual fix.
 *
 * SO A REDUCTION TAKES THE FAKES ON THE REMOVED TEAMS OFF IN THE SAME SAVE, and refuses to save
 * while a REAL player is still on one. Nobody is moved automatically: where a real person plays is
 * the operator's call, so the panel names them and waits. */
export function teamDropStranded(origin: RosterOrigin, p: Pending, target: number): { fakes: EditRow[]; reals: EditRow[] } {
  if (!(target < teamCountOf(origin))) return { fakes: [], reals: [] };
  const n = normalizePending({ ...p, teamCount: target }, origin);
  const removed = new Set(n.removes);
  const left = origin.rows.filter((r) => !removed.has(r.umId) && (n.moves[r.umId]?.team ?? r.team) > target);
  return { fakes: left.filter((r) => r.fake), reals: left.filter((r) => !r.fake) };
}

/* Stage a team count, carrying the fake removals a reduction needs. `auto` is what an earlier call
 * staged on the operator's behalf: changing the count again un-stages those before deciding afresh,
 * so going 4 to 2 and back to 4 leaves nothing removed. Removals the operator staged are kept. */
export function stageTeamCountWithFakes(p: Pending, origin: RosterOrigin, target: number, auto: readonly number[]): { pending: Pending; auto: number[] } {
  const prev = new Set(auto);
  const base: Pending = { ...p, teamCount: target, removes: p.removes.filter((um) => !prev.has(um)) };
  const fresh = teamDropStranded(origin, base, target).fakes.map((r) => r.umId);
  return { pending: normalizePending({ ...base, removes: [...base.removes, ...fresh] }, origin), auto: fresh };
}

/* What blocks a Save while a reduction is staged: a real player, or an un-removed fake, still on a
 * team the save removes. Null when nothing does. Names the real players so staff can move them. */
export function teamDropError(origin: RosterOrigin, p: Pending): string | null {
  const n = normalizePending(p, origin);
  if (n.teamCount == null) return null;
  const { fakes, reals } = teamDropStranded(origin, n, n.teamCount);
  return teamDropMessage(reals, fakes.length, teamCountOf(origin), n.teamCount);
}

/* THE ONE SENTENCE, shared by the match panel and the full match editor so the two screens cannot
 * word the same refusal differently. Null when nothing is in the way. */
export function teamDropMessage(
  reals: readonly { name: string; team: number; playerNumber: number | null }[], fakesLeft: number, teamsNow: number, target: number,
): string | null {
  if (reals.length === 0 && fakesLeft === 0) return null;
  const gone = Array.from({ length: teamsNow - target }, (_, i) => target + i + 1).join(" and ");
  const parts: string[] = [];
  if (reals.length) parts.push(`${reals.map((r) => `${r.name} (team ${r.team} #${r.playerNumber ?? "?"})`).join(", ")} ` +
    `${reals.length === 1 ? "is" : "are"} still on team ${gone}. Move ${reals.length === 1 ? "them" : "everyone"} onto team ${Array.from({ length: target }, (_, i) => i + 1).join(" or ")} first`);
  if (fakesLeft) parts.push(`${fakesLeft} fake${fakesLeft === 1 ? " is" : "s are"} still on team ${gone} and not set to be removed`);
  return `Can't remove team ${gone}: ${parts.join("; ")}. MatchDay leaves anyone on a removed team stranded there.`;
}

/* THE SAME RULE FOR A SCREEN THAT HAS ROSTER ROWS BUT NO PENDING ROSTER EDITS: the full match
 * editor, whose team count is one field on a PUT. Every fake on a removed team is removed in the
 * same save (before the PUT); a real player on one blocks the save, named with their seat. Rows are
 * the COUNTED ones only (the caller filters with rosterRowCounts), so a cancelled or WAITING row
 * neither blocks nor gets a pointless DELETE. */
export type DropRow = { umId: number; team: number | null; playerNumber: number | null; name: string; fake: boolean };
export function teamDropFromRows(rows: readonly DropRow[], teamsNow: number, target: number): { removeFakes: DropRow[]; reals: DropRow[]; error: string | null } {
  if (!(target < teamsNow)) return { removeFakes: [], reals: [], error: null };
  const on = rows.filter((r) => r.team != null && r.team > target);
  const removeFakes = on.filter((r) => r.fake);
  const reals = on.filter((r) => !r.fake);
  return { removeFakes, reals, error: teamDropMessage(reals.map((r) => ({ ...r, team: r.team as number })), 0, teamsNow, target) };
}

// Drop the edits a write has just applied, so what remains pending is exactly what did NOT land.
// Never used to "undo" anything — it only forgets an intention that is now reality.
export function clearApplied(p: Pending, w: PlannedWrite): Pending {
  if (w.kind === "shape") return { ...p, teamCount: null };
  if (w.kind === "move") { const moves = { ...p.moves }; delete moves[w.umId]; return { ...p, moves }; }
  if (w.kind === "remove") return { ...p, removes: p.removes.filter((x) => x !== w.umId) };
  const names = { ...p.names }; delete names[w.teamId]; return { ...p, names };
}

// ── THE CONSEQUENCE LINE, before the click ───────────────────────────────────────────────────────
// Same pattern as the manager-pay screen: say what this does to real people BEFORE it is chosen,
// not in a dialog after. Returns null when the choice costs nothing.
/* ── SWITCHING TEAM COUNT MUST CARRY THE CAPACITY WITH IT ─────────────────────────────────────
 *
 * WHAT WENT WRONG, on production match 18125 (San Antonio, 28 players) on 2026-08-28. The team
 * count went 2 -> 4 and the ONLY thing on the wire was:
 *
 *     PUT /admin/matches/18125   {"teamNumbers": 4}          <- change_log, outcome "landed"
 *
 * The API changes nothing else: proven on staging, where PUT {teamNumbers:4} moved a match from 2
 * teams to 4 and left maxPlayerCount, maxTeamSize2Team and maxTeamSize4Team exactly as they were.
 * So the match landed in 4-team mode reading a maxTeamSize4Team NOBODY HAD EVER SET for it, and the
 * player app divided that stale total by 4. A total that is not a multiple of 4 shows a FRACTIONAL
 * team size — 22/4 = 5.5 — which is what the players saw.
 *
 * THE TOTALS ARE TOTALS. maxTeamSize2Team and maxTeamSize4Team are the WHOLE match, not per side:
 * a 9-a-side 4-team match stores 36, not 9. This is the trap that a "10 x 10" control sending 20
 * is on record for, and it is the reason this function exists rather than a line at the call site.
 *
 * SO A TEAM-COUNT CHANGE WRITES THE MODE'S TOTAL IN THE SAME SAVE. Never leave the mode you are
 * switching INTO holding a number nobody chose.
 *
 * THREE TEAMS HAS NO RUNG. The API models only maxTeamSize2Team and maxTeamSize4Team, so a 3-team
 * match's capacity lives in maxPlayerCount alone — confirmed on 28 live 3-team matches. We still
 * write maxPlayerCount; there is simply no rung field to write beside it.
 *
 * ── BUT IT RAISES THE RUNG, IT NEVER LOWERS IT ────────────────────────────────────────────────
 * Ryan: "Spots per team sets the current capacity only. The auto bump max is an independent
 * ceiling and should keep its saved value."
 *
 * The rung is the total for that FORMAT; maxPlayerCount is what the match holds NOW. They are not
 * two views of one number, and the estate proves it. MEASURED on the mirror, non-cancelled matches
 * 2026-07-01 to 2026-09-30:
 *
 *   4-team matches      433, of which  91 (21%) have a 4-team rung that is not the capacity
 *   2-team matches      662, of which 284 (43%) have a 2-team rung that is not the capacity
 *   match 18760         Parmer Premier: capacity 32 (4 x 8), 4-team rung 44 (4 x 11), bump on
 *
 * 18760 is the shape this rule exists for: start at 4 x 8 and let auto bump grow it to 4 x 11.
 * Writing the rung unconditionally turned a spots-per-team edit into "and throw away the ceiling",
 * which is what happened when Spots per team went 11 -> 8 and the pending diff carried a 4-team
 * max of 32 that nobody had touched.
 *
 * RAISING IS STILL REQUIRED, so 18125 cannot come back: that match went 2 -> 4 teams carrying a
 * stale 4-team rung of 22, and the player app divided 22 by 4 and showed 5.5 players a team. A
 * rung BELOW the new capacity, or absent, or zero, is not a ceiling anyone set — it is the gap
 * that bug fell through, so it is raised to the capacity.
 *
 * DIVISIBILITY SURVIVES THE CLAMP. When it clamps, it clamps to the capacity, and a capacity that
 * does not divide by the team count is already refused by teamShapeError. When it does not clamp,
 * it leaves the saved number alone — and MEASURED over the same 1143 matches, ZERO have a rung
 * that is not divisible by their own team count, so there is nothing there to round.
 *
 * savedRung ABSENT MEANS UNKNOWN, AND UNKNOWN WRITES. A caller that cannot say what the ceiling is
 * gets the old behaviour, which is the 18125-safe direction. */
export function teamCountWrites(
  target: number,
  perTeam: number,
  savedRung?: number | null,
): Record<string, number> {
  const total = Math.max(target, Math.round(perTeam) * target);
  const out: Record<string, number> = { maxPlayerCount: total };
  const rungKey = target === 2 ? "maxTeamSize2Team" : target === 4 ? "maxTeamSize4Team" : null;
  if (!rungKey) return out;
  const saved = Number(savedRung);
  /* 0 IS "THIS FORMAT IS NOT AVAILABLE", not a ceiling of zero — so it is raised like an absent
   * one. Leaving it would put a match into a format whose total says nobody can sign up, which is
   * the contradiction capacityContradiction already flags on load. */
  if (!Number.isFinite(saved) || saved <= 0 || saved < total) out[rungKey] = total;
  return out;
}

/** The rung a team count writes, or null when the API models none for it. One place, so a call
 *  site never has to remember that 3 teams has no field. */
export const rungKeyFor = (teamCount: number): "maxTeamSize2Team" | "maxTeamSize4Team" | null =>
  teamCount === 2 ? "maxTeamSize2Team" : teamCount === 4 ? "maxTeamSize4Team" : null;

/* THE BLOCK. The player app can render a fractional team size; Clubhouse must never be able to
 * produce one. A total that does not divide by the team count is refused with the reason on
 * screen, not rounded into something nobody asked for. */
export function teamShapeError(total: number, teamCount: number): string | null {
  if (!Number.isFinite(total) || !Number.isFinite(teamCount) || teamCount <= 0) return null;
  if (total % teamCount !== 0) {
    return `${total} spots does not divide into ${teamCount} teams — that shows as ${(total / teamCount).toFixed(1)} players per team in the app. Pick a total that is a multiple of ${teamCount}.`;
  }
  return null;
}

/* ── TEAM SIZES: 5 TO 12 A SIDE, FOR EVERY TEAM COUNT (Ryan, 2026-11-02 and 2026-11-05; 5 from
 * 2027-01-02, for futsal) ────────
 * THE ONE LIST every size control draws from: the Match panel's Max spots selects, Convert to 4,
 * Reduce to 2, the staged team count picker, the staff app's chips, stepper and team count sheet.
 * A 2-team match going to 4 used to be offered only its own per-side figure carried over (22 spots
 * meant 4 x 11 and nothing else); the operator now picks the size, and the capacity is teams x size.
 *
 * NEVER BELOW WHAT HOLDS THE REAL PLAYERS: all of them across the new count, and on each team that
 * keeps its players through the change, that team's real count. Fakes never block a size: they come
 * off first and follow the stored spots left afterwards. Empty, with the reason, when nothing fits. */
export const TEAM_SIZE_MIN = 5;
export const TEAM_SIZE_MAX = 12;
export const TEAM_SIZES = [5, 6, 7, 8, 9, 10, 11, 12] as const;
/* 5 A SIDE IS CHOSEN, NEVER SUGGESTED (Ryan, 2027-01-02: matches with 6 or more must not change). A
 * team count change opens on the current size when it is offered, otherwise on the smallest of 6 or
 * more, as it did when 6 was the floor. 5 only when the match is 5 a side already or nothing else fits. */
export const SUGGESTED_SIZE_MIN = 6;
export const suggestedSize = (sizes: readonly number[], current: number | null): number | undefined =>
  current != null && sizes.includes(current) ? current : sizes.find((s) => s >= SUGGESTED_SIZE_MIN) ?? sizes[0];
/* THE FORMAT TOTAL FOLLOWS THE SIZE DOWN TO 5 A SIDE (Ryan, 2027-01-02). MatchDay adds spots by itself when
 * fewer than 2 are open and the format total is above the spots now (backend autoBumpMatch). A 6 a side
 * match holds 12 in both numbers, so lowering only the spots to 10 would make it 6 a side again at 9
 * players. When the total EQUALS the spots now, nobody asked for room to grow: null is returned, and
 * teamCountWrites then writes the total with the size. A total ABOVE the spots now is a decision and is
 * kept. 6 a side and up are as they were. */
export const rungForSize = (perTeam: number, savedRung: number | null, savedCapacity: number): number | null =>
  perTeam < SUGGESTED_SIZE_MIN && savedRung === savedCapacity ? null : savedRung;

/* NO MINIMUM ABOVE THE SPOTS, AT 5 A SIDE (Ryan, 2027-01-02: nothing may ask for more players than the
 * match can hold). A minimum of 12 on a match of 10 can never be met, so it always cancels. Any write of
 * the spots or the minimum that leaves a match under 6 a side with a minimum above its
 * spots sends the minimum as the spots. Merged into the body like ladderClampPatch, so it is read back
 * and logged. A team count sent alone is the first half of a save whose spots follow: it clamps nothing. 6 a side and up: nothing, as before. */
export function minClampPatch(current: Record<string, unknown>, changes: Record<string, unknown>): { minPlayerCount?: number } {
  if (!("maxPlayerCount" in changes) && !("minPlayerCount" in changes)) return {};
  const val = (k: string) => Number((k in changes ? changes[k] : current[k]) ?? 0);
  const cap = val("maxPlayerCount");
  const teams = "teamNumbers" in changes ? Number(changes.teamNumbers) : Array.isArray(current.teams) ? current.teams.length : 0;
  if (!(cap > 0) || !(teams > 0) || cap / teams >= SUGGESTED_SIZE_MIN) return {};
  return val("minPlayerCount") > cap ? { minPlayerCount: cap } : {};
}
export function teamSizes(target: number, real: number, keptReals: readonly number[] = []): { sizes: number[]; reason: string | null } {
  const teams = Math.max(1, Math.round(target));
  const fit = Math.max(1, Math.ceil(Math.max(0, real) / teams));
  const kept = Math.max(0, ...keptReals);
  const lo = Math.max(fit, kept, TEAM_SIZE_MIN);
  const sizes: number[] = [];
  for (let s = lo; s <= TEAM_SIZE_MAX; s++) if (teamShapeError(teams * s, teams) == null) sizes.push(s);
  if (sizes.length > 0) return { sizes, reason: null };
  if (kept > TEAM_SIZE_MAX) return { sizes, reason: `A team has ${kept} real players, more than ${TEAM_SIZE_MAX} a side, the largest allowed.` };
  if (fit > TEAM_SIZE_MAX) return { sizes, reason: `${real} real players do not fit ${teams} teams of ${TEAM_SIZE_MAX}, the largest allowed.` };
  return { sizes, reason: `No ${teams}-team size fits ${real} real players.` };
}

/* THE REDUCE-2 BRANCH. `Reduce to 2 teams` moves every real player itself before it touches the
 * shape, so unlike the staged team-count change below it CAN say where everyone goes — and its
 * numbers must come from that plan, not from a second count taken here. Passing these facts is the
 * only way to get that sentence; without them the function behaves exactly as it always has, which
 * is what the staged control needs, because on that path the server really does decide.
 *
 * `fromTeamCount` rides along because the caller with a plan has the match, not a RosterOrigin. */
export function teamCountConsequence(origin: RosterOrigin, p: Pending, target: number): string | null {
  const now = teamCountOf(origin);
  if (target === now) return null;
  if (target > now) {
    const added = Array.from({ length: target - now }, (_, i) => now + i + 1);
    return `Teams ${added.join(" and ")} are added, empty. Nobody moves.`;
  }
  const gone = Array.from({ length: now - target }, (_, i) => target + i + 1);
  const kept = Array.from({ length: target }, (_, i) => i + 1);
  const teamsGo = `Team${gone.length === 1 ? "" : "s"} ${gone.join(" and ")} ${gone.length === 1 ? "is" : "are"} removed`;
  /* THE REDUCE BRANCH WAS HERE (removed 2026-09-09). It wrote "Teams 3 and 4 are removed. 9 fakes
   * come out, 9 real players move into teams 1 and 2…" for reduce-2's confirmation panel, which is
   * now one question and two buttons. Nothing passes ReduceFacts any more, so the parameter went
   * with it rather than sitting unread. The branch below is the original one, for the roster
   * editor's own pending edits, and it is untouched. */
  const n = normalizePending({ ...p, teamCount: null }, origin);
  const affected = origin.rows.filter((r) => !n.removes.includes(r.umId) && effectiveRow(r, n, origin).team > target);
  const dropped = Object.keys(n.moves).map(Number).filter((um) => n.moves[um].team > target).length;
  return `${teamsGo}; ` +
    `${affected.length} player${affected.length === 1 ? "" : "s"} move to team${kept.length === 1 ? "" : "s"} ${kept.join(" and ")} — ` +
    `the SERVER decides where, and Clubhouse cannot say in advance.` +
    (dropped > 0 ? ` ${dropped} pending move${dropped === 1 ? "" : "s"} to a removed team will be dropped.` : "");
}
