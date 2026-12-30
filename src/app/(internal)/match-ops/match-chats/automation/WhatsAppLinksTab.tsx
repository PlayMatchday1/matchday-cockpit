"use client";

// The WhatsApp links tab (Figma frame "Automated posts › WhatsApp links"): ONE table, a row per
// community. Edit opens the invite link and the fields for that community.
//
// NOTHING STORED CHANGES BY OPENING THIS PAGE. It reads GET /api/community/cities exactly as the old
// section did and writes through the same three routes (PATCH /communities/[id], PUT /field-map,
// PATCH /settings), so every existing link, field assignment and on/off state is what it was.
// The one new write is Add community, which creates a community OFF and with no link.
//
// "Not posting" names what cannot post today: a community with matches and no link, a field with matches
// that no community has, and a city with matches and no community at all. Philadelphia is left out of it
// on purpose (Ryan, 2026-12-30).

import { useCallback, useEffect, useMemo, useState } from "react";
import { isValidWhatsAppInviteUrl } from "@/lib/community";
import { notPostingNames, type CityRow, type CommunityPayload } from "@/lib/communityNotPosting";
import type { TabSwitch } from "./AutomationClient";
import { api, bodyRow, Card, headRow, inputCls, outlineBtn, Sheet, solidBtn, Switch } from "./ui";

type Editing = { cityCode: string; communityId: number };

export default function WhatsAppLinksTab({ onSwitch }: { onSwitch: (s: TabSwitch) => void }) {
  const [data, setData] = useState<CommunityPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [adding, setAdding] = useState<{ cityCode?: string } | null>(null);
  const [fixing, setFixing] = useState(false);

  const load = useCallback(async () => {
    try { setData(await api<CommunityPayload>("/api/community/cities")); setError(null); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not load."); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const run = useCallback(async (key: string, fn: () => Promise<unknown>): Promise<boolean> => {
    setBusy(key); setError(null);
    try { await fn(); await load(); return true; }
    catch (e) { setError(e instanceof Error ? e.message : "Could not save."); return false; }
    finally { setBusy(null); }
  }, [load]);

  const enabled = data?.settings?.posting_enabled;
  useEffect(() => {
    if (enabled === undefined) { onSwitch(null); return; }
    onSwitch({
      on: enabled, busy: busy === "auto",
      set: (next) => {
        if (next && !window.confirm("Turn WhatsApp link posting on? Communities that are on will post their invite link into finished match chats.")) return;
        void run("auto", () => api("/api/community/settings", { method: "PATCH", body: { posting_enabled: next } }));
      },
    });
  }, [enabled, busy, onSwitch, run]);

  const rows = useMemo(() => (data?.cities ?? []).flatMap((c) => c.communities.map((k) => ({ city: c, k }))), [data]);
  const notPosting = useMemo(() => (data ? notPostingNames(data) : []), [data]);

  if (!data) return <p className="px-1 py-6 text-[13px] text-[#7a8278]" data-testid="wa-tab-loading">{error ?? "Loading…"}</p>;
  const editCity = editing ? data.cities.find((c) => c.city_code === editing.cityCode) : undefined;
  const editCommunity = editCity?.communities.find((k) => k.id === editing?.communityId);

  return (
    <div className="flex flex-col gap-3" data-testid="wa-tab">
      {error && <div role="alert" className="rounded-[10px] bg-[#fdeae4] px-4 py-2.5 text-[13px] font-semibold text-[#b5452a]">{error}</div>}

      {notPosting.length > 0 && (
        <div className="flex items-center justify-between gap-3 rounded-[10px] bg-[#fdf1dc] px-4 py-2.5" data-testid="wa-not-posting">
          <p className="m-0 min-w-0 truncate text-[13px] font-semibold text-[#7a5410]">Not posting: {notPosting.map((n) => n.name).join(", ")}</p>
          <button type="button" className={outlineBtn} onClick={() => setFixing(true)} data-testid="wa-fix">Fix</button>
        </div>
      )}

      <Card title="Communities" testId="wa-communities" right={<button type="button" className={outlineBtn} onClick={() => setAdding({})} data-testid="wa-add">Add community</button>}>
        <div className="overflow-x-auto">
          <div className="min-w-[760px]">
            <div className={headRow}>
              <span className="w-[170px] shrink-0">City</span>
              <span className="w-[200px] shrink-0">Community</span>
              <span className="min-w-0 flex-1">Fields</span>
              <span className="w-[110px] shrink-0 text-right">Posts, 7 days</span>
              <span className="w-[60px] shrink-0" />
              <span className="w-[60px] shrink-0 text-right">On</span>
            </div>
            {rows.length === 0 && <div className={`${bodyRow} text-[#7a8278]`}>No communities yet.</div>}
            {rows.map(({ city, k }) => (
              <div key={k.id} className={bodyRow} data-testid="wa-row" data-community={k.id}>
                <span className="w-[170px] shrink-0 truncate font-semibold">{city.display_name === "OKC" ? "Oklahoma City" : city.display_name}</span>
                <span className="w-[200px] shrink-0 truncate">{k.name}</span>
                <span className="min-w-0 flex-1 truncate text-[#7a8278]">{city.is_multi ? "Assigned by field" : "All"}</span>
                <span className="w-[110px] shrink-0 text-right tabular-nums">{k.posts_last_7d}</span>
                <span className="w-[60px] shrink-0 text-right">
                  <button type="button" className="text-[12px] font-semibold text-[#1c7a4d] hover:underline" data-testid="wa-edit"
                    onClick={() => setEditing({ cityCode: city.city_code, communityId: k.id })} aria-label={`Edit ${k.name}`}>Edit</button>
                </span>
                <span className="flex w-[60px] shrink-0 justify-end">
                  <Switch
                    on={k.active} disabled={busy === `c${k.id}`} label={`Post the ${k.name} link`} testId="wa-on"
                    onChange={(next) => void run(`c${k.id}`, () => api(`/api/community/communities/${k.id}`, { method: "PATCH", body: { active: next } }))}
                  />
                </span>
              </div>
            ))}
          </div>
        </div>
      </Card>

      {editing && editCity && editCommunity && (
        <EditSheet
          city={editCity} communityId={editCommunity.id} busy={busy} onClose={() => setEditing(null)}
          onSaveUrl={(url) => run(`c${editCommunity.id}`, () => api(`/api/community/communities/${editCommunity.id}`, { method: "PATCH", body: { whatsapp_url: url } }))}
          onAssign={(fieldId, communityId) => run(`f${fieldId}`, () => api("/api/community/field-map", { method: "PUT", body: { field_id: fieldId, community_id: communityId } }))}
        />
      )}

      {adding && (
        <AddSheet
          data={data} presetCity={adding.cityCode} busy={busy === "add"} onClose={() => setAdding(null)}
          onAdd={async (cityCode, name) => { if (await run("add", () => api("/api/community/communities", { method: "POST", body: { city_code: cityCode, name } }))) setAdding(null); }}
        />
      )}

      {fixing && (
        <Sheet title="Not posting" onClose={() => setFixing(false)} testId="wa-fix-sheet">
          <ul className="m-0 flex list-none flex-col gap-3 p-0 text-[13px] text-deep-green">
            {notPosting.map((n) => (
              <li key={n.key} className="flex items-center justify-between gap-3">
                <span className="min-w-0"><b>{n.name}</b><br /><span className="text-[12px] text-[#7a8278]">{n.why}</span></span>
                <button
                  type="button" className={outlineBtn}
                  onClick={() => {
                    setFixing(false);
                    if (n.kind === "city") setAdding({ cityCode: n.cityCode });
                    else if (n.communityId != null) setEditing({ cityCode: n.cityCode, communityId: n.communityId });
                  }}
                >
                  {n.kind === "city" ? "Add community" : n.kind === "field" ? "Assign field" : "Add link"}
                </button>
              </li>
            ))}
          </ul>
        </Sheet>
      )}
    </div>
  );
}

function EditSheet({ city, communityId, busy, onClose, onSaveUrl, onAssign }: {
  city: CityRow; communityId: number; busy: string | null; onClose: () => void;
  onSaveUrl: (url: string) => Promise<boolean>; onAssign: (fieldId: number, communityId: number | null) => Promise<boolean>;
}) {
  const k = city.communities.find((x) => x.id === communityId)!;
  const [url, setUrl] = useState(k.whatsapp_url ?? "");
  const dirty = url.trim() !== (k.whatsapp_url ?? "");
  const valid = url.trim() === "" || isValidWhatsAppInviteUrl(url.trim());
  // Clearing the link of a community that is on would leave it on with nothing to post; the route allows
  // the save, so say what it means before it happens.
  const clearsLive = url.trim() === "" && k.active && Boolean(k.whatsapp_url);
  const mine = city.fields.filter((f) => f.community_id === k.id);
  const others = city.fields.filter((f) => f.community_id !== k.id);

  return (
    <Sheet title={`${k.name} · ${city.display_name === "OKC" ? "Oklahoma City" : city.display_name}`} onClose={onClose} testId="wa-edit-sheet">
      <div className="flex flex-col gap-4 text-[13px] text-deep-green">
        <label className="flex flex-col gap-1">
          <span className="font-semibold">Invite link</span>
          <div className="flex gap-2">
            <input className={inputCls} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://chat.whatsapp.com/…" data-testid="wa-url" />
            <button type="button" className={solidBtn} disabled={!dirty || !valid || busy === `c${k.id}`} data-testid="wa-url-save"
              onClick={() => void onSaveUrl(url.trim())}>{busy === `c${k.id}` ? "Saving…" : "Save"}</button>
          </div>
          {!valid && <span className="text-[12px] text-[#b5452a]">This needs to be a chat.whatsapp.com invite link.</span>}
          {clearsLive && <span className="text-[12px] text-[#9a6a12]">This community is on. With no link it has nothing to post.</span>}
        </label>

        <div className="flex flex-col gap-1.5">
          <span className="font-semibold">Fields</span>
          {!city.is_multi ? (
            <span className="text-[#7a8278]">All {city.display_name === "OKC" ? "Oklahoma City" : city.display_name} fields. This is the only community in the city.</span>
          ) : (
            <>
              {mine.length === 0 && <span className="text-[#7a8278]">No fields yet.</span>}
              <ul className="m-0 flex list-none flex-col gap-1 p-0">
                {mine.map((f) => (
                  <li key={f.field_id} className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate">{f.field_title ?? `Field ${f.field_id}`}</span>
                    <button type="button" className="text-[12px] font-semibold text-[#b5452a] hover:underline" disabled={busy === `f${f.field_id}`}
                      onClick={() => void onAssign(f.field_id, null)}>Remove</button>
                  </li>
                ))}
              </ul>
              {others.length > 0 && (
                <select className={inputCls} value="" disabled={busy != null} data-testid="wa-field-add" aria-label={`Add a field to ${k.name}`}
                  onChange={(e) => { if (e.target.value) void onAssign(Number(e.target.value), k.id); }}>
                  <option value="">Add a field…</option>
                  {others.map((f) => {
                    const owner = city.communities.find((c) => c.id === f.community_id)?.name;
                    return <option key={f.field_id} value={f.field_id}>{f.field_title ?? `Field ${f.field_id}`}{owner ? ` (now ${owner})` : " (no community)"}</option>;
                  })}
                </select>
              )}
            </>
          )}
        </div>
      </div>
    </Sheet>
  );
}

function AddSheet({ data, presetCity, busy, onClose, onAdd }: {
  data: CommunityPayload; presetCity?: string; busy: boolean; onClose: () => void; onAdd: (cityCode: string, name: string) => void;
}) {
  const options = useMemo(() => {
    const m = new Map<string, string>();
    for (const c of data.cities) m.set(c.city_code, c.display_name);
    for (const u of data.unconfigured ?? []) m.set(u.city_code, u.display_name);
    return [...m.entries()].map(([code, name]) => ({ code, name: name === "OKC" ? "Oklahoma City" : name })).sort((a, b) => a.name.localeCompare(b.name));
  }, [data]);
  const [city, setCity] = useState(presetCity ?? options[0]?.code ?? "");
  const [name, setName] = useState(presetCity ? (options.find((o) => o.code === presetCity)?.name ?? "") : "");
  return (
    <Sheet title="Add community" onClose={onClose} testId="wa-add-sheet">
      <div className="flex flex-col gap-4 text-[13px] text-deep-green">
        <label className="flex flex-col gap-1">
          <span className="font-semibold">City</span>
          <select className={inputCls} value={city} onChange={(e) => setCity(e.target.value)} data-testid="wa-add-city">
            {options.map((o) => <option key={o.code} value={o.code}>{o.name}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="font-semibold">Name</span>
          <input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} placeholder="North Austin" data-testid="wa-add-name" />
        </label>
        <span className="text-[12px] text-[#7a8278]">It starts off, with no link. Add the link in Edit, then turn it on.</span>
        <div className="flex justify-end gap-2">
          <button type="button" className={outlineBtn} onClick={onClose} disabled={busy}>Cancel</button>
          <button type="button" className={solidBtn} disabled={busy || !city || !name.trim()} data-testid="wa-add-save" onClick={() => onAdd(city, name.trim())}>{busy ? "Adding…" : "Add"}</button>
        </div>
      </div>
    </Sheet>
  );
}
