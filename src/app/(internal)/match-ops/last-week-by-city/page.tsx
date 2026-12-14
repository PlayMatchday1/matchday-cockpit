"use client";

// LAST WEEK BY CITY (was Slate Review, /match-ops/slate-review, until 2026-12-14; that URL redirects here): one card per city, the script's numbers, live.
// Gated like Match Ops (page="matchops"), as Slate Review always was. City managers reach it through the
// match-ops layout's CM_PAGE_PREFIXES and see their own city only (the route filters on the server).

import PagePermissionGuard from "@/components/PagePermissionGuard";
import LastWeekByCityView from "./LastWeekByCityView";

export const dynamic = "force-dynamic";

export default function LastWeekByCityPage() {
  return (
    <PagePermissionGuard page="matchops">
      <LastWeekByCityView />
    </PagePermissionGuard>
  );
}
