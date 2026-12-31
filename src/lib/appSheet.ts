/* THE STAFF APP'S MATCH SHEET (Ryan, 2026-12-31; Figma 23793:62): the two things it draws that the Gameday row did
 * not carry. No "server-only": pure, so the suite reads it.
 *
 * MANAGERS: one row per manager on the match, in the match editor's own two slots, with what the match pays each.
 * The pay is Manager Pay's own rule (managerPayCompute.payAmount: the capacity and whether it is co-managed), so
 * the sheet, the Manager Schedule and the payroll cannot say different numbers. A cancelled match pays nothing.
 *
 * WAITLIST: the people waiting, in MatchDay's own order, with the phone as the panel shows it and as it copies
 * (waitlistModel). Nothing else of the holds view leaves here. */
import { payAmount } from "./managerPayCompute";
import { phoneShown, phoneToCopy, type WaitlistRow } from "./waitlistModel";

type Row = Record<string, unknown>;
export type SheetManager = { slot: "managerId" | "secondManagerId"; id: number; name: string; pay: number };

const person = (v: unknown): { id: number | null; name: string | null } => {
  const r = v && typeof v === "object" ? (v as Row) : null;
  const id = r && Number.isInteger(Number(r.id)) && r.id != null ? Number(r.id) : null;
  return { id, name: r ? [r.firstName, r.lastName].filter((x) => typeof x === "string" && x.trim()).join(" ").trim() || null : null };
};

/** The managers on a match row as MatchDay sends it (the admin list row or the one-match read). */
export function sheetManagers(match: Row): SheetManager[] {
  const idOf = (key: string, p: { id: number | null }) => (Number.isInteger(Number(match[key])) && match[key] != null ? Number(match[key]) : p.id);
  const first = person(match.manager), second = person(match.secondManager);
  const a = idOf("managerId", first), b = idOf("secondManagerId", second);
  const max = match.maxPlayerCount == null ? null : Number(match.maxPlayerCount);
  const pay = match.isCancelled === true ? 0 : payAmount(Number.isFinite(max as number) ? max : null, a != null && b != null);
  const out: SheetManager[] = [];
  if (a != null) out.push({ slot: "managerId", id: a, name: first.name ?? `Manager ${a}`, pay });
  if (b != null) out.push({ slot: "secondManagerId", id: b, name: second.name ?? `Manager ${b}`, pay });
  return out;
}

export type SheetWaiting = { position: number; name: string; phone: string | null; phoneCopy: string | null; spots: number };
export const sheetWaitlist = (rows: readonly WaitlistRow[]): SheetWaiting[] =>
  rows.map((r) => ({ position: r.position, name: r.name, phone: phoneShown(r.phone), phoneCopy: phoneToCopy(r.phone), spots: r.spots }));
