// Operating snapshot for the Home hero. Real numbers only — every function
// returns null on error so the cell is omitted rather than guessed. Each metric
// labels its own window (Home has no month picker). Ran against prod before
// shipping; see the ship report for query text + output.

import { supabase } from "@/lib/supabase";

const SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// Current month + windows in America/Chicago (the app's business tz).
function centralParts(now = new Date()): { y: number; m0: number } {
  const s = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
  }).format(now); // YYYY-MM
  const [y, m] = s.split("-").map(Number);
  return { y, m0: m - 1 };
}
export function currentMonthLabel(now = new Date()): string {
  const { y, m0 } = centralParts(now);
  return `${SHORT[m0]} ${y}`; // "Jul 2026" — matches fin_revenue.month text
}
export type Snapshot = {
  revenueGross: number | null;
  monthlyPlayers: number | null;
  activeMembers: number | null;
  activeFields: number | null;
  /* Fields with matches this month that have no fin_venue_fields row. Reported, never folded into
   * the count and never dropped. */
  activeFieldsUnmapped: number | null;
  monthLabel: string;
};

/* All four are worked out on the server (lib/homeUsCounts, /api/home/us-counts). */
type Figures = Pick<Snapshot, "revenueGross" | "monthlyPlayers" | "activeMembers"> & { activeFields: { mapped: number; unmapped: number } | null };
async function fetchFigures(): Promise<Figures> {
  const none: Figures = { revenueGross: null, monthlyPlayers: null, activeMembers: null, activeFields: null };
  try {
    const { data } = await supabase.auth.getSession();
    const r = await fetch("/api/home/us-counts", { headers: { Authorization: `Bearer ${data.session?.access_token ?? ""}` }, cache: "no-store" });
    return r.ok ? { ...none, ...((await r.json()) as Partial<Figures>) } : none;
  } catch { return none; }
}

export async function fetchSnapshot(): Promise<Snapshot> {
  const { revenueGross, monthlyPlayers, activeMembers, activeFields } = await fetchFigures();
  return {
    revenueGross, monthlyPlayers, activeMembers,
    activeFields: activeFields?.mapped ?? null,
    activeFieldsUnmapped: activeFields?.unmapped ?? null,
    monthLabel: currentMonthLabel(),
  };
}
