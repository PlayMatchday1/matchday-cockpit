"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import NotForRole from "@/components/NotForRole";
import { firstAllowedPath, useAuth, isCityManager } from "@/lib/useAuth";

export default function AdminGuard({
  children,
}: {
  children: React.ReactNode;
}) {
  const { appUser, isLoading } = useAuth();
  const router = useRouter();

  useEffect(() => {
    if (isLoading || !appUser) return;
    // A city manager is shown "Not available for your role" (NotForRole) rather than bounced.
    if (!appUser.is_admin && !(isCityManager(appUser) && !appUser.is_admin)) {
      router.replace(firstAllowedPath(appUser));
    }
  }, [appUser, isLoading, router]);

  if (isLoading || !appUser) return null;
  if (!appUser.is_admin) return isCityManager(appUser) && !appUser.is_admin ? <NotForRole /> : null;
  return <>{children}</>;
}
