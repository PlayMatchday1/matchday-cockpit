"use client";

// Locations — where players say they live, against our cities and fields, on one map
// (v2, 2026-12-28). Supabase only (/api/growth/locations/map). An old ?tab=overview link lands on the map.
//
// MOVED FROM MATCH OPS (2026-10-08). GrowthShell supplies the guard (page="growth") for every Growth
// page, so this page carries none of its own; /match-ops/locations 308s here (next.config.ts).
// Suspense because LocationsBoard reads the city from the URL (useSearchParams), as Manager Pay does.

import { Suspense } from "react";
import LocationsBoard from "@/components/LocationsBoard";

export default function LocationsPage() {
  return (
    <Suspense fallback={<div className="p-8 text-sm text-[#6d7b74]">Loading locations…</div>}>
      <LocationsBoard />
    </Suspense>
  );
}
