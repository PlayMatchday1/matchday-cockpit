-- 0280 FIELD COSTS: WHAT THE FIELD DID FOR ONE CANCELLED MATCH (Ryan, 2026-12-07).
--
-- Field Costs now charges a cancelled match only when its cancel reason is Not enough players and
-- its venue bills cancelled matches (src/lib/cancelCharge.ts). This table holds the one-offs: "the
-- field didn't charge this one" or "the field did charge this one", each with a reason, set from the
-- underlying-matches list on Field Costs. A row wins over the rule; deleting it returns the match to
-- the rule. The venue's own setting is never touched.
--
-- Written only by the server (POST /api/admin/finance/cancel-charge, admins), so RLS is on with no policy.
-- Every set, change and clear is logged to fin_change_log (the Finance Change Log), which needs its
-- table_name allowlist widened by one.
--
-- BEFORE APPLYING, run this and compare with the allowlist below (0202's list + 1); if the live list
-- holds a name that is not below, stop and tell Claude:
--   select pg_get_constraintdef(oid) from pg_constraint where conname = 'fin_change_log_table_name_check';
--
-- Locking: a new table, and a constraint swap on fin_change_log that scans it once (small table).
-- Rollback: restore the old allowlist, then DROP TABLE public.fin_match_charge_overrides.

BEGIN;

CREATE TABLE IF NOT EXISTS public.fin_match_charge_overrides (
  match_api_id       bigint      PRIMARY KEY,
  charged            boolean     NOT NULL,
  reason             text        NOT NULL CHECK (length(btrim(reason)) > 0 AND length(reason) <= 280),
  set_by_email       text        NOT NULL,
  set_by_app_user_id uuid        REFERENCES public.app_users(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.fin_match_charge_overrides ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.fin_match_charge_overrides FROM anon, authenticated;

ALTER TABLE public.fin_change_log DROP CONSTRAINT IF EXISTS fin_change_log_table_name_check;
ALTER TABLE public.fin_change_log ADD CONSTRAINT fin_change_log_table_name_check
  CHECK (table_name IN (
    'fin_expenses', 'fin_revenue', 'fin_schedule', 'fin_venue_cost_overrides', 'fin_venues',
    'match_promotion_plan', 'fin_venue_fields', 'match_promotion_push',
    'match_promotion_field_tag', 'promo_tags', 'opex_projections',
    'fin_match_charge_overrides'
  ));

COMMIT;
