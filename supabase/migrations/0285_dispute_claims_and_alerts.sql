-- 0285: what the cardholder's bank says, kept by us, and the once-only deadline alert.
--
-- Disputes page, Ryan 2026-12-16 (add-on after the review of 189 decided disputes).
--
--   dispute_claims  "Cardholder says they cancelled on": the date and channel from the bank's claim PDF, filled
--                   in by staff when the dispute opens. Kept here because Stripe deletes the bank's documents later.
--                   One row per dispute; a change overwrites it and the change log keeps who changed what.
--   dispute_alerts  One row per dispute per deadline when the "3 days left and not staged" email went out (or
--                   could not). The primary key makes it once only; a dispute that comes back with a new deadline
--                   gets its own row.
--
-- NO POLICIES FOR authenticated: the service role writes and reads both, after authenticateAdmin (claims) or
-- the cron secret (alerts).
--
-- Apply in the Supabase SQL Editor after 0284. Not applied by the app.

create table if not exists dispute_claims (
  dispute_id           text        primary key check (dispute_id ~ '^(dp|du)_[A-Za-z0-9]+$'),
  claimed_cancel_date  date        not null,
  channel              text        not null check (channel in ('app', 'email', 'phone', 'chat', 'website', 'bank', 'unspecified', 'other')),
  note                 text        check (note is null or length(note) <= 500),
  set_by               uuid        not null references app_users(id),
  set_at               timestamptz not null default now()
);
alter table dispute_claims enable row level security;

create table if not exists dispute_alerts (
  dispute_id   text        not null,
  kind         text        not null check (kind in ('due_3_days')),
  due_by       timestamptz not null,
  outcome      text        not null check (outcome in ('sent', 'not_sent_no_provider', 'failed')),
  recipients   integer     not null default 0,
  detail       text,
  created_at   timestamptz not null default now(),
  primary key (dispute_id, kind, due_by)
);
alter table dispute_alerts enable row level security;
