"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import NotForRole from "@/components/NotForRole";
import {
  canAccess,
  firstAllowedPath,
  useAuth, isCityManager, isOpsAdmin,
  type PageName,
} from "@/lib/useAuth";

/** `ops`: the page is under Match Ops, so an Ops admin (an admin or an Ops lead, opsLead.ts) opens it
 *  whatever box `page` names. */
export default function PagePermissionGuard({
  page,
  children, ops = false,
}: {
  page: PageName;
  children: React.ReactNode; ops?: boolean;
}) {
  const { appUser, isLoading } = useAuth();
  const router = useRouter();

  useEffect(() => {
    if (isLoading || !appUser) return;
    // A city manager is shown "Not available for your role" (NotForRole) rather than bounced.
    /* EXCEPT ON HOME (2026-12-07). Nobody chooses /home: it is where "/", the login page, the logo
     * and the installed app's start_url all send everyone. 111ac22 drew NotForRole there too, so
     * every city manager opened the app onto the role page instead of landing on Manager Pay.
     * Home always forwards to the viewer's own landing page (firstAllowedPath). */
    if (!(canAccess(appUser, page) || (ops && isOpsAdmin(appUser))) && (page === "home" || !(isCityManager(appUser) && !appUser.is_admin))) {
      router.replace(firstAllowedPath(appUser));
    }
  }, [appUser, isLoading, page, router, ops]);

  if (isLoading || !appUser) return null;
  if (!(canAccess(appUser, page) || (ops && isOpsAdmin(appUser)))) return page !== "home" && isCityManager(appUser) && !appUser.is_admin ? <NotForRole /> : null;
  return <>{children}</>;
}
