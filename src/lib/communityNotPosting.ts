// WHAT IS NOT POSTING on the WhatsApp links tab, and what it is called. Pure, so the guard asserts it.
//
// Three things cannot post: a community that has matches and no invite link, a field with matches that
// no community has (only in a city split into communities), and a city with matches and no community.
// PHILADELPHIA IS LEFT OUT (Ryan, 2026-12-30): it has matches and no community on purpose, and a
// warning nobody is going to act on trains people to skip the warning.

export type CommunityRow = { id: number; name: string; whatsapp_url: string | null; active: boolean; activated_at: string | null; posts_last_7d: number; matches_last_30d: number; needs_url: boolean };
export type FieldRow = { field_id: number; field_title: string | null; matches_30d: number; matches_90d: number; community_id: number | null };
export type CityRow = { city_code: string; display_name: string; is_multi: boolean; null_posts_last_7d: number; communities: CommunityRow[]; fields: FieldRow[] };
export type UnassignedField = { field_id: number; field_title: string | null; city_code: string; matches_30d: number };
export type Unconfigured = { city_code: string; display_name: string; matches_last_30d: number };
export type CommunityPayload = {
  cities: CityRow[]; unassignedFields?: UnassignedField[]; unconfigured?: Unconfigured[];
  settings?: { posting_enabled: boolean; last_attempted_at: string | null; last_success_at: string | null; last_status: number | null; last_error: string | null };
};

/** City codes that never appear in the Not posting warning. */
export const NOT_POSTING_QUIET_CITIES: readonly string[] = ["PHL"];

export type NotPosting = { key: string; kind: "community" | "field" | "city"; name: string; why: string; cityCode: string; communityId: number | null };

const plural = (n: number) => `${n} match${n === 1 ? "" : "es"} in the last 30 days`;

export function notPostingNames(p: CommunityPayload): NotPosting[] {
  const quiet = (code: string) => NOT_POSTING_QUIET_CITIES.includes(code);
  const out: NotPosting[] = [];
  for (const c of p.cities) {
    if (quiet(c.city_code)) continue;
    for (const k of c.communities) {
      if (k.needs_url) out.push({ key: `c${k.id}`, kind: "community", name: k.name, why: `${plural(k.matches_last_30d)} and no invite link.`, cityCode: c.city_code, communityId: k.id });
    }
  }
  for (const f of p.unassignedFields ?? []) {
    if (quiet(f.city_code)) continue;
    const city = p.cities.find((c) => c.city_code === f.city_code);
    out.push({ key: `f${f.field_id}`, kind: "field", name: f.field_title ?? `Field ${f.field_id}`, why: `${plural(f.matches_30d)} and no community has this field.`, cityCode: f.city_code, communityId: city?.communities[0]?.id ?? null });
  }
  for (const u of p.unconfigured ?? []) {
    if (quiet(u.city_code)) continue;
    out.push({ key: `u${u.city_code}`, kind: "city", name: u.display_name, why: `${plural(u.matches_last_30d)} and no community.`, cityCode: u.city_code, communityId: null });
  }
  return out;
}
