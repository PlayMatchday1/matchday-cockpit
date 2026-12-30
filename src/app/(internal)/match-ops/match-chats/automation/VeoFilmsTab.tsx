"use client";

// The Veo films tab (Figma frame "Automated posts › Veo films"): the cameras, and the last films with
// what the camera said and where each went. Reviewing films stays on the Veo page; "Open Veo" and
// "Pick match" both go there.
//
// NOT IN THE FIGMA FRAME, AND WHY IT IS HERE: "Match by Title / Camera". Camera matching needs its own
// switch so that title posting keeps running until Ryan turns camera matching on; the tab's Auto-post
// switch is the master for all Veo posting and could not carry both meanings.

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import type { CameraView, VeoAutomationPayload } from "@/lib/veoAutomation";
import type { TabSwitch } from "./AutomationClient";
import { api, bodyRow, Card, headRow, inputCls, outlineBtn, Pill, Sheet, solidBtn, Switch } from "./ui";

export default function VeoFilmsTab({ onSwitch }: { onSwitch: (s: TabSwitch) => void }) {
  const [data, setData] = useState<VeoAutomationPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState<CameraView | null>(null);

  const load = useCallback(async () => {
    try { setData(await api<VeoAutomationPayload>("/api/veo/automation")); setError(null); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not load."); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const saveSettings = useCallback(async (patch: { auto_post?: boolean; camera_matching?: boolean }, key: string) => {
    setBusy(key); setError(null);
    try { await api("/api/veo/automation", { method: "PATCH", body: patch }); await load(); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not save."); }
    finally { setBusy(null); }
  }, [load]);

  const saveCamera = useCallback(async (cameraId: string, patch: Record<string, unknown>) => {
    setBusy(cameraId); setError(null);
    try { await api(`/api/veo/automation/cameras/${cameraId}`, { method: "PATCH", body: patch }); await load(); return true; }
    catch (e) { setError(e instanceof Error ? e.message : "Could not save."); return false; }
    finally { setBusy(null); }
  }, [load]);

  // Hand this tab's Auto-post switch to the page header.
  const autoPost = data?.settings.autoPost;
  useEffect(() => {
    if (autoPost === undefined) { onSwitch(null); return; }
    onSwitch({
      on: autoPost, busy: busy === "auto",
      set: (next) => {
        if (next && !window.confirm("Turn Veo auto-posting on? New films with a clear match will post into their match chats.")) return;
        void saveSettings({ auto_post: next }, "auto");
      },
    });
  }, [autoPost, busy, onSwitch, saveSettings]);

  if (!data) return <p className="px-1 py-6 text-[13px] text-[#7a8278]" data-testid="veo-tab-loading">{error ?? "Loading…"}</p>;
  const cm = data.settings.cameraMatching;

  return (
    <div className="flex flex-col gap-3" data-testid="veo-tab">
      {error && <div role="alert" className="rounded-[10px] bg-[#fdeae4] px-4 py-2.5 text-[13px] font-semibold text-[#b5452a]">{error}</div>}
      {data.settings.lookupFailStreak >= 5 && (
        <div className="rounded-[10px] bg-[#fdf1dc] px-4 py-2.5 text-[13px] font-semibold text-[#7a5410]" data-testid="veo-lookup-down">
          Veo lookups are failing ({data.settings.lookupLastError ?? "no answer"}). New films are being matched by title until they work again.
        </div>
      )}

      <Card
        title="Cameras" testId="veo-cameras"
        right={
          <div className="flex items-center gap-2">
            <span className="text-[12px] font-semibold text-[#7a8278]">Match by</span>
            <div role="radiogroup" aria-label="Match films by" className="flex items-center rounded-[9px] bg-[#e6e7e1] p-[3px]">
              {(["Title", "Camera"] as const).map((label) => {
                const on = (label === "Camera") === cm;
                return (
                  <button
                    key={label} type="button" role="radio" aria-checked={on} disabled={busy === "cm"} data-testid={`veo-match-by-${label.toLowerCase()}`}
                    onClick={() => {
                      if (on) return;
                      const next = label === "Camera";
                      if (next && !window.confirm("Match new films by camera and start time? Cameras with Auto-post on will post when one match fits. Films that already posted or were marked done are not touched.")) return;
                      void saveSettings({ camera_matching: next }, "cm");
                    }}
                    className={`rounded-[7px] px-3 py-[5px] text-[12px] ${on ? "bg-white font-semibold text-deep-green" : "font-medium text-[#7a8278]"}`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>
        }
      >
        <div className="overflow-x-auto">
          <div className="min-w-[760px]">
            <div className={headRow}>
              <span className="w-[150px] shrink-0">Camera</span>
              <span className="w-[150px] shrink-0">City</span>
              <span className="min-w-0 flex-1">Field</span>
              <span className="w-[210px] shrink-0">Last film</span>
              <span className="w-[90px] shrink-0 text-right">Auto-post</span>
            </div>
            {data.cameras.length === 0 && <div className={`${bodyRow} text-[#7a8278]`}>No cameras yet. A camera appears here when its first film arrives.</div>}
            {data.cameras.map((c) => (
              <div key={c.cameraId} className={bodyRow} data-testid="veo-camera-row" data-camera={c.cameraId}>
                <span className="w-[150px] shrink-0 truncate font-semibold">
                  <button type="button" className="text-left hover:underline" onClick={() => setEditing(c)} aria-label={`Edit ${c.label}`}>{c.label}</button>
                </span>
                <span className="w-[150px] shrink-0 truncate">
                  {c.isNew
                    ? <button type="button" onClick={() => setEditing(c)} data-testid="veo-camera-pick-city"><Pill tone="amber">Pick a city</Pill></button>
                    : c.cityLabel}
                </span>
                <span className={`min-w-0 flex-1 truncate ${c.isNew ? "text-[#7a8278]" : ""}`}>
                  {c.fieldLabel}{c.isNew && c.suggestedCity ? `, past films look like ${data.cityOptions.find((o) => o.code === c.suggestedCity)?.name ?? c.suggestedCity}` : ""}
                </span>
                <span className="w-[210px] shrink-0 truncate">{c.lastFilmLabel}</span>
                <span className="flex w-[90px] shrink-0 justify-end">
                  <Switch
                    on={c.autoPost} disabled={busy === c.cameraId || c.isNew} label={`Auto-post films from ${c.label}`} testId="veo-camera-auto"
                    onChange={(next) => void saveCamera(c.cameraId, { auto_post: next })}
                  />
                </span>
              </div>
            ))}
          </div>
        </div>
        {!cm && (
          <p className="m-0 border-t border-[#e8e8e2] px-4 py-2 text-[12px] text-[#7a8278]" data-testid="veo-title-mode-note">
            Films are matched by title. The camera switches take effect when Match by is set to Camera.
          </p>
        )}
      </Card>

      <Card
        title="Last films" testId="veo-last-films"
        right={<>
          {data.needsPick > 0 && <Pill tone="red" testId="veo-needs-pick">{data.needsPick} {data.needsPick === 1 ? "needs" : "need"} a pick</Pill>}
          <Link href="/match-ops/veo" className={outlineBtn}>Open Veo</Link>
        </>}
      >
        <div className="overflow-x-auto">
          <div className="min-w-[820px]">
            <div className={headRow}>
              <span className="min-w-0 flex-1">Recording</span>
              <span className="w-[230px] shrink-0">Camera says</span>
              <span className="w-[280px] shrink-0">Match</span>
              <span className="w-[150px] shrink-0" />
            </div>
            {data.films.length === 0 && <div className={`${bodyRow} text-[#7a8278]`}>No films yet.</div>}
            {data.films.map((f) => (
              <div key={f.id} className={bodyRow} data-testid="veo-film-row" data-status={f.status}>
                <span className="min-w-0 flex-1 truncate font-semibold">
                  <a href={f.videoUrl} target="_blank" rel="noreferrer" className="hover:underline">{f.title}</a>
                </span>
                <span className="w-[230px] shrink-0 truncate">{f.cameraSays}</span>
                <span className="w-[280px] shrink-0 truncate">{f.match}</span>
                <span className="flex w-[150px] shrink-0 justify-end">
                  {f.status === "pick"
                    ? <Link href="/match-ops/veo" className={solidBtn} data-testid="veo-film-pick">Pick match</Link>
                    : f.status === "done" ? <Pill tone="grey">Done</Pill>
                    : <Pill tone="green">{f.status === "posted_both" ? "Posted to both" : "Posted"}</Pill>}
                </span>
              </div>
            ))}
          </div>
        </div>
      </Card>

      {editing && (
        <CameraSheet
          camera={editing} data={data} busy={busy === editing.cameraId}
          onClose={() => setEditing(null)}
          onSave={async (patch) => { if (await saveCamera(editing.cameraId, patch)) setEditing(null); }}
        />
      )}
    </div>
  );
}

function CameraSheet({ camera, data, busy, onClose, onSave }: {
  camera: CameraView; data: VeoAutomationPayload; busy: boolean; onClose: () => void; onSave: (patch: Record<string, unknown>) => void;
}) {
  const [serial, setSerial] = useState(camera.serial ?? "");
  const [cities, setCities] = useState<string[]>(camera.cities.length ? camera.cities : camera.suggestedCity ? [camera.suggestedCity] : []);
  const [usual, setUsual] = useState<number | "">(camera.usualFieldIds[0] ?? "");
  const fields = data.fieldOptions.filter((f) => cities.includes(f.city));
  const toggleCity = (code: string) => setCities((cur) => (cur.includes(code) ? cur.filter((c) => c !== code) : [...cur, code]));

  return (
    <Sheet title={camera.label} onClose={onClose} testId="veo-camera-sheet">
      <div className="flex flex-col gap-4 text-[13px] text-deep-green">
        <label className="flex flex-col gap-1">
          <span className="font-semibold">Serial</span>
          <input className={inputCls} value={serial} onChange={(e) => setSerial(e.target.value)} placeholder="VC3-133090" data-testid="veo-camera-serial" />
          <span className="text-[12px] text-[#7a8278]">Printed on the camera. Veo only sends its own ID ({camera.cameraId.slice(0, 8)}).</span>
        </label>
        <div className="flex flex-col gap-1.5">
          <span className="font-semibold">City</span>
          {camera.isNew && camera.suggestedCity && (
            <span className="text-[12px] text-[#7a8278]">Its past films fit {data.cityOptions.find((o) => o.code === camera.suggestedCity)?.name ?? camera.suggestedCity}, so that is ticked. Change it if that is wrong.</span>
          )}
          <div className="flex flex-wrap gap-1.5">
            {data.cityOptions.map((o) => (
              <button
                key={o.code} type="button" aria-pressed={cities.includes(o.code)} onClick={() => toggleCity(o.code)} data-testid={`veo-camera-city-${o.code}`}
                className={`rounded-full border px-2.5 py-1 text-[12px] font-semibold ${cities.includes(o.code) ? "border-deep-green bg-deep-green text-white" : "border-[#dcdcd4] bg-white text-deep-green"}`}
              >
                {o.name}
              </button>
            ))}
          </div>
          {cities.length > 1 && <span className="text-[12px] text-[#7a8278]">With more than one city, a film posts only when one match fits across them and the title names that field.</span>}
          {cities.length === 0 && <span className="text-[12px] text-[#9a6a12]">With no city, films from this camera never auto-post.</span>}
        </div>
        <label className="flex flex-col gap-1">
          <span className="font-semibold">Usual field</span>
          <select className={inputCls} value={usual} onChange={(e) => setUsual(e.target.value ? Number(e.target.value) : "")} disabled={cities.length === 0} data-testid="veo-camera-usual">
            <option value="">Work it out from recent films</option>
            {fields.map((f) => <option key={f.fieldId} value={f.fieldId}>{f.title}</option>)}
          </select>
          <span className="text-[12px] text-[#7a8278]">Only used to break a tie between two venues. Left alone, it counts when every placed film in the last 30 days was at one venue.</span>
        </label>
        <div className="flex justify-end gap-2">
          <button type="button" className={outlineBtn} onClick={onClose} disabled={busy}>Cancel</button>
          <button
            type="button" className={solidBtn} disabled={busy} data-testid="veo-camera-save"
            onClick={() => onSave({ serial: serial.trim() || null, cities, usual_field_ids: usual === "" ? [] : [usual] })}
          >
            {busy ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
    </Sheet>
  );
}
