"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import NotForRole from "@/components/NotForRole";
import { firstAllowedPath, useAuth, isCityManager, isOpsAdmin } from "@/lib/useAuth";

/** `ops`: the page is under Match Ops, so an Ops lead (opsLead.ts) passes as an admin does. */
export default function AdminGuard({
  children, ops = false,
}: {
  children: React.ReactNode; ops?: boolean;
}) {
  const { appUser, isLoading } = useAuth();
  const router = useRouter();

  useEffect(() => {
    if (isLoading || !appUser) return;
    // A city manager is shown "Not available for your role" (NotForRole) rather than bounced.
    if (!(ops ? isOpsAdmin(appUser) : appUser.is_admin) && !(isCityManager(appUser) && !appUser.is_admin)) {
      router.replace(firstAllowedPath(appUser));
    }
  }, [appUser, isLoading, router, ops]);

  if (isLoading || !appUser) return null;
  if (!(ops ? isOpsAdmin(appUser) : appUser.is_admin)) return isCityManager(appUser) && !appUser.is_admin ? <NotForRole /> : null;
  return <>{children}</>;
}
