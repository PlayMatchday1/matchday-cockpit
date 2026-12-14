"use client";

// Slate Review is LAST WEEK BY CITY since 2026-12-14 (Ryan): one card per city, the script's numbers, live.
// Gated like Match Ops (page="matchops"), as Slate Review always was. City managers reach it through the
// match-ops layout's CM_PAGE_PREFIXES and see their own city only (the route filters on the server).

import PagePermissionGuard from "@/components/PagePermissionGuard";
import LastWeekByCityView from "./LastWeekByCityView";

export const dynamic = "force-dynamic";

export default function SlateReviewPage() {
  return (
    <PagePermissionGuard page="matchops">
      <LastWeekByCityView />
    </PagePermissionGuard>
  );
}
