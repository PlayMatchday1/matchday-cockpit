"use client";

// THE PAGE A CITY MANAGER SEES ON A PAGE THEIR ROLE DOES NOT HAVE (Ryan, 2026-12-03). Before this, a
// typed URL such as /match-ops/promos drew the page's empty shell while its server refused every
// read, which looks like a broken page rather than a closed door. The guards (AdminGuard,
// PagePermissionGuard, the Match Ops layout) render this instead for a city manager.
//
// A COURTESY. The server is the boundary: every route these pages call refuses a city manager
// (isCityManagerConfined outside cityManagerMatchAccess.ts's match routes).

import Link from "next/link";
import { CITY_SECTIONS } from "@/app/(internal)/city/citySections";

export default function NotForRole() {
  return (
    <div className="mx-auto max-w-[560px] px-5 py-16" data-testid="not-for-role">
      <div className="rounded-2xl border bg-white p-6" style={{ borderColor: "#DCE5E0" }}>
        <h1 className="m-0 text-[20px] font-bold" style={{ color: "#12392B" }}>Not available for your role</h1>
        <p className="mb-4 mt-2 text-[14px] leading-relaxed" style={{ color: "#4A5F55" }}>
          City managers have their own city&apos;s match pages, Manager Pay and Reviews. If you need this
          page, ask an admin.
        </p>
        <div className="flex flex-col gap-1.5">
          {CITY_SECTIONS.map((s) => (
            <Link key={s.key} href={s.href} className="rounded-lg px-3 py-2 text-[14px] font-semibold hover:bg-[#F1F5F3]"
              style={{ color: "#1F5C45" }}>
              {s.label}
            </Link>
          ))}
        </div>
      </div>
    </div>
  );
}
