-- 0284: dispute evidence files + the private dispute-evidence bucket.
--
-- Disputes page, Ryan 2026-12-16. Two kinds of file, both private:
--
--   dispute_app_screens  The app screen library: one image of the signup charge sheet and one of the
--                        cancel sheet per terms_version (and, optionally, an app version range). Every
--                        dispute whose signup terms row carries that terms_version (and whose app version
--                        falls in the range) uses them. A screen is NEVER borrowed from another version:
--                        no match means the checklist says no screen is on file.
--   dispute_uploads      Files staff drop or paste onto one dispute: the Stripe evidence field each one
--                        goes in, a caption and an order.
--
-- Soft remove on both (removed_at / removed_by); the object stays in the bucket so a mistaken remove can
-- be recovered by hand.
--
-- NO POLICIES FOR authenticated, on the tables or on the bucket. Every read and write goes through
-- /api/admin/disputes/... with the service role after authenticateAdmin. Files open through a signed URL
-- minted per click; the bucket is never public.
--
-- storage_path:
--   screens/{kind}/{uuid}/{sanitized name}
--   uploads/{dispute id}/{uuid}/{sanitized name}
--   packets/{dispute id}/{uuid}.pdf        (the "Download packet (PDF)" output; no row)
--
-- Apply in the Supabase SQL Editor. Not applied by the app.

create table if not exists dispute_app_screens (
  id             uuid        primary key default gen_random_uuid(),
  kind           text        not null check (kind in ('signup', 'cancel')),
  terms_version  text        not null check (length(terms_version) between 1 and 40),
  app_min        text        check (app_min is null or app_min ~ '^[0-9]+(\.[0-9]+){0,3}$'),
  app_max        text        check (app_max is null or app_max ~ '^[0-9]+(\.[0-9]+){0,3}$'),
  storage_path   text        not null unique,
  file_name      text        not null check (length(file_name) between 1 and 200),
  content_type   text        not null check (content_type in ('image/png', 'image/jpeg')),
  size_bytes     bigint      not null check (size_bytes > 0 and size_bytes <= 20971520),
  uploaded_by    uuid        not null references app_users(id),
  uploaded_at    timestamptz not null default now(),
  removed_by     uuid        references app_users(id),
  removed_at     timestamptz,
  check ((removed_at is null) = (removed_by is null))
);

create index if not exists dispute_app_screens_kind_idx on dispute_app_screens (kind, terms_version);
alter table dispute_app_screens enable row level security;

create table if not exists dispute_uploads (
  id              uuid        primary key default gen_random_uuid(),
  dispute_id      text        not null check (dispute_id ~ '^(dp|du)_[A-Za-z0-9]+$'),
  evidence_field  text        not null check (evidence_field in (
                    'customer_signature', 'cancellation_policy', 'service_documentation', 'customer_communication',
                    'receipt', 'refund_policy', 'uncategorized_file')),
  caption         text        check (caption is null or length(caption) <= 300),
  position        integer     not null default 0,
  storage_path    text        not null unique,
  file_name       text        not null check (length(file_name) between 1 and 200),
  content_type    text        not null check (content_type in ('image/png', 'image/jpeg', 'application/pdf')),
  size_bytes      bigint      not null check (size_bytes > 0 and size_bytes <= 20971520),
  uploaded_by     uuid        not null references app_users(id),
  uploaded_at     timestamptz not null default now(),
  removed_by      uuid        references app_users(id),
  removed_at      timestamptz,
  check ((removed_at is null) = (removed_by is null))
);

create index if not exists dispute_uploads_dispute_idx on dispute_uploads (dispute_id, position);
alter table dispute_uploads enable row level security;
-- (no policies on either table: service role only)

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('dispute-evidence', 'dispute-evidence', false, 20971520, array['application/pdf', 'image/jpeg', 'image/png'])
on conflict (id) do nothing;
