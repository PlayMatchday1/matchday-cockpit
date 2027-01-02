import { loadOffUs, offUsNames, usDeclared, usProfiles } from "./usScope";
import { PROFILE } from "./growthViews";
import type { ProfileRow } from "./growthFromViews";
import "server-only"; // no-op under --conditions=react-server
// THE BODY OF GET /api/lifecycle/acquisition, moved here unchanged (2026-11-02) so the staff app's
// Players route can run it after its OWN gate (a city-confined account, filtered by city there). The
// desktop route keeps authenticateLifecycle, which now refuses confined accounts; behaviour otherwise
// unchanged.
/* GET /api/lifecycle/acquisition?since=&until=[&compare=1]
 *
 * The Acquisition page's own payload: the Website table (current and comparison), Apple's first-time
 * downloads by source and per Website row (0210, lib/acquisitionModel.downloadsTable), how current
 * each source is — and EACH SOURCE'S WINDOW, trimmed
 * to that source's own "data through" day, with its comparison the trimmed window a month earlier
 * (lib/acquisitionModel.sourceWindows). The Ads table comes from /api/lifecycle/ads, given the meta
 * window from here. A server route because every acq_* table is service-role only (0203). Gated on
 * can_access_lifecycle. Read-only.
 */

import { selectAll } from "@/lib/supabasePagination";
import { loadActiveCities } from "@/lib/activeCities";
import {
  OTHER_CITIES, marketsFrom, FIRST_TIME, WEB_FEED_FROM, addMeasures, addOurs, androidAdsets, downloadsTable, metaIphoneDays, websiteDownloads, websiteEstimate, websiteFallbackOn, type Coverage, type DlRow, emptyMeasures, emptyOurs, marketLabel, marketOfDeclared, marketOfMatchCity, marketRank, pageRanks,
  comparisonWindow, sourceWindows, type CompareMode, webByMarket, websiteTable, type ClickRow, type GscRow, type MarketRowView, type MarketSide,
  type MetaSide, type OursSide, type PageMapRow, type PageRank, type QueryRow, type WebRow, type Window,
} from "@/lib/acquisitionModel";
import { buildAdsOverview, META_REG_FROM, type AcqRow, type DimRow, type FlatRow, type GeoRow } from "@/lib/adsOverview";
import { META_ADSET_FLOOR_YMD } from "@/lib/metaAdSpend";
import { firstMatchSpend } from "@/lib/firstMatchCost";

const YMD = /^\d{4}-\d{2}-\d{2}$/;

/** An ad set whose Meta metro is no active city (Acquisition's Unmapped section). */
export type UnmappedAdset = { adsetId: string; adsetName: string | null; campaignName: string | null; spendCents: number;
  installs: number | null; metaRegs: number | null; regSpendCents: number; topMarket: string | null };

export async function acquisitionResponse(auth: { supabase: import("@supabase/supabase-js").SupabaseClient }, url: URL): Promise<Response> {
  const q = (k: string) => { const v = url.searchParams.get(k); return v && YMD.test(v) ? v : null; };
  const since = q("since"), until = q("until");
  if (!since || !until || until < since) return Response.json({ error: "since and until (YYYY-MM-DD) are required" }, { status: 400 });
  const compare = url.searchParams.get("compare") === "1";
  // vs=month: the same days last month; anything else: the same number of days just before (the
  // default since 2026-11-09, Ryan: "this week vs last week").
  const mode: CompareMode = url.searchParams.get("vs") === "month" ? "month" : "prev";

  try {
    const sb = auth.supabase;
    /* The market rows: growth_cities' visible cities (lib/activeCities), then Other cities. */
    const mk = marketsFrom(await loadActiveCities(sb));
    const latest = async (table: string, col: string) => {
      const { data, error } = await sb.from(table).select(col).order(col, { ascending: false }).limit(1);
      if (error) throw new Error(`${table}: ${error.message}`);
      return ((data?.[0] as unknown as Record<string, string> | undefined)?.[col]) ?? null;
    };
    // 1 — how current each source is, then every window from it
    const [gscThrough, webThrough, appThrough, metaThrough] = await Promise.all([
      latest("acq_gsc_page_daily", "day"), latest("acq_web_page_daily", "day"), latest("acq_app_event_daily", "day"), latest("fin_meta_adset_daily", "spend_date"),
    ]);
    /* Apple: the newest STANDARD day stored (Detailed only splits, so it never sets "through"). */
    const appleDay = async (report: string, asc: boolean) => {
      const { data, error } = await sb.from("acq_asc_downloads_daily").select("day").eq("report", report).order("day", { ascending: asc }).limit(1);
      if (error) throw new Error(`acq_asc_downloads_daily: ${error.message}`);
      return (data?.[0]?.day as string | undefined) ?? null;
    };
    /* Detailed COVERAGE is each stored Detailed file's first..last day (acq_asc_instance), not the
     * days that have rows: Detailed drops small rows, so a covered day can be empty. Every DAILY
     * instance is stored (lib/ascAnalytics), so the union of their ranges is what Apple has split. */
    const covRead = sb.from("acq_asc_instance").select("first_day, last_day").eq("report", "detailed").eq("granularity", "DAILY");
    const [appleThrough, covRes, siteRes] = await Promise.all([
      appleDay("standard", false), covRead,
      // Has Apple's daily Detailed feed named playmatchday.com yet? (the Website total's fallback)
      sb.from("acq_asc_downloads_daily").select("day").eq("report", "detailed").ilike("source_info", "%playmatchday.com%").gte("day", WEB_FEED_FROM).limit(1),
    ]);
    if (covRes.error) throw new Error(`acq_asc_instance: ${covRes.error.message}`);
    if (siteRes.error) throw new Error(`acq_asc_downloads_daily: ${siteRes.error.message}`);
    const coverage = (covRes.data ?? []) as Coverage;
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
    const webFallback = websiteFallbackOn(today, (siteRes.data ?? []).length > 0);
    const freshness = { gsc: gscThrough, web: webThrough, app: appThrough, meta: metaThrough, apple: appleThrough };
    const windows = sourceWindows({ since, until }, freshness, compare, mode);

    // 2 — the rows, from the earliest window any source needs
    const starts = Object.values(windows).flatMap((w) => [w.cur.since, ...(w.cmp ? [w.cmp.since] : [])]).sort();
    const from = starts[0], to = until;
    // Our own counts: the range through today, against the same days last month.
    const oursCur: Window = { since, until }, oursCmp: Window | null = compare ? comparisonWindow(mode, since, until) : null;
    // Meta never reaches before the Aug 1 rebuild (a different account structure, not an empty month).
    const clampMeta = (w: Window | null): Window | null => {
      if (!w) return null;
      const s2 = w.since > META_ADSET_FLOOR_YMD ? w.since : META_ADSET_FLOOR_YMD;
      return w.until >= s2 ? { since: s2, until: w.until } : null;
    };
    const metaCur = clampMeta(windows.meta.cur), metaCmp = clampMeta(windows.meta.cmp);
    const metaFrom = [metaCur?.since, metaCmp?.since].filter(Boolean).sort()[0] as string | undefined;
    const oursFrom = oursCmp && oursCmp.since < since ? oursCmp.since : since;
    const none = <T,>() => Promise.resolve([] as T[]);
    /* US ONLY (Ryan, 2027-01-02, lib/usScope): Warsaw sign-ups and Warsaw players are not in any count here. They used to
     * sit inside "Other cities" and the totals. */
    const off = await loadOffUs(sb, []), offNames = offUsNames(off);
    const [map, gsc, web, clicks, geo, flat, dim, acqAll, gscQ, dl] = await Promise.all([
      selectAll<PageMapRow>(() => sb.from("acq_page_map").select("match_kind, pattern, market_key, page_kind, label, sort_order").order("id")),
      selectAll<GscRow>(() => sb.from("acq_gsc_page_daily").select("day, page_url, clicks, impressions, position_x_impressions").gte("day", from).lte("day", to).order("day").order("page_url")),
      selectAll<WebRow>(() => sb.from("acq_web_page_daily").select("day, page_path, sessions").gte("day", from).lte("day", to).order("day").order("page_path")),
      selectAll<ClickRow>(() => sb.from("acq_web_store_click_daily").select("day, page_path, method, clicks").eq("method", "outbound_link").gte("day", from).lte("day", to).order("day").order("page_path").order("method").order("store").order("tag")),
      metaFrom ? selectAll<GeoRow>(() => sb.from("fin_meta_adset_market_daily").select("spend_date, adset_id, market_raw, market_key, spend_cents, clicks").gte("spend_date", metaFrom).lte("spend_date", until).order("spend_date").order("ad_account_id").order("adset_id").order("market_raw")) : none<GeoRow>(),
      metaFrom ? selectAll<FlatRow & { campaign_id: string | null }>(() => sb.from("fin_meta_adset_daily").select("spend_date, adset_id, campaign_id, spend_cents, installs, clicks, registrations").gte("spend_date", metaFrom).lte("spend_date", until).order("spend_date").order("ad_account_id").order("adset_id")) : none<FlatRow & { campaign_id: string | null }>(),
      selectAll<DimRow & { campaign_id: string | null }>(() => sb.from("fin_meta_adset").select("adset_id, campaign_id, adset_name, campaign_name, market_key, market_raw, market_confidence, optimization_goal, attribution_spec").order("ad_account_id").order("adset_id")),
      selectAll<AcqRow>(() => sb.from("growth_acquisition_daily").select("signup_date, declared_city_raw, registrations, became_players, played_within_7d, played_within_30d").gte("signup_date", oursFrom).lte("signup_date", until).order("signup_date").order("declared_city_raw")),
      // GOOGLE RANK (0209): only the "pickup soccer …" / "pick up soccer …" queries are read; the
      // model picks each market's exact set out of them (lib/acquisitionModel.rankQueriesFor).
      /* BEFORE 0209 IS APPLIED the table does not exist: that ONE read falls back to no ranks
       * ("—"), because code can deploy before a migration does. Any other failure still throws. */
      selectAll<QueryRow>(() => sb.from("acq_gsc_query_daily").select("day, page_url, query, impressions, position_x_impressions")
        .gte("day", from).lte("day", to).or("query.ilike.pickup soccer%,query.ilike.pick up soccer%")
        .order("day").order("page_url").order("query"))
        .catch((e: unknown) => { if (/acq_gsc_query_daily/.test(String((e as Error)?.message)) && /schema cache|does not exist/.test(String((e as Error)?.message))) return [] as QueryRow[]; throw e; }),
      // APPLE (0210): first-time downloads only, both reports; nothing until the first file is stored.
      /* Page Type and Page Title arrive with 0211; BEFORE it is applied the read falls back to the
       * columns 0210 has (no custom product page can be seen). Any other failure still throws. */
      appleThrough ? selectAll<DlRow>(() => sb.from("acq_asc_downloads_daily")
        .select("day, report, download_type, source_type, source_info, campaign, territory, counts, page_type, page_title")
        .eq("download_type", FIRST_TIME).gte("day", from).lte("day", to)
        .order("day").order("report").order("download_type").order("source_type").order("source_info").order("campaign").order("territory").order("page_type").order("page_title"))
        .catch((e: unknown) => {
          if (!/page_type|page_title/.test(String((e as Error)?.message))) throw e;
          return selectAll<DlRow>(() => sb.from("acq_asc_downloads_daily").select("day, report, download_type, source_type, source_info, campaign, territory, counts")
            .eq("download_type", FIRST_TIME).gte("day", from).lte("day", to)
            .order("day").order("report").order("download_type").order("source_type").order("source_info").order("campaign").order("territory"));
        }) : none<DlRow>(),
    ]);
    const acq = acqAll.filter((r) => usDeclared(r.declared_city_raw, offNames));
    const ranksC = pageRanks(gscQ, windows.gsc.cur, map);
    const ranksP = windows.gsc.cmp ? pageRanks(gscQ, windows.gsc.cmp, map) : new Map<string, PageRank>();

    /* ── META, PER MARKET, OVER ONE WINDOW ─────────────────────────────────────────────────────
     * Spend / installs / cost per new player over the window; Meta's registrations only from Sep 12
     * (the day it could see them) — a window starting earlier counts from Sep 12, and says so. */
    const metaSide = (w: Window | null) => {
      if (!w) return { by: new Map<string, MetaSide>(), notAttributedCents: 0, unmapped: [] as UnmappedAdset[], regSince: null as string | null };
      const inW = <T extends { spend_date: string }>(xs: T[], a: string) => xs.filter((x) => x.spend_date >= a && x.spend_date <= w.until);
      const acqW = acq.filter((a) => a.signup_date >= w.since && a.signup_date <= w.until);
      const main = buildAdsOverview({ geo: inW(geo, w.since), flat: inW(flat, w.since), dim, acq: acqW, markets: mk });
      const regFrom = w.since >= META_REG_FROM ? w.since : w.until >= META_REG_FROM ? META_REG_FROM : null;
      const reg = regFrom && regFrom !== w.since
        ? new Map(buildAdsOverview({ geo: inW(geo, regFrom), flat: inW(flat, regFrom), dim, acq: acqW.filter((a) => a.signup_date >= regFrom), markets: mk }).rows.map((r) => [r.marketKey, r]))
        : null;
      const by = new Map<string, MetaSide>(main.rows.map((r) => {
        const rr = reg ? reg.get(r.marketKey) : r;
        return [r.marketKey, { spendCents: r.spendCents, installs: r.installs, metaRegs: regFrom ? rr?.metaRegistrations ?? null : null,
          regSpendCents: regFrom ? rr?.spendCents ?? 0 : 0, metaPlayers: r.becamePlayers }];
      }));
      /* UNMAPPED (Ryan, 2026-11-09): every ad set whose metro is no active city, by name, with Meta's
       * own spend, installs and registrations — all counted in the Total. Registrations use the same
       * from-Sep-12 window as a market row's. */
      const regNa = reg ? new Map(buildAdsOverview({ geo: inW(geo, regFrom!), flat: inW(flat, regFrom!), dim, acq: [], markets: mk }).notAttributed.map((n) => [n.adsetId, n])) : null;
      const unmapped: UnmappedAdset[] = main.notAttributed.map((n) => {
        const rn = regNa ? regNa.get(n.adsetId) : n;
        return { adsetId: n.adsetId, adsetName: n.adsetName, campaignName: n.campaignName, spendCents: n.spendCents, installs: n.installs,
          metaRegs: regFrom ? rn?.registrations ?? null : null, regSpendCents: regFrom ? rn?.spendCents ?? 0 : 0,
          topMarket: n.topMarkets[0]?.marketRaw ?? null };
      });
      return { by, notAttributedCents: main.notAttributed.reduce((a, n) => a + n.spendCents, 0), unmapped, regSince: regFrom && regFrom !== w.since ? regFrom : null };
    };
    /* FIRST-TIME PLAYERS, PLAYER ACTIVITY'S OWN ROWS (Ryan, 2026-10-05): growth_player_profile, a
     * person in the day of their first match ever and that match's city. first_match_date is already
     * a wall-clock DAY (growth_participation slices start_date), so it is compared as-is. */
    const allFirsts = await selectAll<{ user_id: number; first_match_date: string; first_match_city: string | null }>(() =>
      sb.from("growth_player_profile").select("user_id, first_match_date, first_match_city")
        .gte("first_match_date", oursFrom).lte("first_match_date", until).order("user_id"));
    // A US player whose first match ever was in Warsaw is first-time in the US on their first US match.
    const abroad: ProfileRow[] = [];
    for (const c of off.cities) abroad.push(...await selectAll<ProfileRow>(() => sb.from("growth_player_profile").select(PROFILE).eq("first_match_city", c).order("user_id")));
    const firsts = [
      ...allFirsts.filter((f) => !off.players.has(Number(f.user_id)) && !off.cities.has(f.first_match_city ?? "")),
      ...usProfiles(abroad, off).filter((p) => String(p.first_match_date) >= oursFrom && String(p.first_match_date) <= until),
    ];
    /* What each of those first matches cost us (free spot, first-match or referral code), for "Fully
     * loaded cost per new player" (lib/firstMatchCost). */
    const spendOf = await firstMatchSpend(sb, firsts);
    const oursSide = (w: Window | null) => {
      const by = new Map<string, OursSide>();
      if (!w) return by;
      const at = (k: string) => { const e = by.get(k) ?? emptyOurs(); by.set(k, e); return e; };
      for (const r of acq) {
        if (r.signup_date < w.since || r.signup_date > w.until) continue;
        at(marketOfDeclared(r.declared_city_raw, mk)).registrations += Number(r.registrations);
      }
      for (const f of firsts) {
        const d = String(f.first_match_date).slice(0, 10);
        if (d < w.since || d > w.until) continue;
        const e = at(marketOfMatchCity(f.first_match_city, mk));
        e.firstTime += 1;
        for (const x of spendOf.get(Number(f.user_id)) ?? []) {
          if (x.kind === "free") { e.freeCents += x.cents; e.freeN += 1; }
          else if (x.kind === "code") { e.codeCents += x.cents; e.codeN += 1; }
          else { e.refCents += x.cents; e.refN += 1; }
        }
      }
      return by;
    };

    /* ── WHAT THE SHARED RULE LEFT OUT OF THIS RANGE (0208), so the exclusion is visible ────────
     * Accounts that completed signup in the range and are not counted: staff, @matchday.com and fake
     * accounts ('internal'), and a re-registered player's second account ('re_registration'). A few
     * hundred rows in all, so they are read whole and dated here on the same Chicago clock the
     * registrations use. */
    const notCounted = await selectAll<{ account_id: number; status: string; completed_sign_up_at: string | null; declared_city_raw: string | null }>(() =>
      sb.from("growth_account").select("account_id, status, completed_sign_up_at, declared_city_raw").neq("status", "counted").order("account_id"));
    const excludedIn = (w: Window) => {
      const out = { internal: 0, reRegistrations: 0 };
      for (const a of notCounted) {
        if (!a.completed_sign_up_at || !usDeclared(a.declared_city_raw, offNames)) continue;
        const d = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date(a.completed_sign_up_at));
        if (d < w.since || d > w.until) continue;
        if (a.status === "internal") out.internal += 1; else out.reRegistrations += 1;
      }
      return out;
    };

    const current = {
      website: websiteTable({ win: { gsc: windows.gsc.cur, web: windows.web.cur }, map, gsc, web, clicks }),
    };
    const cmp = compare && windows.gsc.cmp && windows.web.cmp && windows.app.cmp ? {
      website: websiteTable({ win: { gsc: windows.gsc.cmp, web: windows.web.cmp }, map, gsc, web, clicks }),
    } : null;
    /* ── THE MARKET ROWS ──────────────────────────────────────────────────────────────────────── */
    const mC = metaSide(metaCur), mP = compare ? metaSide(metaCmp) : null;
    const oC = oursSide(oursCur), oP = compare ? oursSide(oursCmp) : null;
    const wC = webByMarket(current.website, mk), wP = cmp ? webByMarket(cmp.website, mk) : null;
    const keys = [...mk.keys, OTHER_CITIES];
    const side = (k: string, m: ReturnType<typeof metaSide> | null, metaWin: Window | null, o: Map<string, OursSide>, w: ReturnType<typeof webByMarket>): MarketSide => ({
      meta: metaWin && m ? m.by.get(k) ?? (k === OTHER_CITIES ? null : { spendCents: 0, installs: null, metaRegs: null, regSpendCents: 0, metaPlayers: 0 }) : null,
      ours: o.get(k) ?? emptyOurs(),
      web: w.get(k)?.m ?? emptyMeasures(),
      rank: null,
    });
    const markets: MarketRowView[] = keys.map((k) => ({
      key: k, label: marketLabel(k, mk),
      pages: (wC.get(k)?.pages ?? []).map((p) => ({ ...p, ...(ranksC.get(p.path) ?? { rank: null, coreImpressions: 0, queries: [] }) })),
      cur: { ...side(k, mC, metaCur, oC, wC), rank: k === OTHER_CITIES ? null : marketRank(k, ranksC, map) },
      prev: compare && oP && wP ? { ...side(k, mP, metaCmp, oP, wP), rank: k === OTHER_CITIES ? null : marketRank(k, ranksP, map) } : null,
    })).filter((r) => mk.keys.includes(r.key) || r.cur.ours.registrations > 0 || r.cur.ours.firstTime > 0 || r.cur.web.visits > 0);
    const sum = (sideOf: (r: MarketRowView) => MarketSide | null, notAttr: number, un: readonly UnmappedAdset[] = []) => {
      const web = emptyMeasures(); let spend = notAttr, anyMeta = false; const ours = emptyOurs();
      /* META'S OWN COUNTS, TOTALLED for the Meta ads table. null stays null — a market Meta reported
       * nothing for adds nothing, and a column with no market reporting reads "—", not 0. Unmapped ad
       * sets count here too (their spend is already in notAttr). */
      let installs: number | null = null, metaRegs: number | null = null, regSpendCents = 0;
      for (const u of un) {
        regSpendCents += u.regSpendCents;
        if (u.installs != null) installs = (installs ?? 0) + u.installs;
        if (u.metaRegs != null) metaRegs = (metaRegs ?? 0) + u.metaRegs;
      }
      for (const r of markets) {
        const s2 = sideOf(r); if (!s2) continue; addMeasures(web, s2.web);
        addOurs(ours, s2.ours);
        if (s2.meta) {
          anyMeta = true; spend += s2.meta.spendCents; regSpendCents += s2.meta.regSpendCents;
          if (s2.meta.installs != null) installs = (installs ?? 0) + s2.meta.installs;
          if (s2.meta.metaRegs != null) metaRegs = (metaRegs ?? 0) + s2.meta.metaRegs;
        }
      }
      return { spendCents: anyMeta || notAttr ? spend : null, installs, metaRegs, regSpendCents, ...ours, web };
    };
    /* THE TOTAL ROW'S WEBSITE COLUMNS ARE THE WHOLE SITE (Ryan, 2026-10-04): the markets plus
     * Homepage and site-wide plus Other pages, so they match the Website store clicks tile. */
    const totals = {
      cur: { ...sum((r) => r.cur, mC.notAttributedCents, mC.unmapped), web: current.website.total },
      prev: compare ? { ...sum((r) => r.prev, mP?.notAttributedCents ?? 0, mP?.unmapped ?? []), web: cmp?.website.total ?? emptyMeasures() } : null,
    };
    /* APPLE'S TABLE, every number over the Apple window. Meta's iPhone installs and spend come per day
     * from the same ad-set rows as the Meta table, over exactly those days. */
    const meta = { floor: META_ADSET_FLOOR_YMD, byDay: metaIphoneDays(flat, androidAdsets(dim)) };
    const dlTable = (w: Window) => downloadsTable(dl, w, coverage, meta);
    const webDl = (w: Window) => {
      const r = websiteDownloads(dl, w, map, mk);
      return { byRow: Object.fromEntries(r.byRow), site: r.site, est: webFallback ? websiteEstimate(dlTable(w)) : null };
    };
    const siteGroup = (w: typeof current.website, key: string) => w.groups.find((g) => g.key === key) ?? null;

    return Response.json({
      since, until, windows, current, compare: cmp, freshness, mappedRows: map.length, generatedAt: new Date().toISOString(),
      markets, totals,
      notAttributed: { cur: mC.notAttributedCents, prev: mP?.notAttributedCents ?? null },
      unmapped: { cur: mC.unmapped, prev: mP ? mP.unmapped : null },
      excluded: excludedIn(oursCur),
      metaWindow: { cur: metaCur, regSince: mC.regSince },
      site: { cur: siteGroup(current.website, "site"), prev: cmp ? siteGroup(cmp.website, "site") : null },
      otherPages: { cur: siteGroup(current.website, "unmapped"), prev: cmp ? siteGroup(cmp.website, "unmapped") : null },
      cities: { cur: siteGroup(current.website, "cities"), prev: cmp ? siteGroup(cmp.website, "cities") : null },
      // Apple, over Apple's own window (its "data through" day); null until the first file is stored.
      downloads: appleThrough ? {
        window: windows.apple.cur,
        cur: dlTable(windows.apple.cur),
        prev: windows.apple.cmp ? dlTable(windows.apple.cmp) : null,
        web: { cur: webDl(windows.apple.cur), prev: windows.apple.cmp ? webDl(windows.apple.cmp) : null },
        webFallback,
        splitStart: coverage.map((c) => c.first_day).filter(Boolean).sort()[0] ?? null,
      } : null,
    }, { headers: { "Cache-Control": "private, max-age=60" } });
  } catch (e) {
    console.error("[api/lifecycle/acquisition] failed", e);
    return Response.json({ error: e instanceof Error ? e.message : "Failed to build the acquisition payload" }, { status: 500 });
  }
}
