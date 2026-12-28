"use client";

// THE MAP TAB of /growth/locations. Data: GET /api/growth/locations/map — Supabase only, never
// MatchDay (the API dyno's 512 MB quota; Ryan's hard rule). Every number on this tab is computed on
// the server (src/lib/locationsMap.ts); this file only picks which of them to show.
//
// The city lives in the URL (?tab=map&city=<id>) via onCity, so a shared link opens that city.
// Reach (3 / 5 / 10 / 15 mi; km on the Poland tab, /match-ops/market-locations) and the selected pin or bubble are view state, not URL state.

import dynamic from "next/dynamic";
import { compareCityLabels } from "@/lib/cityOrder";
import { useCallback, useEffect, useMemo, useState, useRef } from "react";
import { supabase } from "@/lib/supabase";
import { REACHES, type LocationsMap, type MapField, type MapZip, type NationalZip, type Reach } from "@/lib/locationsMap";
import type { NatFilter, PlayedClosed, Selection, ViewBounds } from "@/components/LocationsLeaflet";
import { MARKS_CSS, bubbleHtml, cityTagHtml, pinHtml, testPinHtml } from "@/components/locationsMarks";
import LocationsWherePlay from "@/components/LocationsWherePlay";
import LocationsPlayersPanel from "@/components/LocationsPlayersPanel";
import type { AreaPlayer } from "@/lib/areaPlayers";
import LocationsCompetitorCard, { PlaceVenueCard, SharedVenueCard, type Placing } from "@/components/LocationsCompetitorCard";
import { COMP_CSS, SOURCE_FILL, SOURCE_NAME, compHtml, sharedHtml, type CompetitorPayload, type CompetitorVenue, type SharedVenue } from "@/lib/competitorVenues";
import { fmtDistance, type DistanceUnit } from "@/lib/locationScopes";
import LocationsTestFields, { TEST_FIELDS_CSS, pinsInView, useTestFields } from "@/components/LocationsTestFields";
import { ACTIVITIES, ACTIVITY_FILL, ACTIVITY_INK, ACTIVITY_LABEL, ACTIVITY_SHORT, type Activity, type BubblePlays, type PlayField } from "@/lib/wherePlayed";

// Legend samples: the SAME HTML the map draws (locationsMarks), shrunk — so the legend cannot drift
// from the marks. Static strings built from constants; nothing user-supplied goes into them.
const Sample = ({ html, scale = 0.72 }: { html: string; scale?: number }) => (
  <i className="lm-sample" style={{ transform: `scale(${scale})` }} dangerouslySetInnerHTML={{ __html: html }} />
);

// Leaflet needs `window` on import — client-only, and only once this tab is opened.
const LocationsLeaflet = dynamic(() => import("@/components/LocationsLeaflet"), {
  ssr: false,
  loading: () => <div className="lm-map lm-map-loading">Loading map…</div>,
});

const IN_REACH = "#1baf7a";
const GAP = "#eb6834";
const int = (n: number) => n.toLocaleString("en-US");
const pct = (n: number, d: number) => (d > 0 ? `${Math.round((n / d) * 100)}%` : "—");
const NO_PLAYERS = "No players have set a location here yet.";
const TOP_N = 5;
/** "Show all (N)" under a list cut to its top 5, "Show less" once open. Nothing when the list is short. */
const ShowMore = ({ total, open, onToggle, testId }: { total: number; open: boolean; onToggle: () => void; testId: string }) =>
  total > TOP_N ? (
    <button type="button" className="lm-more" data-testid={testId} aria-expanded={open} onClick={onToggle}>
      {open ? "Show less" : `Show all (${total.toLocaleString("en-US")})`}
    </button>
  ) : null;
type PanelTab = "test" | "fields" | "gaps";
const NAT_FILTERS: { key: NatFilter; label: string }[] = [
  { key: "all", label: "All players" }, { key: "in_market", label: "In market" }, { key: "waitlist", label: "Outside coverage" },
];

export default function LocationsMapTab({ cityId, reloadKey, onCity, isAdmin, onLoading, apiBase = "/api/growth/locations", unit = "mi", home, competitors = true }: {
  cityId: number | null;
  reloadKey: number;
  onCity: (id: number | null) => void;
  /** Admins see "Players in this area" under the map (the route also refuses anyone else). */
  isAdmin: boolean;
  /** SCOPED (the Poland tab): its map route's base, the unit that route answers in (reaches and
   *  every distance), where the map opens, and no competitor layer (Growth's route, US only). */
  apiBase?: string;
  /** Told when the map's own read starts and ends: the page's Refresh button follows it on this tab. */
  onLoading?: (loading: boolean) => void;
  unit?: DistanceUnit;
  home?: [number, number];
  competitors?: boolean;
}) {
  const mi = (n: number | null) => fmtDistance(n, unit);
  const U = unit, UL = unit === "km" ? "km" : "miles";
  /* ONE REQUEST PER VIEW (2026-10-27): All cities and each city fetch only their own share of the map
   * (locationsMapSlice.ts), kept for the visit so going back is instant; Refresh (reloadKey) drops them. */
  const viewKey = cityId == null ? "all" : `c${cityId}`;
  const [maps, setMaps] = useState<{ reload: number; byKey: Record<string, LocationsMap> }>({ reload: reloadKey, byKey: {} });
  const data: LocationsMap | null = (maps.reload === reloadKey ? maps.byKey[viewKey] : undefined) ?? null;
  const [error, setError] = useState<string | null>(null);
  const [reach, setReach] = useState<Reach>(10); // default reach is 10 (miles; km on the Poland tab) (Ryan, 2026-10-08)
  const [selected, setSelected] = useState<Selection>(null);
  const [highlight, setHighlight] = useState<number | null>(null);
  const [natFilter, setNatFilter] = useState<NatFilter>("all");
  const [selNat, setSelNat] = useState<string | null>(null);
  const [focus, setFocus] = useState<{ lat: number; lng: number; zoom: number; n: number } | null>(null);
  const [showRadius, setShowRadius] = useState(false);
  // FIELD REACH RINGS are off by default (Ryan, 2026-10-09); a selected field still shows its own.
  const [showReach, setShowReach] = useState(false);
  const [howOpen, setHowOpen] = useState(false);
  // PHONE WIDTH: the side panel stacks under the map, closed until asked for (Ryan, 2026-10-29).
  const [panelOpen, setPanelOpen] = useState(false);
  // COLOUR BY (Ryan, 2026-10-08): Coverage is today's map; Activity colours bubbles by when their
  // players last played, from bubbles the server already split so no bubble mixes two buckets.
  const [colourBy, setColourBy] = useState<"coverage" | "activity">("coverage");
  const [actFilter, setActFilter] = useState<Activity | "all">("all");
  const [bounds, setBounds] = useState<ViewBounds | null>(null);
  // Collapsed on every page load; the Fields list collapses again when the city changes.
  const [showAllOutside, setShowAllOutside] = useState(false);
  const [showAllFields, setShowAllFields] = useState(false);
  useEffect(() => { setShowAllFields(false); }, [cityId]);
  /* TEST FIELDS (2026-10-27): Growth's US map only, never a scoped one. LocationsTestFields.tsx. */
  const tf = useTestFields(apiBase === "/api/growth/locations");
  // One selection at a time: a field or bubble clears the test pin, and a test pin clears the field or bubble.
  const tfSelect = tf.setSelected;
  useEffect(() => { if (selected) tfSelect(null); }, [selected, tfSelect]);
  useEffect(() => { if (tf.selected) { setSelected(null); setHighlight(null); } }, [tf.selected]);
  /* PANEL TABS (2026-11-08): Test fields / Fields / Gaps. A test pin picked on the map opens Test fields. */
  const [ptab, setPtab] = useState<PanelTab>("test");
  const ptabShown: PanelTab = ptab === "test" && !tf.enabled ? "fields" : ptab;
  useEffect(() => { if (tf.selected) setPtab("test"); }, [tf.selected]);
  // Fetch Leaflet's code NOW, alongside the data, not after it: it was a second wait of 0.5 to 2 s.
  useEffect(() => { void import("@/components/LocationsLeaflet"); }, []);

  const freshFor = useRef(reloadKey);
  const load = useCallback(async () => {
    const key = viewKey, rk = reloadKey;
    setError(null);
    onLoading?.(true);
    // The first read after Refresh skips the server's kept copy (locationsInputs.ts); later views reuse it.
    const q = new URLSearchParams();
    if (cityId != null) q.set("city", String(cityId));
    if (freshFor.current !== rk) q.set("fresh", "1");
    freshFor.current = rk;
    try {
      const { data: sess } = await supabase.auth.getSession();
      const token = sess.session?.access_token;
      const res = await fetch(`${apiBase}/map${q.size ? `?${q}` : ""}`, {
        cache: "no-store", signal: AbortSignal.timeout(60_000), headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
      setMaps((m) => ({ reload: rk, byKey: { ...(m.reload === rk ? m.byKey : {}), [key]: body as LocationsMap } }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    finally { onLoading?.(false); }
  }, [apiBase, cityId, viewKey, reloadKey, onLoading]);
  const haveView = data != null;
  useEffect(() => { if (!haveView) void load(); }, [load, haveView]);
  // A city id the map does not know (a stale link) opens All cities, as it always did.
  useEffect(() => { if (data && cityId != null && data.cities.length > 0 && !data.cities.some((c) => c.id === cityId)) onCity(null); }, [data, cityId, onCity]);

  /* COMPETITORS (Ryan, 2026-10-09): venues from competitor_venues, what they sell from the
   * Competitors page's capture. Read for anyone with Growth; "Show competitors" is off by default. */
  const [comp, setComp] = useState<CompetitorPayload | null>(null);
  const [compErr, setCompErr] = useState<string | null>(null);
  const [showComp, setShowComp] = useState(false);
  const [selComp, setSelComp] = useState<number | null>(null);
  const [selShared, setSelShared] = useState<number | null>(null);
  /* PLACING (Ryan, 2026-10-09): an admin drops an unplaced venue's square in its city, drags it, and
   * saves pin and address together in ONE request. Nothing is written until Save. */
  const [placing, setPlacing] = useState<Placing | null>(null);
  const [moving, setMoving] = useState<number | null>(null);
  const [compMsg, setCompMsg] = useState<{ text: string; bad: boolean } | null>(null);
  const loadComp = useCallback(async () => {
    if (!competitors) return;
    try {
      const { data: sess } = await supabase.auth.getSession();
      const token = sess.session?.access_token;
      const res = await fetch("/api/growth/locations/competitors", { cache: "no-store", headers: token ? { Authorization: `Bearer ${token}` } : {} });
      const body = await res.json();
      if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
      setComp(body as CompetitorPayload); setCompErr(null);
    } catch (e) { setCompErr(e instanceof Error ? e.message : String(e)); }
  }, [competitors]);
  useEffect(() => { void loadComp(); }, [loadComp, reloadKey]);
  /* An admin's correction: ONLY the changed fields go in the body; the outcome comes from the read-back. */
  const saveComp = useCallback(async (id: number, set: Record<string, string | number | null>) => {
    setCompMsg(null);
    try {
      const { data: sess } = await supabase.auth.getSession();
      const token = sess.session?.access_token;
      const res = await fetch("/api/growth/locations/competitors", {
        method: "PATCH", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ id, set }),
      });
      const body = await res.json().catch(() => ({}));
      const outcome = String(body?.outcome ?? `HTTP ${res.status}`);
      setCompMsg({ text: outcome === "LANDED" ? "Saved." : `${outcome}${body?.error ? `: ${body.error}` : ""}`, bad: outcome !== "LANDED" });
      await loadComp();
      return outcome === "LANDED";
    } catch (e) {
      setCompMsg({ text: `UNKNOWN: ${e instanceof Error ? e.message : String(e)}. Reload before trying again.`, bad: true });
      return false;
    }
  }, [loadComp]);

  /* PLAYERS IN THIS AREA: admin only, fetched only for an admin. One request per view: a city's own
   * players (and anyone within reach of its venues), or everyone on All cities. The selection below
   * picks who is shown, so clicking around never refetches. */
  const [people, setPeople] = useState<AreaPlayer[] | null>(null);
  const [peopleErr, setPeopleErr] = useState<string | null>(null);
  useEffect(() => {
    if (!isAdmin) return;
    let live = true;
    setPeople(null); setPeopleErr(null);
    /* AFTER THE MAP (2026-10-27): asked for once this view's map data is in. All cities' table is 5,000
     * rows, and drawing it in the same moment as the map held the map back about 4 seconds. */
    if (!haveView) return;
    (async () => {
      try {
        const { data: sess } = await supabase.auth.getSession();
        const token = sess.session?.access_token;
        const res = await fetch(`/api/growth/locations/players${cityId != null ? `?city=${cityId}` : ""}`, { cache: "no-store", headers: token ? { Authorization: `Bearer ${token}` } : {} });
        const body = await res.json();
        if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
        if (live) { setPeople(body.players as AreaPlayer[]); setPeopleErr(null); }
      } catch (e) {
        if (live) setPeopleErr(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => { live = false; };
  }, [isAdmin, reloadKey, cityId, haveView]);

  /* A SELECTED TEST PIN'S PLAYERS can live anywhere (another city, outside coverage), so they come by id:
   * everyone within the largest reach of the pin, once per pin; the reach then filters them here. */
  const pinKey = tf.enabled ? tf.selected : null;
  const pinAll = pinKey ? tf.impact?.pins.find((p) => p.key === pinKey)?.members ?? null : null;
  const pinSig = pinKey && pinAll ? `${pinKey}|${pinAll.length}|${pinAll.reduce((s, m) => s + m.id, 0)}` : null;
  const [pinPeople, setPinPeople] = useState<{ sig: string; rows: AreaPlayer[] } | null>(null);
  useEffect(() => {
    if (!isAdmin || !pinSig || !pinAll) return;
    let live = true;
    (async () => {
      try {
        const { data: sess } = await supabase.auth.getSession();
        const token = sess.session?.access_token;
        const res = await fetch("/api/growth/locations/players", { method: "POST", cache: "no-store",
          headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify({ ids: pinAll.map((m) => m.id) }) });
        const body = await res.json();
        if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
        if (live) { setPinPeople({ sig: pinSig, rows: body.players as AreaPlayer[] }); setPeopleErr(null); }
      } catch (e) {
        if (live) setPeopleErr(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAdmin, pinSig, reloadKey]);

  // A new city starts with nothing selected; so does a new colouring (its bubbles are a different set).
  useEffect(() => { setSelected(null); setHighlight(null); setSelNat(null); setFocus(null); setSelComp(null); setSelShared(null); setMoving(null); setCompMsg(null); setPlacing(null); }, [cityId]);
  useEffect(() => { setSelected(null); setSelNat(null); if (colourBy === "coverage") setActFilter("all"); }, [colourBy]);
  const act = colourBy === "activity";
  const keep = useCallback((b: Activity | undefined) => !act || actFilter === "all" || b === actFilter, [act, actFilter]);

  const city = data?.cities.find((c) => c.id === cityId) ?? null;
  const fields = useMemo(() => (city ? (data?.fields ?? []).filter((f) => f.cityId === city.id) : []), [data, city]);
  const zips = useMemo(() => (city ? ((act ? data?.zipsActivity : data?.zips) ?? []).filter((z) => z.cityId === city.id && keep(z.bucket)) : []), [data, city, act, keep]);
  const fieldById = useMemo(() => new Map((data?.fields ?? []).map((f) => [f.id, f])), [data]);
  // Pills keep the city table's own order (by id), like Master Schedule; the list ranks by players.
  // Only cities with an active field are markets: they get pills and rows; the others are named once.
  const pillCities = useMemo(() => [...(data?.cities ?? [])].filter((c) => c.hasFields).sort((a, b) => compareCityLabels(a.name, b.name)), [data]);
  const noFieldCities = useMemo(() => (data?.cities ?? []).filter((c) => !c.hasFields), [data]);
  const cityById = useMemo(() => new Map((data?.cities ?? []).map((c) => [c.id, c])), [data]);
  const nationalSet = useMemo(() => (act ? data?.nationalActivity : data?.national) ?? [], [data, act]);
  const national = useMemo(() => nationalSet.filter((z) => (natFilter === "all" || z.verdict === natFilter) && keep(z.bucket)), [nationalSet, natFilter, keep]);
  const playFieldById = useMemo(() => new Map((data?.playFields ?? []).map((f) => [f.id, f])), [data]);
  // A selection the filter has hidden is dropped, so the detail card never describes an absent bubble.
  useEffect(() => { if (selNat && !national.some((z) => z.key === selNat)) setSelNat(null); }, [national, selNat]);

  if (error && !data) {
    return <div className="loc-card"><div className="loc-state">{error} <button type="button" className="loc-btn" onClick={() => void load()}>Retry</button></div></div>;
  }
  if (!data) return <div className="loc-card"><div className="loc-state">Loading map…</div></div>;
  if (data.cities.length === 0) {
    return <div className="loc-card"><div className="loc-state">{home
      ? "This market's city centre is not in the latest full location sync yet. The full sync runs once a day, overnight."
      : "No city centres yet: they come from the location sync, which has not completed a run."}</div></div>;
  }

  const fieldsSorted = [...fields].sort((a, b) => b.reach[reach] - a.reach[reach] || a.title.localeCompare(b.title));
  const gaps = zips.filter((z) => !z.inReach[reach]).slice(0, 4);
  // LONG LISTS SHOW THEIR TOP 5 (Ryan, 2026-10-27): New markets by players, Fields by players within reach.
  const outsideSorted = [...data.outside].sort((a, b) => b.players - a.players || a.place.localeCompare(b.place));
  const outsideShown = showAllOutside ? outsideSorted : outsideSorted.slice(0, TOP_N);
  const selField: MapField | null = selected?.kind === "field" ? fieldById.get(selected.id) ?? null : null;
  const selZip: MapZip | null = selected?.kind === "zip" ? zips.find((z) => z.key === selected.key) ?? null : null;
  const selNational: NationalZip | null = selNat ? nationalSet.find((z) => z.key === selNat) ?? null : null;
  /* WHERE THE SELECTED BUBBLE PLAYS: those field pins lit (a closed one gets a grey pin; a field in
   * another city is listed, never drawn — the map does not zoom out for it), and the table's "outside
   * this view" for a field the map is not showing. No lines and no ring (Ryan, 2026-10-09). */
  const selBubble: { lat: number; lng: number; plays: BubblePlays } | null = selZip ?? selNational ?? null;
  const inView = (f: PlayField) => f.lat != null && f.lng != null && (!bounds || (f.lat >= bounds.s && f.lat <= bounds.n && f.lng >= bounds.w && f.lng <= bounds.e));
  const outsideView = (f: PlayField | undefined) => !f || f.lat == null || (!!city && f.cityId !== city.id) || !inView(f);
  const playedClosed: PlayedClosed = selBubble ? selBubble.plays.fields.flatMap((r) => {
    const f = playFieldById.get(r.fieldId);
    if (!f || !f.closed || f.lat == null || f.lng == null || (city && f.cityId !== city.id)) return [];
    return [{ id: f.id, lat: f.lat, lng: f.lng, title: f.title }];
  }) : [];
  const playedFieldIds = new Set(selBubble ? selBubble.plays.fields.map((r) => r.fieldId) : []);

  /* WHO "PLAYERS IN THIS AREA" LISTS — the same keys the map's bubbles are built on, so the count in
   * the heading is the bubble's, the field card's or the city's own number. */
  const areaField: MapField | null = city ? selField ?? (highlight != null ? fieldById.get(highlight) ?? null : null) : null;
  /* A SELECTED TEST PIN lists the players within the current reach of it: the impact route's own
   * per-player reach (testFieldImpact PinMember), so the count is the pin's "Players within" number and
   * "No field nearby today" is its "New coverage". It wins over a field or bubble selection. */
  const selPin = tf.enabled && tf.selected ? tf.pins.find((p) => p.key === tf.selected) ?? null : null;
  const pinMembers = selPin ? tf.impact?.pins.find((p) => p.key === selPin.key)?.members ?? null : null;
  const area: { title: string; rows: AreaPlayer[]; within?: string; distance?: Map<number, number>; newCover?: Set<number>; fieldId?: number; waiting?: boolean; onClear?: () => void } = (() => {
    const all = people ?? [];
    if (selPin) {
      const near = (pinMembers ?? []).filter((m) => m.reach <= reach);
      const byId = new Map(near.map((m) => [m.id, m]));
      const pinRows = pinPeople && pinPeople.sig === pinSig ? pinPeople.rows : null;
      return { title: `${selPin.name} test`, within: ` within ${reach} ${U}`, rows: (pinRows ?? []).filter((p) => byId.has(p.id)),
        distance: new Map(near.map((m) => [m.id, m.mi])),
        newCover: new Set(near.filter((m) => m.fieldReach == null || m.fieldReach > reach).map((m) => m.id)),
        waiting: pinMembers == null || pinRows == null, onClear: () => tf.setSelected(null) };
    }
    if (city && selZip) return { title: selZip.zip ? `Zip ${selZip.zip}` : selZip.area, rows: all.filter((p) => (act ? p.keys.cityAct : p.keys.city) === selZip.key) };
    if (city && areaField) {
      const rows = all.filter((p) => (p.fieldReach[areaField.id] ?? Infinity) <= reach);
      return { title: areaField.title, within: ` within ${reach} ${U}`, rows, fieldId: areaField.id,
        distance: new Map(rows.flatMap((p) => (p.fieldMi?.[areaField.id] != null ? [[p.id, p.fieldMi[areaField.id]] as [number, number]] : []))),
        onClear: () => { setSelected(null); setHighlight(null); } };
    }
    if (city) return { title: city.name, rows: all.filter((p) => p.verdict === "in_market" && p.cityId === city.id && p.keys.city != null) };
    if (selNational) return { title: selNational.zip ? `Zip ${selNational.zip}` : selNational.area, rows: all.filter((p) => (act ? p.keys.natAct : p.keys.nat) === selNational.key) };
    return { title: "All cities", rows: all };
  })();
  /* Competitor venues in view: a city shows its own market (the capture's city label is the map's city
   * name), All cities shows every one. The checkbox names the markets that have any. */
  const compAll = comp?.venues ?? [];
  const compMarkets = [...new Set(compAll.map((v) => v.market))].sort();
  const compShown: CompetitorVenue[] = !showComp ? [] : city ? compAll.filter((v) => v.market === city.name) : compAll;
  // The venue being placed rides along as one more square — the only draggable one while placing.
  const compInView: CompetitorVenue[] = placing ? [...compShown, {
    id: placing.venueId, market: placing.market, name: placing.name, street: null, city: null, state: null, zip: null,
    lat: placing.lat, lng: placing.lng, confidence: null, updatedAt: null, updatedBy: null, sources: placing.sources,
    listings: [], spots: 0, lowCents: null, highCents: null, formats: [], partnerBrand: null,
  }] : compShown;
  const compOff = !showComp ? [] : (comp?.offMap ?? []).filter((o) => !city || o.market === city.name);
  const sharedInView: SharedVenue[] = !showComp ? [] : (comp?.shared ?? []).filter((x) => x.field && (!city || x.cityLabel === city.name));
  const selSharedV = selShared != null ? sharedInView.find((x) => x.supplyId === selShared) ?? null : null;
  const selCompV = selComp != null ? compShown.find((v) => v.id === selComp) ?? null : null;
  const startPlacing = (o: NonNullable<CompetitorPayload["offMap"]>[number]) => {
    // Its city's centre: the capture's city label is the map's city name.
    const c = data?.cities.find((x) => x.name === o.market);
    if (!c || o.venueId == null) return;
    setSelComp(null); setSelShared(null); setMoving(null); setCompMsg(null);
    setPlacing({ venueId: o.venueId, name: o.name, market: o.market, sources: o.sources as ("plei" | "goodrec")[],
      lat: c.lat, lng: c.lng, moved: false, street: o.street ?? null, city: o.city ?? null, state: o.state ?? null, zip: o.zip ?? null });
    setFocus({ lat: c.lat, lng: c.lng, zoom: 11, n: Date.now() });
    // On a phone the list sits below the map: bring the map (and the square to drag) into view.
    // After the placing card has rendered (it shifts the layout), and instant: a smooth scroll is cut short.
    setTimeout(() => document.querySelector('[data-testid="loc-map"]')?.scrollIntoView({ block: "center" }), 60);
  };
  const compTitle = !comp ? (compErr ? `Couldn't load competitors: ${compErr}` : "Loading competitors…")
    : !comp.ready ? "Competitor locations are not in the database yet (migration 0220)."
    : compMarkets.length === 0 ? "No competitor venues have a location yet."
    : `Competitors are mapped for ${compMarkets.join(" and ")} only: the cities with a Plei or GoodRec capture.`;
  const cityLabel = (id: number | null) => (id == null ? "—" : cityById.get(id)?.name ?? `City ${id}`);

  return (
    <div className="loc-card" data-testid="loc-map-tab">
      <style>{CSS}</style>
      <style>{MARKS_CSS}</style>
      <style>{COMP_CSS}</style>
      {tf.enabled && <style>{TEST_FIELDS_CSS}</style>}
      {error && <div className="loc-warn">Couldn&apos;t refresh the map: {error}. Showing the last data loaded.</div>}

      <div className="loc-filter" role="group" aria-label="Map city">
        <span className="loc-control-label">Cities</span>
        <button type="button" aria-pressed={!city} className={"loc-chip" + (!city ? " loc-chip-on" : "")} onClick={() => onCity(null)}>All cities</button>
        {pillCities.map((c) => (
          <button type="button" key={c.id} aria-pressed={city?.id === c.id} className={"loc-chip" + (city?.id === c.id ? " loc-chip-on" : "")}
            onClick={() => onCity(c.id)}>{c.name}</button>
        ))}
      </div>

      {!city && (
        <div className="lm-bar">
          <div className="lm-reach" role="group" aria-label="Players shown" style={{ marginLeft: 0 }}>
            <span className="loc-control-label">Show</span>
            <div className="lm-seg">
              {NAT_FILTERS.map((f) => (
                <button type="button" key={f.key} aria-pressed={natFilter === f.key} data-testid={`nat-${f.key}`}
                  className={"lm-seg-btn" + (natFilter === f.key ? " lm-seg-on" : "")} onClick={() => setNatFilter(f.key)}>{f.label}</button>
              ))}
            </div>
          </div>
          <label className="lm-check">
            <input type="checkbox" checked={showRadius} data-testid="show-radius" onChange={(e) => setShowRadius(e.target.checked)} />
            Show coverage radius
          </label>
        </div>
      )}

      {city && (
        <div className="lm-bar">
          <button type="button" className="loc-btn" data-testid="map-back" onClick={() => onCity(null)}>← All cities</button>
          <div className="lm-bar-title">{city.name}</div>
          <div className="lm-reach" role="group" aria-label="Field reach">
            <span className="loc-control-label">Reach</span>
            <div className="lm-seg">
              {REACHES.map((r) => (
                <button type="button" key={r} aria-pressed={reach === r} data-testid={`reach-${r}`}
                  className={"lm-seg-btn" + (reach === r ? " lm-seg-on" : "")} onClick={() => setReach(r)}>{r} {U}</button>
              ))}
            </div>
            <label className="lm-check">
              <input type="checkbox" checked={showReach} data-testid="show-reach" onChange={(e) => setShowReach(e.target.checked)} />
              Show field reach
            </label>
          </div>
        </div>
      )}

      <div className="lm-bar" data-testid="colour-bar">
        <div className="lm-reach" role="group" aria-label="Colour by" style={{ marginLeft: 0 }}>
          <span className="loc-control-label">Colour by</span>
          <div className="lm-seg">
            {(["coverage", "activity"] as const).map((k) => (
              <button type="button" key={k} aria-pressed={colourBy === k} data-testid={`colour-${k}`}
                className={"lm-seg-btn" + (colourBy === k ? " lm-seg-on" : "")} onClick={() => setColourBy(k)}>{k === "coverage" ? "Coverage" : "Activity"}</button>
            ))}
          </div>
        </div>
        {act && (
          <div className="lm-reach" role="group" aria-label="Activity" style={{ marginLeft: 0 }}>
            <span className="loc-control-label">Activity</span>
            <div className="lm-seg lm-seg-wrap">
              {(["all", ...ACTIVITIES] as const).map((k) => (
                <button type="button" key={k} aria-pressed={actFilter === k} data-testid={`act-${k}`}
                  className={"lm-seg-btn" + (actFilter === k ? " lm-seg-on" : "")} onClick={() => setActFilter(k)}>
                  {k !== "all" && <i className="lm-swatch" style={{ background: ACTIVITY_FILL[k] }} />}{k === "all" ? "All" : ACTIVITY_SHORT[k]}
                </button>
              ))}
            </div>
          </div>
        )}
        {/* No competitor layer on a scoped map: the capture is US-only and its route is Growth's. */}
        {competitors && (
          <label className={"lm-check lm-check-comp" + (!comp?.ready || compMarkets.length === 0 ? " lm-check-off" : "")} title={compTitle} data-testid="show-competitors-label">
            <input type="checkbox" checked={showComp} data-testid="show-competitors" disabled={!comp?.ready || compMarkets.length === 0}
              onChange={(e) => { setShowComp(e.target.checked); if (!e.target.checked) { setSelComp(null); setSelShared(null); setMoving(null); setPlacing(null); } }} />
            Show competitors
          </label>
        )}
      </div>

      <div className="lm-body">
        <div className="lm-left">
          <div className="lm-map" data-testid="loc-map">
            <LocationsLeaflet cities={data.cities} city={city} fields={fields} zips={zips} reach={reach} reachUnit={unit} home={home}
              selected={selected} highlightFieldId={highlight}
              onCity={(id) => onCity(id)} onSelect={(s) => { setSelected(s); setHighlight(null); setSelComp(null); setSelShared(null); setMoving(null); tf.setSelected(null); }}
              national={national} nationalAll={data.national} selectedNational={selNat}
              onSelectNational={(k) => { setSelNat(k); setSelComp(null); setSelShared(null); setMoving(null); }} focus={focus} natFilter={natFilter} showRadius={showRadius}
              colourBy={colourBy} playedClosed={playedClosed} playedFieldIds={playedFieldIds} showReach={showReach} onBounds={setBounds}
              competitors={compInView} selectedCompetitor={selComp} movableCompetitor={placing ? placing.venueId : moving}
              onSelectCompetitor={(id) => { setSelComp(id); setSelShared(null); setCompMsg(null); if (moving !== id) setMoving(null); }}
              shared={sharedInView} selectedShared={selShared}
              onSelectShared={(id) => { setSelShared(id); setSelComp(null); setMoving(null); setCompMsg(null); }}
              onMoveCompetitor={(id, lat, lng) => {
                if (placing && id === placing.venueId) { setPlacing({ ...placing, lat, lng, moved: true }); return; }
                void saveComp(id, { lat, lng }).then((ok) => { if (ok) setMoving(null); });
              }}
              testPins={tf.enabled ? tf.pins.filter((p) => !tf.hidden.has(p.key)) : []} selectedTestPin={tf.selected} onSelectTestPin={(k) => { tf.setSelected(k); setSelected(null); setHighlight(null); }}
              dropping={tf.enabled && tf.dropping}
              onDrop={(lat, lng) => { tf.addDraft(lat, lng, `Pin at ${lat.toFixed(4)}, ${lng.toFixed(4)}`, null); tf.setDropping(false); }} />
          </div>
          <div className="lm-legend" data-testid="map-legend">
            {act ? (
              <>
                {ACTIVITIES.map((a) => (
                  <span key={a} data-testid={`legend-${a}`}><Sample html={bubbleHtml(1, "in", false, { fill: ACTIVITY_FILL[a], ink: ACTIVITY_INK[a] })} />{ACTIVITY_LABEL[a]}</span>
                ))}
                <span><Sample html={bubbleHtml(1, "in", false, { fill: "#ffffff", ink: "#1d2b25" })} />Solid edge: {city ? `a field within ${reach} ${U}` : "inside a city's area"}</span>
                <span><Sample html={bubbleHtml(1, "gap", false, { fill: "#ffffff", ink: "#1d2b25" })} />Dashed edge: {city ? `no field within ${reach} ${U}` : "outside coverage"}</span>
              </>
            ) : (
              <>
                <span><Sample html={bubbleHtml(3, "in")} />Players. Number = players in that area{city ? `, with a field within ${reach} ${U}` : ""}</span>
                <span><Sample html={bubbleHtml(3, "gap")} />{city ? `No field within ${reach} ${U}` : "Outside coverage"}</span>
              </>
            )}
            {city ? (
              <>
                <span><Sample html={pinHtml(false)} scale={0.8} />Field</span>
                {(showReach || areaField) && <span><i className="lm-ring" />Field reach, {reach} {U}</span>}
              </>
            ) : (
              <>
                <span><Sample html={cityTagHtml("City", null, "top")} scale={0.85} />City</span>
                {showRadius && <span><i className="lm-ring lm-ring-line" />Coverage radius</span>}
              </>
            )}
            {tf.enabled && tf.pins.length > 0 && (
              <>
                <span data-testid="legend-test-field"><Sample html={testPinHtml()} scale={0.8} />Test field, not a real field</span>
                {city && <span><i className="lm-ring lm-ring-test" />Test field reach, {reach} {U}</span>}
              </>
            )}
            {showComp && (
              <span data-testid="legend-competitors" className="lm-legend-comp">
                <span><Sample html={compHtml(["plei"], 14)} scale={1} />{SOURCE_NAME.plei}</span>
                <span><Sample html={compHtml(["goodrec"], 14)} scale={1} />{SOURCE_NAME.goodrec}</span>
                <span><Sample html={compHtml(["plei", "goodrec"], 14)} scale={1} />Both</span>
                {compShown.some((v) => v.partnerBrand) && <span data-testid="legend-partner"><Sample html={compHtml(["plei"], 12, false, "x")} scale={0.9} />{[...new Set(compShown.map((v) => v.partnerBrand).filter(Boolean))].join(", ")}, a field partner of ours</span>}
                {sharedInView.length > 0 && <span data-testid="legend-shared"><Sample html={sharedHtml("plei", false, 14)} scale={1} />Shared: competitor also runs here</span>}
                <span className="lm-legend-sub">Competitor venue, sized by spots per week</span>
              </span>
            )}
            <span className="lm-legend-note" data-testid="map-hint">
              {city ? "Tap a bubble or a field to see its details." : "Tap a city to see its players and fields."}
              {" "}<button type="button" className="lm-how" aria-expanded={howOpen} onClick={() => setHowOpen((o) => !o)}>How this works</button>
            </span>
            {howOpen && (
              <div className="lm-how-body" data-testid="map-how">
                <p>Each green bubble on the national map is a city. The number inside is how many players have shared a location there.</p>
                <p>Orange bubbles are players outside every city&apos;s area. Bubbles that overlap are combined and split apart as you zoom in.</p>
                <p>In a city, each bubble is a zip code. Players without a zip are grouped by the square mile they are in.</p>
                <p>Bubbles are placed a little off each player&apos;s exact spot, within about half a mile, to protect their privacy.</p>
                <p>Distances are in a straight line, not driving distance.</p>
                <p>Each pin is a venue: MatchDay field records at the same place (Round Rock&apos;s three, for example) are one pin, grouped by the venue they are linked to on the Fields page. A venue shows if any of its fields has a match coming up or had one in the last {data.activeWindowDays} days.</p>
                <p>Activity colours each bubble by when its players last played a match: a paid or free booking, not cancelled, not a fake player. A checkout that never went through does not count. A bubble only ever holds players from one of the five groups.</p>
                <p>Selecting a bubble highlights it and lights up the fields its players have played at. A grey pin is a field that has closed.</p>
              </div>
            )}
          </div>
        </div>

        <div className={"lm-panel" + (panelOpen ? " lm-panel-open" : "")}>
          <button type="button" className="lm-panel-toggle" aria-expanded={panelOpen} data-testid="map-panel-toggle"
            onClick={() => setPanelOpen((o) => !o)}>{panelOpen ? "Hide details" : "Show details"}<span aria-hidden>{panelOpen ? "▴" : "▾"}</span></button>
          {/* NO TALLER THAN THE MAP (Ryan, 2026-10-29): this box fills the panel, which the map column sizes,
              and scrolls inside, so the players table always starts right under the map. */}
          <div className="lm-panel-scroll" data-testid="map-panel-scroll">
          {/* ONE COVERAGE BLOCK (2026-11-08, Figma "Locations — right panel cleanup"): now, and with the test
              fields when there are any. "Now" is the map's own coverage (the city's, or every city's summed);
              the gain is the test-field route's after − before, so "now" never moves while that loads. */}
          {(() => {
            const pool = city ? [city] : data.cities;
            const total = pool.reduce((s, c) => s + c.players, 0);
            const now = pool.reduce((s, c) => s + c.coverage[reach], 0);
            const tfHere = tf.enabled ? pinsInView(tf, city?.id ?? null) : [];
            const gain = tf.impact ? tf.impact.cities.filter((c) => !city || c.cityId === city.id).reduce((s, c) => s + (c.after[reach] - c.before[reach]), 0) : null;
            const withTf = tfHere.length > 0;
            const w = (n: number) => `${total > 0 ? Math.min(100, (n / total) * 100) : 0}%`;
            return (
              <div className="lm-cov" data-testid="map-coverage">
                <div className="lm-cov-label">Coverage at {reach} {U}</div>
                {total === 0 ? <div className="lm-empty">{NO_PLAYERS}</div> : (
                  <>
                    <div className="lm-cov-big">
                      <span className="lm-cov-now">{pct(now, total)}</span>
                      {withTf && <><span className="lm-cov-arrow" aria-hidden>→</span><span className="lm-cov-after" data-testid="cov-after">{gain == null ? "…" : pct(now + gain, total)}</span></>}
                    </div>
                    <div className="lm-cov-bar" aria-hidden>
                      {withTf && gain != null && <i className="lm-cov-bar-after" style={{ width: w(now + gain) }} />}
                      <i className="lm-cov-bar-now" style={{ width: w(now) }} />
                    </div>
                    <div className="lm-cov-line" data-testid="cov-line">
                      {int(now)} of {int(total)} players {withTf ? "now" : `have a field within ${reach} ${U}`}
                      {withTf && ` · ${gain == null ? "…" : `+${int(gain)}`} with ${tfHere.length} test ${tfHere.length === 1 ? "field" : "fields"}`}
                    </div>
                  </>
                )}
              </div>
            );
          })()}
          {/* The missing-field warning: every one on All cities, only the city's own inside a city. */}
          {(() => {
            const bad = city ? data.badFields.filter((f) => f.cityId === city.id) : data.badFields;
            if (bad.length === 0) return null;
            return (
              <div className="lm-warnrow" data-testid="map-missing-fields">
                {bad.length === 1
                  ? `1 field is missing from the map: ${bad[0].title}. Its location needs fixing in MatchDay.`
                  : `${bad.length} fields are missing from the map: ${bad.map((f) => f.title).join(", ")}. Their locations need fixing in MatchDay.`}
              </div>
            );
          })()}
          {selSharedV && <SharedVenueCard key={selSharedV.supplyId} x={selSharedV} onClose={() => setSelShared(null)} />}
          {selCompV && (
            <LocationsCompetitorCard key={selCompV.id} venue={selCompV} canEdit={comp?.canEdit === true} moving={moving === selCompV.id}
              msg={compMsg} onClose={() => { setSelComp(null); setMoving(null); setCompMsg(null); }}
              onMove={(on) => { setMoving(on ? selCompV.id : null); setCompMsg(null); }}
              onSave={(set) => saveComp(selCompV.id, set)} />
          )}
          {placing && (
            <PlaceVenueCard key={placing.venueId} p={placing} msg={compMsg}
              onCancel={() => { setPlacing(null); setCompMsg(null); }}
              onSave={async (set) => {
                const id = placing.venueId;
                const ok = await saveComp(id, { lat: placing.lat, lng: placing.lng, ...set });
                if (ok) { setPlacing(null); setSelComp(id); }
                return ok;
              }} />
          )}
          {showComp && compOff.length > 0 && (
            <div className="lm-pcard" data-testid="comp-offmap">
              <div className="lm-ptitle">Not on the map</div>
              <ul className="lm-off">
                {compOff.map((o) => (
                  <li key={`${o.market}|${o.name}|${o.sources.join("+")}`}>
                    <b>{o.name}</b> <span className="lm-off-src">{o.sources.map((x) => SOURCE_NAME[x as "plei" | "goodrec"] ?? x).join(" + ")}{city ? "" : `, ${o.market}`}</span>
                    <div className="lm-off-why">{o.reason}</div>
                    {comp?.canEdit && o.venueId != null && (
                      <button type="button" className="loc-btn lm-place" data-testid="comp-place" disabled={placing?.venueId === o.venueId}
                        onClick={() => startPlacing(o)}>{placing?.venueId === o.venueId ? "Placing…" : "Place on map"}</button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {selNational && !city && (
            <div className="lm-pcard lm-detail" data-testid="map-nat-detail">
              <div className="lm-ptitle-row">
                <div className="lm-ptitle">{selNational.zip ? `Zip ${selNational.zip}` : selNational.area}</div>
                <button type="button" className="loc-btn lm-clear" onClick={() => setSelNat(null)}>Clear</button>
              </div>
              {selNational.label && selNational.label !== selNational.area && <div className="lm-sub">{selNational.label}</div>}
              <div className="lm-sub">{int(selNational.players)} {selNational.players === 1 ? "player" : "players"}, {selNational.verdict === "in_market" ? "inside a city's area" : "outside coverage"}</div>
              <div className="lm-sub">Nearest city: {cityLabel(selNational.nearestCityId)}, {mi(selNational.nearestCityMi)} away</div>
              {selNational.bucket && <div className="lm-sub">{ACTIVITY_LABEL[selNational.bucket]}</div>}
              {selNational.fromZip > 0 && <div className="lm-sub lm-fromzip" data-testid="bubble-from-zip">{selNational.fromZip === selNational.players ? "Located from zip" : `${selNational.fromZip} located from zip`}: MatchDay sent no coordinates, so this is the zip&apos;s Census centre.</div>}
              <LocationsWherePlay plays={selNational.plays} fieldById={playFieldById} outsideView={(f) => outsideView(f)} unit={unit} />
            </div>
          )}
          {city && (selField || selZip) && (
            <div className="lm-pcard lm-detail" data-testid="map-detail">
              <div className="lm-ptitle-row">
                <div className="lm-ptitle">{selField ? selField.title : selZip!.zip ? `Zip ${selZip!.zip}` : selZip!.area}</div>
                <button type="button" className="loc-btn lm-clear" onClick={() => setSelected(null)}>Clear</button>
              </div>
              {selField ? (
                <>
                <div className="lm-sub">{city.players === 0 ? NO_PLAYERS : `${int(selField.reach[reach])} ${selField.reach[reach] === 1 ? "player" : "players"} within ${reach} ${U}`}</div>
                {selField.venueId != null ? (
                  <>
                    <div className="lw-title lm-within-title">MatchDay fields here</div>
                    <ul className="lm-near" data-testid="venue-fields">
                      {selField.fields.map((m) => <li key={m.id}><span>{m.title}</span><span>field {m.id}</span></li>)}
                    </ul>
                  </>
                ) : (
                  <div className="lm-unmapped" data-testid="field-unmapped">
                    <b>Unmapped.</b> MatchDay field {selField.fields[0]?.id} is not linked to a venue, so it shows on its own. Link it on the <a href="/admin/fields">Fields page</a>.
                  </div>
                )}
                </>
              ) : (
                <>
                  <div className="lm-sub">{int(selZip!.players)} {selZip!.players === 1 ? "player" : "players"}{selZip!.bucket ? `, ${ACTIVITY_LABEL[selZip!.bucket].toLowerCase()}` : ""}</div>
                  {selZip!.fromZip > 0 && <div className="lm-sub lm-fromzip" data-testid="bubble-from-zip">{selZip!.fromZip === selZip!.players ? "Located from zip" : `${selZip!.fromZip} located from zip`}: MatchDay sent no coordinates, so this is the zip&apos;s Census centre.</div>}
                  <LocationsWherePlay plays={selZip!.plays} fieldById={playFieldById} outsideView={(f) => outsideView(f)} unit={unit} />
                  <div className="lw-title lm-within-title">Fields within {reach} {UL}</div>
                  {/* The fields within the current reach of THIS bubble. minReach is the server's
                      exact-distance answer. */}
                  {(() => {
                    const inRing = selZip!.nearby.filter((n) => n.minReach <= reach);
                    return inRing.length === 0 ? (
                      <div className="lm-sub" data-testid="detail-no-field">No field within {reach} {UL}.</div>
                    ) : (
                      <ul className="lm-near" data-testid="detail-fields">
                        {inRing.map((n) => (
                          <li key={n.fieldId}><span>{fieldById.get(n.fieldId)?.title ?? `Field ${n.fieldId}`}</span><span>{mi(n.mi)}</span></li>
                        ))}
                      </ul>
                    );
                  })()}
                </>
              )}
            </div>
          )}

          {/* TABS (2026-11-08): one list at a time. Test fields only where test fields exist (Growth's US map). */}
          <div className="lm-ptabs-wrap">
            <div className="lm-ptabs" role="tablist" aria-label="Panel lists">
              {([...(tf.enabled ? [["test", "Test fields"]] : []), ["fields", "Fields"], ["gaps", "Gaps"]] as [PanelTab, string][]).map(([k, label]) => (
                <button type="button" key={k} role="tab" aria-selected={ptabShown === k} data-testid={`ptab-${k}`}
                  className={"lm-ptab" + (ptabShown === k ? " lm-ptab-on" : "")} onClick={() => setPtab(k)}>{label}</button>
              ))}
            </div>
          </div>

          {ptabShown === "test" && tf.enabled && (
            <LocationsTestFields tf={tf} city={city} reach={reach} onReach={setReach} cityName={cityLabel}
              onFocus={(lat, lng) => setFocus({ lat, lng, zoom: 11, n: Date.now() })} />
          )}

          {ptabShown === "fields" && (city ? (
            <div className="lm-rows" data-testid="map-fields">
              {fieldsSorted.length === 0 ? <div className="lm-rfoot">No active fields here.</div> : (
                (showAllFields ? fieldsSorted : fieldsSorted.slice(0, TOP_N)).map((f) => (
                  <button type="button" key={f.id} className={"lm-r" + (highlight === f.id ? " lm-r-on" : "")}
                    onClick={() => setHighlight(highlight === f.id ? null : f.id)}>
                    <span className="lm-r-name">{f.title}{f.fields.length > 1 && ` · ${f.fields.length} fields`}{f.venueId == null && <span className="lm-unmapped-tag" title="Not linked to a venue: fix it on the Fields page">Unmapped</span>}</span>
                    <span className="lm-r-n">{int(f.reach[reach])}</span>
                  </button>
                ))
              )}
              {fieldsSorted.length > TOP_N && <div className="lm-rmore"><ShowMore total={fieldsSorted.length} open={showAllFields} onToggle={() => setShowAllFields((o) => !o)} testId="map-fields-more" /></div>}
              <div className="lm-rfoot">Players within {reach} {U} · straight-line distance</div>
            </div>
          ) : (
            <div className="lm-rows" data-testid="map-city-list">
              {data.cities.filter((c) => c.hasFields).map((c) => (
                <button type="button" key={c.id} className="lm-r" onClick={() => onCity(c.id)}>
                  <span className="lm-r-col">
                    <span className="lm-r-name">{c.name}</span>
                    <span className="lm-r-sub">{int(c.fields)} {c.fields === 1 ? "field" : "fields"} · {c.players ? pct(c.coverage[reach], c.players) : "—"} within {reach} {U} of a field</span>
                  </span>
                  <span className="lm-r-n">{int(c.players)}</span>
                </button>
              ))}
              {noFieldCities.length > 0 && <div className="lm-rfoot" data-testid="map-no-fields">No fields yet: {noFieldCities.map((c) => c.name).join(", ")}.</div>}
              <div className="lm-rfoot">Players in each city · straight-line distance</div>
            </div>
          ))}

          {ptabShown === "gaps" && (city ? (
            <div className="lm-rows" data-testid="map-gaps">
              {city.players === 0 ? <div className="lm-rfoot">{NO_PLAYERS}</div>
                : gaps.length === 0 ? <div className="lm-rfoot">Every area here has a field within {reach} {U}.</div>
                : gaps.map((z) => (
                  <button type="button" key={z.key} className={"lm-r" + (selZip?.key === z.key ? " lm-r-on" : "")}
                    onClick={() => { setSelected({ kind: "zip", key: z.key }); setHighlight(null); }}>
                    <span className="lm-r-col">
                      <span className="lm-r-name">{z.area}</span>
                      <span className="lm-r-sub">{z.nearestFieldMi == null ? "No active field"
                        : `${mi(z.nearestFieldMi)} to ${z.nearestFieldId != null ? fieldById.get(z.nearestFieldId)?.title ?? `Field ${z.nearestFieldId}` : "the nearest field"}`}</span>
                    </span>
                    <span className="lm-r-n">{int(z.players)}</span>
                  </button>
                ))}
              {city.unplaced > 0 && <div className="lm-rfoot">{int(city.unplaced)} more {city.unplaced === 1 ? "player has" : "players have"} no location we can map.</div>}
            </div>
          ) : (
            <div className="lm-rows" data-testid="map-outside">
              {data.outside.length === 0 ? <div className="lm-rfoot" data-testid="map-outside-empty">No players outside coverage yet</div>
                : outsideShown.map((o) => (
                  <button type="button" key={`${o.place}|${o.zipKeys[0]}`} className={"lm-r" + (selNational && o.zipKeys.includes(selNational.key) ? " lm-r-on" : "")}
                    onClick={() => {
                      if (natFilter === "in_market") setNatFilter("all");
                      setFocus({ lat: o.lat, lng: o.lng, zoom: 10, n: Date.now() });
                      setSelNat(o.zipKeys[0] ?? null);
                    }}>
                    <span className="lm-r-col">
                      <span className="lm-r-name">{o.place}</span>
                      <span className="lm-r-sub">Nearest city: {cityLabel(o.nearestCityId)}, {mi(o.nearestCityMi)}</span>
                    </span>
                    <span className="lm-r-n">{int(o.players)}</span>
                  </button>
                ))}
              {outsideSorted.length > TOP_N && <div className="lm-rmore"><ShowMore total={outsideSorted.length} open={showAllOutside} onToggle={() => setShowAllOutside((o) => !o)} testId="map-outside-more" /></div>}
              <div className="lm-rfoot">Players outside every city&apos;s area</div>
            </div>
          ))}
          </div>
        </div>
      </div>

      {isAdmin && <LocationsPlayersPanel title={area.title} within={area.within} rows={area.rows} loading={(people == null || area.waiting === true) && !peopleErr} error={peopleErr}
        onClear={area.onClear} distance={area.distance} newCover={area.newCover} fieldId={area.fieldId} />}
    </div>
  );
}

const CSS = `
.lm-bar{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:12px 20px;border-bottom:1px solid var(--line)}
.lm-bar-title{font-size:15px;font-weight:900;color:var(--forest)}
.lm-reach{display:flex;align-items:center;gap:8px;margin-left:auto}
.lm-seg{display:inline-flex;background:var(--slot);border:1px solid var(--line);border-radius:10px;padding:3px}
.lm-seg-btn{border:0;background:transparent;font:inherit;font-size:11.5px;font-weight:800;color:var(--muted);padding:6px 12px;border-radius:8px;cursor:pointer}
.lm-seg-on{background:#fff;color:var(--forest);box-shadow:0 1px 3px rgba(0,43,34,.13)}
.lm-body{display:grid;grid-template-columns:minmax(0,1fr) 340px;gap:0}
.lm-left{min-width:0;border-right:1px solid var(--line)}
.lm-map{height:560px;position:relative;z-index:0}
.lm-map-loading{display:flex;align-items:center;justify-content:center;color:var(--muted);font-size:13px;background:var(--slot)}
.loc-leaflet{height:100%;width:100%}
.lm-legend{display:flex;flex-wrap:wrap;gap:8px 16px;align-items:center;padding:10px 16px;font-size:12px;color:var(--ink);border-top:1px solid var(--line);background:#FAFCFA}
.lm-legend-note{color:var(--muted);flex-basis:100%}
.lm-how{border:0;background:none;padding:0;font:inherit;color:var(--forest);font-weight:700;text-decoration:underline;cursor:pointer}
.lm-how-body{flex-basis:100%;font-size:12px;color:var(--ink);line-height:1.45}
.lm-how-body p{margin:0 0 4px}
.lm-check{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:700;color:var(--forest);cursor:pointer}
.lm-check input{accent-color:#046B45;width:15px;height:15px;margin:0}
.lm-nfields{color:var(--muted);font-size:11.5px}
.lm-unmapped{margin-top:8px;font-size:12px;color:#8A5300;background:#FFF6E5;border:1px solid #F2D9A6;border-radius:8px;padding:6px 8px}
.lm-unmapped a{color:#8A5300;font-weight:800}
.lm-unmapped-tag{display:inline-block;margin-left:6px;font-size:10px;font-weight:800;color:#8A5300;background:#FFF3C4;border-radius:4px;padding:0 5px}
.lm-fromzip{color:#6a4d00;background:#FFF8E3;border:1px solid #F0E3BC;border-radius:8px;padding:5px 8px}
.lm-check-off{color:var(--muted);cursor:not-allowed}
.lm-legend-comp{display:inline-flex;flex-wrap:wrap;gap:6px 14px;align-items:center}
.lm-legend-comp > span{display:inline-flex;align-items:center;gap:5px}
.lm-legend-sub{color:var(--muted)}
.lm-off{list-style:none;margin:0;padding:0;font-size:12px}
.lm-off li{padding:5px 0;border-bottom:1px solid #EEF2EC}
.lm-off li:last-child{border-bottom:0}
.lm-off-src{color:var(--muted)}
.lm-place{margin-top:5px;padding:4px 10px;font-size:11px}
.lm-off-why{color:var(--muted);font-size:11.5px;margin-top:2px}
.lm-ring-line{background:transparent}
.lm-ring.lm-ring-test{border:1.5px dashed #6b3fd4;background:rgba(107,63,212,.06)}
.lm-seg-wrap{flex-wrap:wrap}
.lm-swatch{display:inline-block;width:10px;height:10px;border-radius:50%;border:1px solid #1d2b25;margin-right:5px;vertical-align:-1px}
.lm-within-title{font-size:10px;font-weight:900;letter-spacing:.7px;text-transform:uppercase;color:var(--muted);margin:12px 0 0}
.lm-warnrow{padding:10px 16px;font-size:12px;color:#8A5300;background:#FFF6E5;border-bottom:1px solid #F2D9A6}
/* Legend samples are the real marks, shrunk in place. */
.lm-sample{display:inline-flex;align-items:center;justify-content:center;vertical-align:middle;margin-right:2px;transform-origin:center;font-style:normal}
.lm-sample .loc-ct{position:static;transform:none}
.lm-sample .loc-ct::after{display:none}
.lm-near{list-style:none;margin:6px 0 0;padding:0;font-size:12.5px}
.lm-near li{display:flex;justify-content:space-between;gap:10px;padding:3px 0;border-bottom:1px solid #EEF2EC}
.lm-near li span:last-child{color:var(--muted);white-space:nowrap}
.lm-dot{display:inline-block;width:12px;height:12px;border-radius:50%;border:2px solid;margin-right:6px;vertical-align:-2px}
.lm-dot-gap{border-style:dashed}
.lm-pin{display:inline-block;width:10px;height:10px;border-radius:50% 50% 50% 0;transform:rotate(-45deg);background:#003326;margin-right:7px;vertical-align:-1px}
.lm-ring{display:inline-block;width:14px;height:14px;border-radius:50%;border:1.5px solid rgba(0,51,38,.55);background:rgba(0,51,38,.06);margin-right:6px;vertical-align:-3px}
.lm-cov{padding:18px 18px 16px;display:flex;flex-direction:column;gap:10px}
.lm-cov-label{font-size:11px;font-weight:600;letter-spacing:.66px;text-transform:uppercase;color:#6b807a}
.lm-cov-big{display:flex;align-items:baseline;gap:10px;font-variant-numeric:tabular-nums;line-height:1}
.lm-cov-now{font-size:34px;font-weight:800;color:var(--forest);letter-spacing:-.5px}
.lm-cov-arrow{font-size:18px;font-weight:700;color:#9aaba5}
.lm-cov-after{font-size:34px;font-weight:800;color:#7b4fd6;letter-spacing:-.5px}
.lm-cov-bar{position:relative;height:8px;border-radius:4px;background:#e3e9e6;overflow:hidden}
.lm-cov-bar i{position:absolute;left:0;top:0;height:8px;border-radius:4px}
.lm-cov-bar-after{background:rgba(123,79,214,.35)}
.lm-cov-bar-now{background:#138a55}
.lm-cov-line{font-size:12px;color:#6b807a;font-variant-numeric:tabular-nums}
.lm-ptabs-wrap{padding:0 14px 12px}
.lm-ptabs{display:flex;gap:2px;padding:3px;border-radius:10px;background:#f6f8f7}
.lm-ptab{flex:1;border:0;background:transparent;border-radius:8px;padding:6px 12px;font:inherit;font-size:12px;font-weight:600;color:#6b807a;cursor:pointer}
.lm-ptab-on{background:#fff;color:var(--forest);box-shadow:0 1px 2px rgba(0,0,0,.08)}
.lm-rows{display:flex;flex-direction:column}
.lm-r{display:flex;align-items:center;gap:10px;width:100%;border:0;border-top:1px solid var(--line);background:#fff;padding:11px 14px 11px 18px;font:inherit;text-align:left;cursor:pointer;color:var(--forest)}
.lm-r:hover{background:#f6f8f7}
.lm-r:focus-visible{outline:2px solid #2CDB87;outline-offset:-2px}
.lm-r-on,.lm-r-on:hover{background:#E3F7EC}
.lm-r-col{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.lm-r-name{flex:1;min-width:0;font-size:13px;font-weight:500}
.lm-r-col .lm-r-name{flex:none}
.lm-r-sub{font-size:11px;color:#6b807a}
.lm-r-n{font-size:13px;font-weight:700;font-variant-numeric:tabular-nums}
.lm-rmore{border-top:1px solid var(--line);padding:0 18px 8px}
.lm-rfoot{border-top:1px solid var(--line);padding:10px 18px 12px;font-size:11px;color:#9aaba5}
.lm-panel{position:relative;min-width:0}
.lm-panel-scroll{position:absolute;inset:0;overflow-y:auto;display:flex;flex-direction:column;gap:0}
.lm-panel-toggle{display:none}
.lm-pcard{padding:14px 16px;border-bottom:1px solid var(--line)}
.lm-pcard:last-child{border-bottom:0}
.lm-ptitle{font-size:10px;font-weight:900;letter-spacing:.7px;text-transform:uppercase;color:var(--muted);margin-bottom:8px}
.lm-ptitle-row{display:flex;justify-content:space-between;align-items:center;gap:8px}
.lm-ptitle-row .lm-ptitle{text-transform:none;letter-spacing:0;font-size:13px;color:var(--forest);margin:0}
.lm-clear{padding:4px 10px;font-size:11px}
.lm-detail{background:#F6FBF8}
.lm-big{font-size:28px;font-weight:900;color:var(--forest);letter-spacing:-.5px;font-variant-numeric:tabular-nums}
.lm-sub{font-size:12.5px;color:var(--ink);margin-top:4px}
.lm-empty{font-size:12.5px;color:var(--muted)}
.lm-more{display:inline-block;margin-top:8px;padding:0;background:none;border:0;font:inherit;font-size:12.5px;font-weight:700;color:var(--forest);text-decoration:underline;cursor:pointer}
.lm-note{font-size:11.5px;color:var(--muted);margin-top:8px}
.lm-list{width:100%;border-collapse:collapse;font-size:12.5px}
.lm-list th{text-align:left;font-size:9.5px;font-weight:900;letter-spacing:.6px;text-transform:uppercase;color:var(--muted);padding:6px 6px;border-bottom:1px solid var(--line)}
.lm-list td{padding:7px 6px;border-bottom:1px solid #EEF2EC}
.lm-row{cursor:pointer}
.lm-row:hover td{background:var(--slot)}
.lm-row:focus-visible{outline:2px solid #2CDB87;outline-offset:-2px}
.lm-row-on td{background:#E3F7EC}

@media (max-width:900px){
  .lm-body{grid-template-columns:1fr}
  .lm-left{border-right:0;border-bottom:1px solid var(--line)}
  .lm-map{height:420px}
  .lm-reach{margin-left:0}
  .lm-panel-toggle{display:flex;justify-content:space-between;align-items:center;width:100%;padding:12px 16px;border:0;border-bottom:1px solid var(--line);background:#FAFCFA;font:inherit;font-size:12.5px;font-weight:800;color:var(--forest);cursor:pointer}
  .lm-panel-scroll{position:static;display:none;max-height:420px}
  .lm-panel-open .lm-panel-scroll{display:flex}
}
`;
