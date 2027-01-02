import "server-only";
/* US COUNTS LEAVE WARSAW OUT (Ryan, 2027-01-02): lib/usScope. A match, field and spot by the match's city, a player by
 * their own city, and both for who played. Made-up rows, no network. */
import { checks } from "./lib-fake-supabase";
import { usCells, usProfile, usProfiles, usDeclared, offUsNames, cellsOf, NOTHING_LEFT_OUT, type CohortCell } from "../src/lib/usScope";
import type { ProfileRow } from "../src/lib/growthFromViews";
import { summarize, type HealthMatch } from "../src/lib/healthModel";
import { cityObjectAccount, accountMoney } from "../src/lib/cityAccount";
const t = checks("us-scope");
const P = (id: number, ev: string[], over: Partial<ProfileRow> = {}): ProfileRow => {
  const at = ev.map((e) => e.split("|")), cc: Record<string, number> = {}; for (const a of at) cc[a[1]] = (cc[a[1]] ?? 0) + 1;
  const a = at[0], z = at[at.length - 1];
  return { user_id: id, matches_played: ev.length, ev, city_counts: cc, first_match_month: a[0], first_match_date: `${a[0]}-15`, first_match_city: a[1], first_match_field_title: a[2], first_match_field_id: Number(a[3]),
    last_match_date: `${z[0]}-20`, last_match_city: z[1], last_match_field_title: z[2], last_match_field_id: Number(z[3]), ...over } as unknown as ProfileRow;
};
const austin = P(1, ["2026-08|ATX|Hattrick|7", "2026-09|ATX|Hattrick|7"]), ny = P(2, ["2026-08|NYC|Pier|8"]), elp = P(3, ["2026-08|ELP|West|9"]);
const warsaw = P(4, ["2026-08|WAW|Orlik|50"]), warsawInUs = P(5, ["2026-09|ATX|Hattrick|7"]), usInWarsaw = P(6, ["2026-09|WAW|Orlik|50"]), both = P(7, ["2026-08|WAW|Orlik|50", "2026-10|ATX|Hattrick|7", "2026-10|ATX|Hattrick|7"]);
const off = { players: new Set([4, 5]), cities: new Set(["WAW"]) };
t.is("who counts: US players who played in the US; New York and El Paso stay", usProfiles([austin, ny, elp, warsaw, warsawInUs, usInWarsaw, both], off).map((p) => p.user_id), [1, 2, 3, 7]);
t.yes("an untouched player is the same row", usProfile(austin, off) === austin);
const b = usProfile(both, off)!;
t.is("a US player with a Warsaw match keeps the US ones, and starts where they started here", [b.matches_played, b.city_counts, b.first_match_month, b.first_match_city, b.first_match_field_id, b.last_match_city], [2, { ATX: 2 }, "2026-10", "ATX", 7, "ATX"]);
t.is("Warsaw's own screens leave nothing out", usProfiles([warsaw, both], NOTHING_LEFT_OUT).map((p) => p.user_id), [4, 7]);
// The cohort table is added up before we see it: taking people off must equal counting without them.
const count = (ps: ProfileRow[]): CohortCell[] => { const m = new Map<string, CohortCell>(); for (const p of ps) for (const c of cellsOf(p)) for (const city of [c.city, null]) { const k = `${c.month}|${c.age}|${city}`; const x = m.get(k) ?? { first_match_month: c.month, age: c.age, city, players: 0 }; x.players++; m.set(k, x); } return [...m.values()]; };
const all = [austin, ny, elp, warsaw, warsawInUs, usInWarsaw, both], sorted = (c: CohortCell[]) => c.map((x) => JSON.stringify(x)).sort();
t.is("retention after taking people off equals retention counted without them", sorted(usCells(count(all), all.filter((p) => usProfile(p, off) !== p), off)), sorted(count(usProfiles(all, off))));
t.yes("  control: it was different before", JSON.stringify(sorted(count(all))) !== JSON.stringify(sorted(count(usProfiles(all, off)))));
// Sign-ups, judged by the declared city: the daily view has the name.
const names = offUsNames(off);
t.is("a Warsaw sign-up is out; US, unknown and blank ones stay", ["Warsaw", " warsaw ", "Austin", "New York", "Somewhere", "", null].map((c) => usDeclared(c, names)), [false, false, true, true, true, true, true]);
// The phone app's Health: "All cities" is the US, and Warsaw keeps its own row.
const hm = (id: number, city: string, isCancelled: boolean) => ({ id, startDateUtc: "2026-12-10T20:00:00.000Z", startDate: "2026-12-10T20:00:00.000Z", endDate: "2026-12-10T21:00:00.000Z", isCancelled, fieldId: id, field: { title: `F${id}`, city: { name: city } } }) as unknown as HealthMatch;
const inputs = { updatedAtOf: new Map(), stored: new Map(), logged: new Set<number>() }, now = Date.parse("2027-01-02T00:00:00Z");
const h = summarize("2026-12-01", "2026-12-31", [hm(1, "Austin", false), hm(2, "Austin", false), hm(3, "Warsaw", false)], inputs, now);
t.is("Health: the total is the US matches, and Warsaw is still listed", [h.total.played, h.cities.map((c) => [c.city, c.played]).sort()], [2, [["Austin", 2], ["Warsaw", 1]]]);
t.is("  a Warsaw-only answer keeps its own total", summarize("2026-12-01", "2026-12-31", [hm(3, "Warsaw", false)], inputs, now).total.played, 1);
t.is("a match's price follows its city, by the name alone", [accountMoney(4900, cityObjectAccount({ name: "Warsaw" })), accountMoney(1299, cityObjectAccount({ name: "Austin" }))], ["49.00 zł", "$12.99"]);
t.done();
