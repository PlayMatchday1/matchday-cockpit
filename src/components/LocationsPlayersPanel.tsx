"use client";

// PLAYERS — under the Locations map, ADMIN ONLY (the route refuses anyone else, and the map does not
// render this for them). Follows the map's selection: nothing selected = the city (or all cities), a
// bubble = its players, a field = the players within the current reach of it. The map works out WHICH
// players; this filters, lists and exports them.

import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { downloadCsv } from "@/components/growth/format";
import { idList, klaviyoRows, playsHere, type AreaPlayer } from "@/lib/areaPlayers";
import { copyText } from "@/lib/copyText";
import { ACTIVITIES, ACTIVITY_FILL, ACTIVITY_SHORT, type Activity } from "@/lib/wherePlayed";

// A match day is its LOCAL calendar day, formatted at UTC noon so no time zone can move it.
const fmtDay = (ymd: string | null) => (ymd ? new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" }).format(new Date(`${ymd}T12:00:00Z`)) : "—");
const players = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "player" : "players"}`;
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "area";

export default function LocationsPlayersPanel({ title, within, rows, loading, error, onClear, distance, newCover, fieldId }: {
  /** The area's name: "Zip 78738", "PARMER Stadium", "Richardson test", "Austin", "All cities". */
  title: string;
  /** After the count, for a field or test pin: " within 10 mi". */
  within?: string;
  /** Everyone in the area, before this panel's own filters. */
  rows: AreaPlayer[];
  loading: boolean;
  error: string | null;
  /** A field or test pin is selected: Clear goes back to the whole city. */
  onClear?: () => void;
  /** Miles to the selected field or test pin, per player id: a Distance column, nearest first. */
  distance?: ReadonlyMap<number, number>;
  /** TEST PIN ONLY: the players it would newly cover, behind the "No field nearby today" toggle. */
  newCover?: ReadonlySet<number>;
  /** A REAL FIELD is selected (its map id, so every MatchDay field id at the venue): the Played here
   *  filter, Matches here and Last here. Never set for a test pin, a bubble or the city view. */
  fieldId?: number;
}) {
  const [act, setAct] = useState<Activity | "all">("all");
  const [member, setMember] = useState<"all" | "yes" | "no">("all");
  const [onlyNew, setOnlyNew] = useState(false);
  const newOn = onlyNew && newCover != null;
  const [played, setPlayed] = useState<"all" | "yes" | "no">("all");
  const here = fieldId != null;
  const playedOn = here && played !== "all";
  const newCount = useMemo(() => (newCover ? rows.filter((r) => newCover.has(r.id)).length : 0), [rows, newCover]);
  // Each Played here option counts the rows the OTHER filters leave, so its number is what clicking it shows.
  const otherFiltered = useMemo(() => rows
    .filter((r) => (act === "all" || r.activity === act) && (member === "all" || r.member === (member === "yes")) && (!newOn || newCover!.has(r.id))),
  [rows, act, member, newOn, newCover]);
  const playedCount = useMemo(() => {
    if (!here) return { all: 0, yes: 0, no: 0 };
    const yes = otherFiltered.filter((r) => playsHere(r, fieldId).matches > 0).length;
    return { all: otherFiltered.length, yes, no: otherFiltered.length - yes };
  }, [otherFiltered, here, fieldId]);
  const shown = useMemo(() => otherFiltered
    .filter((r) => !playedOn || (playsHere(r, fieldId!).matches > 0) === (played === "yes"))
    .sort((a, b) => (distance ? (distance.get(a.id) ?? Infinity) - (distance.get(b.id) ?? Infinity) : 0)
      || (b.lastPlayed ?? "").localeCompare(a.lastPlayed ?? "") || b.matches - a.matches
      || `${a.lastName ?? ""} ${a.firstName ?? ""}`.localeCompare(`${b.lastName ?? ""} ${b.firstName ?? ""}`)), [otherFiltered, playedOn, played, fieldId, distance]);
  const filtered = act !== "all" || member !== "all" || newOn || playedOn;

  /* COPY IDS (2026-11-02) — every row in `shown`, i.e. after the map's selection and every filter
   * here, not just what is scrolled into view. A flash says what happened; a failed copy says so. */
  const [flash, setFlash] = useState<{ text: string; ok: boolean } | null>(null);
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const show = (text: string, ok: boolean, id: number | null = null) => {
    if (timer.current) clearTimeout(timer.current);
    setFlash({ text, ok }); setCopiedId(ok ? id : null);
    timer.current = setTimeout(() => { setFlash(null); setCopiedId(null); }, 2500);
  };
  const copyAll = async () => {
    const n = new Set(shown.map((r) => r.id)).size;
    const ok = await copyText(idList(shown));
    show(ok ? `Copied ${n.toLocaleString("en-US")} ${n === 1 ? "ID" : "IDs"}`
      : "Couldn't copy: clipboard unavailable", ok);
  };
  const copyOne = async (id: number) => {
    const ok = await copyText(String(id));
    show(ok ? `Copied ID ${id}` : "Couldn't copy: clipboard unavailable", ok, id);
  };

  return (
    <div className="loc-card lp" data-testid="area-players">
      <style>{CSS}</style>
      {/* With a field or pin selected there is one more filter: the menus drop their captions to stay on one line. */}
      <div className={"lp-head" + (onClear ? " lp-head-sel" : "")}>
        <div className="lp-title">Players</div>
        <div className="lp-area" data-testid="area-players-title">
          <b title={title}>{title}</b> {loading ? "loading…" : `${filtered ? `${shown.length.toLocaleString("en-US")} of ` : ""}${players(rows.length)}${within ?? ""}`}
          {onClear && <button type="button" className="loc-btn lp-clear" data-testid="area-players-clear" onClick={onClear}>Clear</button>}
        </div>
        <div className="lp-filters">
          <Pick label="Last played" value={act} onPick={setAct} testId="ap-act"
            options={(["all", ...ACTIVITIES] as const).map((k) => [k, k === "all" ? "Any time" : ACTIVITY_SHORT[k]] as const)} />
          <Pick label="Membership" value={member} onPick={setMember} testId="ap-mem" options={[["all", "Everyone"], ["yes", "Members"], ["no", "Not members"]]} />
          {here && <Pick label="Here" value={played} onPick={setPlayed} testId="ap-here"
            options={([["all", "Anyone"], ["yes", "Played here"], ["no", "Never played here"]] as const).map(([k, l]) => [k, `${l} (${playedCount[k].toLocaleString("en-US")})`] as const)} />}
          {newCover && (
            <button type="button" aria-pressed={newOn} data-testid="ap-new-only" className={"loc-btn lp-btn" + (newOn ? " lp-btn-on" : "")}
              onClick={() => setOnlyNew(!onlyNew)}>No field nearby today ({newCount.toLocaleString("en-US")})</button>
          )}
        </div>
        <div className="lp-actions">
          {flash && <span className={"lp-flash" + (flash.ok ? "" : " lp-flash-bad")} role="status" data-testid="area-players-copied">{flash.text}</span>}
          <button type="button" className="loc-btn lp-btn" data-testid="area-players-copy-ids" disabled={loading || shown.length === 0}
            title={shown.length === 0 ? "No players to copy" : `Every player ID in the table (${shown.length.toLocaleString("en-US")}), comma-separated, for the Offers page's Specific players box`}
            onClick={copyAll}>Copy IDs</button>
          <button type="button" className="loc-btn lp-btn" data-testid="area-players-export" disabled={loading || shown.length === 0}
            title={shown.length === 0 ? "No players to export" : `${players(shown.length)}. CSV for a Klaviyo list import: id (MatchDay player ID), first_name, last_name, email, phone_number (E.164), zip, city, state, last_played, activity_bucket, matches_played (all fields), favourite_field, member${here ? ", matches_here, last_here (this field)" : ""}`}
            onClick={() => downloadCsv(`players-${slug(title)}-${new Date().toISOString().slice(0, 10)}.csv`, klaviyoRows(shown, fieldId))}>Export for Klaviyo</button>
        </div>
      </div>

      {error ? (
        <div className="lp-empty">Couldn&apos;t load players: {error}</div>
      ) : loading ? (
        <div className="lp-empty">Loading players…</div>
      ) : shown.length === 0 ? (
        <div className="lp-empty" data-testid="area-players-none">{rows.length === 0 ? "No players with a location here." : "No players match these filters."}</div>
      ) : (
        <div className="lp-scroll">
          <table className="lp-table" data-testid="area-players-table">
            <thead>
              <tr>
                <th>ID</th><th>Name</th>{distance && <th className="loc-num">Distance</th>}<th>Email</th><th>Phone</th><th>Area</th><th>Zip</th><th>City</th>
                <th>Last played</th>{here && <th>Last here</th>}<th>Activity</th>
                <th className="loc-num" title={here ? `Matches at ${title}. The CSV also has every match, as matches_played.` : undefined}>{here ? "Matches here" : "Matches"}</th>
                <th>Favourite field</th><th>Member</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => { const h = here ? playsHere(r, fieldId) : null; return (
                <tr key={r.id} data-testid="area-player-row">
                  <td><button type="button" className={"lp-id" + (copiedId === r.id ? " lp-id-on" : "")} data-testid="area-player-id"
                    title={`Copy player ID ${r.id}`} onClick={() => copyOne(r.id)}>{r.id}</button></td>
                  <td className="lp-name">{[r.firstName, r.lastName].filter(Boolean).join(" ") || "—"}</td>
                  {distance && <td className="loc-num">{distance.has(r.id) ? `${distance.get(r.id)!.toFixed(1)} mi` : ""}</td>}
                  <td>{r.email ?? "—"}</td>
                  <td className="lp-nowrap">{r.phoneE164 ?? r.phone ?? "—"}</td>
                  <td>{r.area || "—"}{r.fromZip && <span className="lp-fromzip" title="MatchDay sent no coordinates; placed at the zip's Census centre">located from zip</span>}</td>
                  <td>{r.zip ?? "—"}</td>
                  <td>{r.city ? `${r.city}${r.state ? `, ${r.state}` : ""}` : "—"}</td>
                  <td className="lp-nowrap">{fmtDay(r.lastPlayed)}</td>
                  {h && <td className="lp-nowrap" data-testid="area-player-last-here">{h.last ? fmtDay(h.last) : "Never"}</td>}
                  <td className="lp-nowrap"><i className="lm-swatch" style={{ background: ACTIVITY_FILL[r.activity] }} />{ACTIVITY_SHORT[r.activity]}</td>
                  <td className="loc-num" data-testid="area-player-matches">{h ? h.matches : r.matches}</td>
                  <td>{r.favouriteField ?? "—"}</td>
                  <td>{r.member ? "Member" : "—"}</td>
                </tr>
              ); })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** One filter as a labelled menu, so the whole header stays on one line. */
function Pick<K extends string>({ label, value, options, onPick, testId }: { label: string; value: K; options: readonly (readonly [K, string])[]; onPick: (k: K) => void; testId: string }) {
  return (
    <label className={"lp-pick" + (value !== "all" ? " lp-pick-on" : "")}>
      <span>{label}</span>
      <select value={value} aria-label={label} title={label} data-testid={testId} onChange={(e) => onPick(e.target.value as K)}>
        {options.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
      </select>
      <ChevronDown size={13} strokeWidth={2.2} aria-hidden />
    </label>
  );
}

const CSS = `
.lp-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 14px;border-bottom:1px solid var(--line)}
.lp-title{font-size:14px;font-weight:900;color:var(--forest)}
.lp-area{display:flex;align-items:center;gap:6px;white-space:nowrap;font-size:12.5px;color:var(--muted);font-variant-numeric:tabular-nums}
.lp-area b{color:var(--forest);max-width:230px;overflow:hidden;text-overflow:ellipsis}
.lp-filters{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-left:auto}
.lp-pick{position:relative;display:inline-flex;align-items:center;height:32px;border:1px solid var(--line);border-radius:9px;background:#fff;font-size:12px;color:var(--muted);padding-left:10px}
.lp-pick select{appearance:none;-webkit-appearance:none;height:100%;max-width:190px;field-sizing:content;border:0;background:none;font:inherit;font-weight:700;color:var(--forest);padding:0 26px 0 6px;cursor:pointer;text-overflow:ellipsis}
.lp-head-sel .lp-pick > span{display:none}
.lp-pick:focus-within{outline:2px solid #2CDB87;outline-offset:1px}
.lp-pick select:focus{outline:0}
.lp-pick svg{position:absolute;right:8px;color:var(--muted);pointer-events:none}
.lp-pick-on{border-color:var(--forest);background:#E3F7EC}
.lp-btn{height:32px;padding:0 12px;border-radius:9px;white-space:nowrap}
.lp-btn-on{border-color:var(--forest);background:#E3F7EC}
.lp-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.lp-flash{font-size:12px;font-weight:800;color:#1f7a4a}
.lp-flash-bad{color:#b4412b}
.lp-id{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;color:var(--muted);background:none;border:0;padding:0;cursor:pointer}
.lp-id:hover{color:var(--forest);text-decoration:underline}
.lp-id-on{color:#1f7a4a;font-weight:800}
.lp-empty{font-size:12.5px;color:var(--muted);padding:16px 14px}
.lp-scroll{overflow-x:auto;max-height:460px;overflow-y:auto}
.lp-table{width:100%;border-collapse:collapse;font-size:12.5px}
.lp-table th{position:sticky;top:0;background:#FAFCFA;text-align:left;font-size:9.5px;font-weight:900;letter-spacing:.6px;text-transform:uppercase;color:var(--muted);padding:7px 14px;border-bottom:1px solid var(--line);white-space:nowrap}
/* ONE LINE PER ROW (2026-10-27): "Dallas / Fort Worth, TX" wrapped to four lines; the table scrolls sideways instead. */
.lp-table td{padding:7px 14px;border-bottom:1px solid #EEF2EC;vertical-align:top;white-space:nowrap}
.lp-clear{margin-left:4px;padding:2px 10px;font-size:12px;vertical-align:1px}
.lp-name{font-weight:700;color:var(--forest);white-space:nowrap}
.lp-nowrap{white-space:nowrap}
.lp-fromzip{display:inline-block;margin-left:6px;padding:0 6px;border-radius:99px;font-size:10.5px;font-weight:800;color:#6a4d00;background:#FFF4D6;border:1px solid #EBD9A0;white-space:nowrap}
@media (max-width:900px){.lp-filters{margin-left:0}}
`;
