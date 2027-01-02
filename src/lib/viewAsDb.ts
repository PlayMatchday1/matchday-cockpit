/* WHAT A PAGE MAY READ STRAIGHT FROM THE DATABASE DURING A VIEW AS (Ryan, 2027-01-02). Pure.
 *
 * Some pages read tables from the browser, past the Clubhouse's routes. During a View as the browser sends those reads to
 * /api/view-as/db, which asks this, then reads with the ADMIN'S OWN sign-in, never the service role. That is exact for a
 * table whose row security gives every signed-in account the same rows. Where it looks at who is asking, the answer here
 * is the viewed person's. Where the repo does not hold a table's rule, an account held to one city is refused. */
type Row = Record<string, unknown>;
const confined = (r: Row) => typeof r.city_identifier === "string" && r.city_identifier.trim() !== "";
const growth = (r: Row) => !confined(r) && r.is_service_account !== true && (r.is_admin === true || r.can_access_growth === true);
const tech = (r: Row) => !confined(r) && r.is_service_account !== true && (r.is_admin === true || r.can_access_tech === true);

/** growth_pages_readable() (0170, 0199, 0253). */
const GROWTH = ["field_goal_rows", "field_goal_targets", "field_goal_actions", "growth_cities", "field_goal_plan", "plan_cities", "plan_hires"];
/** "for select (or all) to authenticated using (true)" in the migration named. */
export const SAME_FOR_EVERYONE = ["partner_dashboards", "fin_sync_log", "goal_progress_history", "mdapi_match_players", "mdapi_matches",
  "mdapi_subscriptions", "pd_assignments", "city_manager_check_ins", "mdapi_users", "opex_projections", "cm_action_items", "cm_action_updates",
  "fin_txn_daily", "fin_txn", "mdapi_reviews", "review_replies", "mdapi_promocodes"];
/** Read from the browser today with no rule in the repo (they are older than it). */
export const RULE_NOT_IN_REPO = ["topic_action_items", "goal_comments", "fin_change_log", "goals", "doc_sections", "docs", "fin_venue_aliases",
  "fin_venue_cost_overrides", "fin_venue_fields", "fin_venues", "app_settings", "members_monthly_snapshots", "topics", "org_groups", "org_people",
  "fin_revenue", "topic_comments", "fin_expenses", "fin_config", "fin_manager_pay", "fin_member_spots", "fin_pricing"];

/** Every table a PostgREST read names: the path, and each embedded one in select=. null when it cannot be read safely. */
export function tablesOf(path: string): string[] | null {
  const [table, qs = ""] = path.split("?", 2);
  if (!/^[a-z_][a-z0-9_]*$/.test(table)) return null;
  const out = new Set([table]);
  for (const sel of new URLSearchParams(qs).getAll("select")) {
    for (const m of sel.matchAll(/([a-z_][a-z0-9_]*)((?:![a-z_0-9]+)*)\(([^)]?)/gi)) {
      const before = sel[(m.index ?? 0) - 1];
      if (before === "." ) continue; // an aggregate: amount.sum()
      if (m[1] === "count" && m[3] === "") continue;
      out.add(m[1]);
    }
  }
  return [...out];
}

/** The path to read, narrowed to what the viewed person may have; or why not. */
export function viewedRead(path: string, row: Row): { path: string } | { refuse: string } {
  const tables = tablesOf(path);
  if (!tables) return { refuse: "That read is not one a page makes." };
  let out = path;
  for (const t of tables) {
    const no = { refuse: `This account cannot read ${t}.` };
    if (SAME_FOR_EVERYONE.includes(t)) continue;
    if (GROWTH.includes(t)) { if (growth(row)) continue; return no; }
    if (t === "field_launch_tasks") { if (growth(row)) continue; return no; }
    if (t === "kanban_releases") { if (tech(row)) continue; return no; }
    if (t === "kanban_cards") { // kanban_board_readable(board_type), 0166
      if (growth(row) && tech(row)) continue;
      if (!growth(row) && !tech(row)) return no;
      if (tables[0] !== t) return no;
      out += `${out.includes("?") ? "&" : "?"}board_type=${tech(row) ? "eq" : "neq"}.tech_roadmap`;
      continue;
    }
    if (t === "kanban_checklist_items") { if (growth(row) && tech(row)) continue; return no; }
    if (RULE_NOT_IN_REPO.includes(t)) { if (!confined(row)) continue; return no; }
    return no; // app_users (the pages read staff from /api/staff), and anything new until it is placed above
  }
  return { path: out };
}
