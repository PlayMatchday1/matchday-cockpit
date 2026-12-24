-- 0287: A MEMBER WHO CANCELS STAYS A MEMBER UNTIL THE PAID PERIOD ENDS (Ryan, 2026-12-17).
--
-- Apply via Supabase Dashboard, SQL Editor. One transaction. Then run the read-back at the bottom.
--
-- Every membership window used to close at mdapi_subscriptions.canceled_at, which is when the member
-- PRESSED cancel. Gil Flores (membership 43420) pressed it 43 seconds after joining on Nov 27; Stripe
-- keeps him active to 2027-01-01, and MatchDay booked his Dec 9 spot as a member's. The end is now
-- Stripe's: ended_at, else the scheduled end (cancel_at, or the period end when cancel_at_period_end),
-- else no end while MatchDay still says ACTIVE, else canceled_at as before.
--
-- 1. membership_window_end(): the rule, the SQL mirror of src/lib/membershipEnd.ts membershipEndIso.
--    scripts/membership-floor-test.ts pins the pairing; change both or neither.
-- 2. Signed-in staff may read Stripe's DATES (not the subscription id) in mdapi_subscription_stripe_end,
--    as they already read mdapi_subscriptions. Finance and Match P&L load the windows in the browser.
-- 3. fin_member_spots_by_venue_month (Finance's member shares): 0223's body, with the window ending at
--    membership_window_end() instead of canceled_at. Nothing else in it changes.

BEGIN;

-- ── 1. THE RULE ────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.membership_window_end(
  p_status text, p_canceled_at timestamptz,
  p_match_method text, p_ended_at timestamptz, p_cancel_at timestamptz,
  p_cancel_at_period_end boolean, p_current_period_end timestamptz
) RETURNS timestamptz
LANGUAGE sql IMMUTABLE AS $$
  select case
    when p_match_method = 'stripe_metadata' and p_ended_at is not null then p_ended_at   -- MEMBERSHIP_END: stripe ended
    when p_match_method = 'stripe_metadata' and p_cancel_at is not null then p_cancel_at -- MEMBERSHIP_END: stripe scheduled
    when p_match_method = 'stripe_metadata' and p_cancel_at_period_end is true
         and p_current_period_end is not null then p_current_period_end                  -- MEMBERSHIP_END: period end
    when upper(coalesce(p_status, '')) = 'ACTIVE' then null                              -- MEMBERSHIP_END: still active
    else p_canceled_at                                                                   -- MEMBERSHIP_END: fallback
  end
$$;
GRANT EXECUTE ON FUNCTION public.membership_window_end(text, timestamptz, text, timestamptz, timestamptz, boolean, timestamptz)
  TO authenticated, service_role;

-- ── 2. STRIPE'S DATES, READABLE BY ADMINS ONLY ─────────────────────────────────────────────────
-- Column grant: the columns membershipEnd.STRIPE_END_COLUMNS selects, plus user_id. Not
-- stripe_subscription_id, not lookup_error. The table has no Stripe customer id.
-- ROWS (Ryan, 2026-12-17): admins only, keyed on the signed-in email, the same pattern as 0277.
-- City managers are refused (they are never admins under 0256's constraint; the second test says
-- so again here). The E2E service account is not an admin, so it is refused too. Everyone else
-- reading a membership window in the browser (a non-admin on a page using useMatchData) gets no
-- rows, and the loader falls back to MatchDay's status for the end, with a console warning.
-- The service role bypasses RLS; the server routes (Slate Review, partner pages) read through it.
GRANT SELECT (membership_id, user_id, match_method, stripe_status, stripe_ended_at, stripe_cancel_at,
              stripe_cancel_at_period_end, stripe_current_period_end)
  ON public.mdapi_subscription_stripe_end TO authenticated;
DROP POLICY IF EXISTS mdapi_subscription_stripe_end_auth_select ON public.mdapi_subscription_stripe_end;
CREATE POLICY mdapi_subscription_stripe_end_auth_select
  ON public.mdapi_subscription_stripe_end FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.app_users u
    WHERE lower(u.email) = lower(auth.jwt() ->> 'email')
      AND u.is_admin = true
      AND u.is_city_manager IS NOT TRUE));

-- ── 3. MEMBER SPOTS PER VENUE PER MONTH: 0223 with the window ending at the paid period's end ───
CREATE OR REPLACE FUNCTION public.fin_member_spots_by_venue_month(p_from date, p_to date)
RETURNS TABLE (fin_venue_id bigint, city text, month date, member_spots integer)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public AS $$
  select l.fin_venue_id, v.city,
         date_trunc('month', m.start_date at time zone 'UTC')::date as month,  -- start_date is local wall clock stored as UTC
         count(*)::int as member_spots
  from mdapi_matches m
  join mdapi_match_players p on p.match_api_id = m.api_id and p.deleted_at is null
  join fin_venue_fields l on l.mdapi_field_id = m.field_id and l.excluded_from_venue is not true
  join fin_venues v on v.id = l.fin_venue_id
  where m.deleted_at is null
    and m.is_cancelled is not true
    and m.city_identifier in ('ATX','HOU','SATX','DFW','ATL','OKC','STL','ELP')
    and (m.start_date at time zone 'UTC')::date between p_from and p_to
    and p.paid_status = 'FREE'
    and p.user_is_fake_player is not true
    and coalesce(p.user_email, '') !~* '@matchday\.com$'
    and p.is_absent is not true
    and p.canceled_at is null
    and coalesce(p.user_type, '') <> 'GUEST'
    and exists (
      select 1 from paid_member_subscription s
      left join mdapi_subscription_stripe_end e on e.membership_id = s.membership_id
      where s.user_id = p.user_id and s.activation_date is not null
        and s.activation_date <= coalesce(m.start_date_utc, m.start_date)
        and coalesce(
              public.membership_window_end(s.status, s.canceled_at, e.match_method, e.stripe_ended_at,
                                           e.stripe_cancel_at, e.stripe_cancel_at_period_end, e.stripe_current_period_end),
              'infinity'::timestamptz
            ) > coalesce(m.start_date_utc, m.start_date)
    )
  group by 1, 2, 3;
$$;
GRANT EXECUTE ON FUNCTION public.fin_member_spots_by_venue_month(date, date) TO authenticated;

COMMIT;

-- READ-BACK. Expect gil_end = 2027-01-01 05:59:59+00 (Stripe's scheduled end, not Nov 27), and
-- nov_member_spots / dec_member_spots at or above what they were before (a window can only get longer
-- or stay the same, except a CANCELED row Stripe ended earlier than canceled_at, which is rare).
SELECT
  (SELECT public.membership_window_end(s.status, s.canceled_at, e.match_method, e.stripe_ended_at, e.stripe_cancel_at,
                                       e.stripe_cancel_at_period_end, e.stripe_current_period_end)
     FROM public.mdapi_subscriptions s LEFT JOIN public.mdapi_subscription_stripe_end e USING (membership_id)
    WHERE s.membership_id = 43420)                                                               AS gil_end,
  (SELECT sum(member_spots) FROM public.fin_member_spots_by_venue_month('2026-11-01', '2026-11-30')) AS nov_member_spots,
  (SELECT sum(member_spots) FROM public.fin_member_spots_by_venue_month('2026-12-01', '2026-12-31')) AS dec_member_spots;
