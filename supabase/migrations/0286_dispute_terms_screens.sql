-- 0286: the app screen library also holds the Membership Terms pages (Ryan, 2026-12-16).
--
-- dispute_app_screens.kind gains 'terms': the Terms page the signup sheet links to, one or more images per
-- terms_version (top of the page, the CANCELATION section). They go in the Stripe field cancellation_policy.
-- Members who signed up before 1.90 (no terms_version recorded) get the 2026-11 Terms pages, because those
-- builds showed the same Terms text; the caption says so.
--
-- Apply in the Supabase SQL Editor. Safe to run twice.

alter table dispute_app_screens drop constraint if exists dispute_app_screens_kind_check;
alter table dispute_app_screens add constraint dispute_app_screens_kind_check check (kind in ('signup', 'cancel', 'terms'));
