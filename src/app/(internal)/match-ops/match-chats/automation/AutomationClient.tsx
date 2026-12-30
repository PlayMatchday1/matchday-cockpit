"use client";

// Automated posts: one page, two tabs (Ryan, 2026-12-30; Figma "Clubhouse · Automated posts").
//   Veo films        cameras and the last films, matched by camera and start time
//   WhatsApp links   one table of communities; Edit opens the invite link and its fields
// Each tab has its own Auto-post switch and that switch controls only that tab: the Veo one is
// veo_settings.auto_post, the WhatsApp one is community_settings.posting_enabled. The tab is in the URL
// (?tab=whatsapp) so a link lands on the right one.

import { useCallback, useEffect, useState } from "react";
import VeoFilmsTab from "./VeoFilmsTab";
import WhatsAppLinksTab from "./WhatsAppLinksTab";
import { Switch } from "./ui";

type Tab = "veo" | "whatsapp";
export type TabSwitch = { on: boolean; busy: boolean; set: (next: boolean) => void } | null;

export default function AutomationClient() {
  const [tab, setTab] = useState<Tab>("veo");
  // Each tab hands up its own switch; the header shows the one for the tab on screen.
  const [veoSwitch, setVeoSwitch] = useState<TabSwitch>(null);
  const [waSwitch, setWaSwitch] = useState<TabSwitch>(null);

  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("tab") === "whatsapp") setTab("whatsapp");
  }, []);
  const pick = useCallback((t: Tab) => {
    setTab(t);
    const url = new URL(window.location.href);
    if (t === "veo") url.searchParams.delete("tab"); else url.searchParams.set("tab", t);
    window.history.replaceState(window.history.state, "", url);
  }, []);

  const sw = tab === "veo" ? veoSwitch : waSwitch;
  const tabBtn = (t: Tab, label: string) => (
    <button
      type="button" role="tab" aria-selected={tab === t} data-testid={`auto-tab-${t}`} onClick={() => pick(t)}
      className={`rounded-[7px] px-[14px] py-[7px] text-[13px] ${tab === t ? "bg-white font-semibold text-deep-green" : "font-medium text-[#7a8278] hover:text-deep-green"}`}
    >
      {label}
    </button>
  );

  return (
    <div className="flex min-w-0 flex-col gap-3 px-1 pb-10">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-5">
          <h1 className="m-0 text-[22px] font-bold text-deep-green">Automated posts</h1>
          <div role="tablist" aria-label="Automated posts" className="flex items-center rounded-[9px] bg-[#e6e7e1] p-[3px]">
            {tabBtn("veo", "Veo films")}
            {tabBtn("whatsapp", "WhatsApp links")}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[13px] font-semibold text-deep-green">Auto-post</span>
          <Switch
            on={sw?.on ?? false} disabled={!sw || sw.busy} onChange={(next) => sw?.set(next)} testId={`auto-post-${tab}`}
            label={tab === "veo" ? "Auto-post Veo films" : "Auto-post WhatsApp links"}
          />
        </div>
      </div>

      {/* Both stay mounted so switching tabs does not refetch or drop an open edit. */}
      <div hidden={tab !== "veo"}><VeoFilmsTab onSwitch={setVeoSwitch} /></div>
      <div hidden={tab !== "whatsapp"}><WhatsAppLinksTab onSwitch={setWaSwitch} /></div>
    </div>
  );
}
