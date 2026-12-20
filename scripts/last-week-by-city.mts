// LAST WEEK BY CITY (Ryan, 2026-12-09): the slate review's one-page city summary, as a static HTML file.
// SINCE 2026-12-14 THE NUMBERS LIVE IN src/lib/lastWeekByCity.ts and the markup in src/lib/lastWeekByCityView.ts,
// shared with the Clubhouse page (/match-ops/slate-review, named Slate Review there). This file only reads the week, writes the file
// and the PDF, and prints the report. Watch shows up to 3 items since then (it was 2).
//
//   npx tsx --conditions=react-server scripts/last-week-by-city.mts 2026-11-30 [--out ~/Desktop/last-week-by-city-dec-6.html]
//   (--conditions=react-server lets it import Field Costs' own server-only reader, cancelChargeServer.ts.)
//
// The argument is the Monday the week starts on; the week is Monday to Sunday, compared on the match's
// wall-clock start_date (the same string compare the Reviews page uses, so no timezone can move a match).
//
// READ ONLY, AND NO MATCHDAY API CALLS. Everything comes from our copies in Supabase: mdapi_matches,
// mdapi_match_players, mdapi_users, mdapi_reviews (night pass + daytime sync), match_cancel_reasons and
// change_log. The script prints how fresh the week's rows are.
//
// THE NUMBERS
//   Made        matches in the week not cancelled (and not deleted in MatchDay).
//   Cancelled   LOW PLAYERS ONLY: cancelReasonFor (src/lib/cancelReasons.ts), the rule Health and the
//               Master Schedule use: a stored "Not enough players", or MatchDay's own auto-cancel. Slate
//               change, weather, facility, manager, other and unknown cancels are left out entirely.
//   Matches     made + low-player cancels.
//   Match / 18  Health's MATCHDAY MATCHES (healthModel.ratesOf): real players on the matches that were
//               played and have a cap, divided by 18, one decimal. A real player is a roster row that
//               rosterRowCounts keeps (not cancelled, not refunded, not WAITING), not a fake account
//               (mdapi_users.is_fake_player, the row's flag, or an @matchday.com email).
//   Reviews     average stars of real reviews (fake reviewers out, as the Reviews page) for matches in
//               the week, arrow against the week before.
//   Colour      cancel rate = low-player cancels / matches: green under 15%, yellow 15 to 30%, red over
//               30%. (The Nov 22 page's colours follow no single rule: Ryan's fallback, 2026-12-09.)
// Warsaw (licensee) is left out, and so is a city with no matches by this count (only slate changes).
// The Player Reviews and Watch lines are built mechanically; read them before the meeting. Player Reviews
// is a list of up to 3 lines (field, day, issue) in fixed wording from issuesOf: patterns read from the
// comment, then the issue tags. With nothing it can name it reads "Mostly positive", and "All positive"
// when no review is under 4 stars.

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { readFileSync, writeFileSync } from "node:fs";
import { chromium } from "playwright";
import { homedir } from "node:os";
import { buildLastWeekByCity } from "../src/lib/lastWeekByCity";
import { lwPageHtml } from "../src/lib/lastWeekByCityView";

/* ── ARGUMENTS ──────────────────────────────────────────────────────────────────────────────────── */
const args = process.argv.slice(2);
const weekStart = args.find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a));
if (!weekStart) { console.error("Usage: npx tsx --conditions=react-server scripts/last-week-by-city.mts YYYY-MM-DD (the Monday) [--out path]"); process.exit(2); }
const addDays = (ymd: string, n: number) => { const d = new Date(`${ymd}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const dowOf = (ymd: string) => new Date(`${ymd}T12:00:00Z`).getUTCDay();
if (dowOf(weekStart) !== 1) { console.error(`${weekStart} is not a Monday.`); process.exit(2); }
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const weekEnd = addDays(weekStart, 6);
const outIdx = args.indexOf("--out");
const defaultOut = `${homedir()}/Desktop/last-week-by-city-${MON[Number(weekEnd.slice(5, 7)) - 1].toLowerCase()}-${Number(weekEnd.slice(8, 10))}.html`;
const outPath = (outIdx >= 0 ? args[outIdx + 1] : defaultOut).replace(/^~/, homedir());

/* ── SUPABASE (service role, from .env.local; nothing is written) ───────────────────────────────── */
const envText = readFileSync(new URL("../.env.local", import.meta.url), "utf8");
const readVar = (n: string) => envText.match(new RegExp(`^(?:export\\s+)?${n}\\s*=\\s*(.+)$`, "m"))?.[1].trim().replace(/^["']|["']$/g, "") ?? process.env[n];
const sb: SupabaseClient = createClient(readVar("NEXT_PUBLIC_SUPABASE_URL")!, readVar("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

const report = await buildLastWeekByCity(sb, weekStart);
const html = lwPageHtml(report);
if (/[—–]/.test(html)) throw new Error("The page contains an em or en dash.");
writeFileSync(outPath, html);

/* PDF ALONGSIDE THE HTML (Ryan, 2026-12-09): headless Chromium via Playwright, Letter landscape, small margins,
 * backgrounds on. The print CSS keeps each city card on one page and fits the money table to the width. */
const pdfPath = outPath.replace(/\.html?$/i, "") + ".pdf";
{
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: "load" });
    await page.pdf({ path: pdfPath, format: "Letter", landscape: true, printBackground: true, margin: { top: "0.3in", right: "0.3in", bottom: "0.3in", left: "0.3in" } });
  } finally {
    await browser.close();
  }
}

const [first, ...rest] = report.log;
console.log(`${first} Wrote ${outPath} and ${pdfPath}`);
for (const l of rest) console.log(l);
