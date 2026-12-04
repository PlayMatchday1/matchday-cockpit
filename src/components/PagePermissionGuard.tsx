"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import NotForRole from "@/components/NotForRole";
import {
  canAccess,
  firstAllowedPath,
  useAuth, isCityManager,
  type PageName,
} from "@/lib/useAuth";

export default function PagePermissionGuard({
  page,
  children,
}: {
  page: PageName;
  children: React.ReactNode;
}) {
  const { appUser, isLoading } = useAuth();
  const router = useRouter();

  useEffect(() => {
    if (isLoading || !appUser) return;
    // A city manager is shown "Not available for your role" (NotForRole) rather than bounced.
    if (!canAccess(appUser, page) && !(isCityManager(appUser) && !appUser.is_admin)) {
      router.replace(firstAllowedPath(appUser));
    }
  }, [appUser, isLoading, page, router]);

  if (isLoading || !appUser) return null;
  if (!canAccess(appUser, page)) return isCityManager(appUser) && !appUser.is_admin ? <NotForRole /> : null;
  return <>{children}</>;
}
