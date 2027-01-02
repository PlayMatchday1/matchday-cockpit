// Members — the Retool MEMBERSHIPS page, rebuilt. Match Ops › Daily Ops › Operations (Ryan, 2026-11-13).
//
// GUARDED ON `membership`, NOT `matchops`. Every read behind the page is /api/membership/members, which
// gates on the membership capability; a Match Ops viewer without it would get a page of 403s. The rail
// item carries the same access, so it is not drawn for them either. Writes carry their own grants.
//
// THE WARSAW ACCOUNT (confined to Warsaw, holding can_edit_warsaw_members) gets Warsaw alone, from
// /api/membership/warsaw, and never the US list (Ryan, 2027-01-02).
"use client";
import PagePermissionGuard from "@/components/PagePermissionGuard";
import MembersView from "@/components/MembersView";
import WarsawMembers from "@/components/WarsawMembers";
import { useAuth } from "@/lib/useAuth";
import { canEditWarsawMembers, warsawOnly } from "@/lib/warsawMembersAccess";

export default function MembersPage() {
  const { appUser, isLoading } = useAuth();
  const row = appUser as unknown as Record<string, unknown> | null;
  if (!isLoading && warsawOnly(row) && canEditWarsawMembers(row, appUser?.email)) return <WarsawMembers />;
  return (
    <PagePermissionGuard page="membership" ops>
      <MembersView />
    </PagePermissionGuard>
  );
}
