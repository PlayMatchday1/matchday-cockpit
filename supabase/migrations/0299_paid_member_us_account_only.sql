-- 0299: A PAID MEMBER IN THE DATA ROOM AND PLAYER FINDER IS A US-ACCOUNT MEMBER (Ryan, 2027-01-02).
--
-- APPLIED by Ryan on 2027-01-02: 2,746 rows before and after, security_invoker still on (Ryan's result). Read back
-- the same day: 2,746 rows, none from Warsaw, same column order as mdapi_subscriptions, 192 members in each list.
-- Ryan checked the live definition against this file the same day: it matches.
-- 0235's definition with one condition added at the end:
-- a city on its own Stripe account (raw.cityStripeAccountId, stamped by the subscriptions sync; lib/cityAccount)
-- is left out. A row without the stamp is US, except Warsaw.
-- Counted read-only on 2027-01-02: 2,746 rows before, 2,746 with the new condition.

BEGIN;
CREATE OR REPLACE VIEW public.paid_member_subscription
WITH (security_invoker = true) AS
SELECT s.*
FROM public.mdapi_subscriptions s
WHERE s.price IS NOT NULL
  AND s.price * 100 >= 501
  AND COALESCE(s.member_email, '') !~* '@matchday\.|@playmatchday\.'
  AND upper(COALESCE(s.status, '')) NOT LIKE 'INCOMPLETE%'
  AND COALESCE(s.raw->>'cityStripeAccountId',
               CASE WHEN s.city_identifier = 'WAW' THEN '2' ELSE '1' END) = '1';
COMMIT;
SELECT public.refresh_player_finder_views();
