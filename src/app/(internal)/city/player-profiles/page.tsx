"use client";

// PLAYER PROFILES for a CITY MANAGER: the same view as /lifecycle/player-profiles. The route scopes
// it to the account's own city from the session; nothing here decides scope.

import PlayerProfilesView from "@/components/playerProfiles/PlayerProfilesView";
import { useAuth, isCityManager, canAccess } from "@/lib/useAuth";

export default function CityPlayerProfilesPage() {
  const { appUser, isLoading } = useAuth();
  if (isLoading) return <div className="p-6 text-sm text-deep-green/50">Loading…</div>;
  if (!isCityManager(appUser) && !canAccess(appUser ?? null, "lifecycle")) {
    return <div className="p-6 text-sm text-coral">Player Profiles needs Player Lifecycle access.</div>;
  }
  return <PlayerProfilesView />;
}
