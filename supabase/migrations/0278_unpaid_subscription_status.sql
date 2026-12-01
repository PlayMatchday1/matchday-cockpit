-- 0278: STRIPE'S SUBSCRIPTION STATUS ON EACH UNPAID MEMBERSHIP INVOICE (Ryan, 2026-12-01).
--
-- WHY. On Dec 1 2026 Stripe had 102 memberships past_due while every Clubhouse page showed them ACTIVE:
-- mdapi_subscriptions copies MatchDay's status and was frozen by the collapse breaker. The unpaid-invoice
-- sync (lib/stripePeopleSync syncUnpaidInvoices, now every 15 minutes) reads Stripe directly; storing the
-- subscription's status beside each open invoice lets the Members pages show Past due (and "retries ended")
-- from Stripe itself (lib/pastDue.ts). Read from the same invoices.list call (expand data.subscription):
-- no extra Stripe requests. NULL until the sync next reads the row.
--
-- Apply in the Supabase SQL Editor. The last statement returns ONE verdict row.

BEGIN;
ALTER TABLE public.stripe_member_unpaid_invoices
  ADD COLUMN IF NOT EXISTS subscription_status text;  -- Stripe's subscription.status at sync time
COMMIT;

SELECT count(*) FILTER (WHERE column_name = 'subscription_status') = 1 AS column_ok
  FROM information_schema.columns
 WHERE table_schema = 'public' AND table_name = 'stripe_member_unpaid_invoices';
