-- 0282: venue_owners, who on our team owns the relationship with each field.
--
-- Field Ops > Owner column, Ryan 2026-12-10. One row per field that has an owner; a field with no
-- row is Unassigned. Choosing Unassigned deletes the row.
--
-- A SEPARATE TABLE, NOT A fin_venues COLUMN. fin_venues is updated from the browser under its
-- admin RLS policy, so a column there could be changed without a Change Log entry. This table has
-- NO POLICIES for authenticated: every read and write goes through /api/field-ops/owners with the
-- service role, after the Field Ops gate, and every assign / change / clear writes one change_log
-- row under "Field Ops · owner".
--
-- WHEN A STAFF MEMBER IS REMOVED. Removing someone from Clubhouse deletes their app_users row
-- (/api/admin/users/delete). on delete cascade drops their ownerships with it, so their fields
-- show Unassigned (and count in Needs a look) instead of blocking the removal. That cascade is
-- the one change to this table that does not write a change_log row.
--
-- assigned_by is who made the current assignment; set null if that person is later removed.
--
-- Apply in the Supabase SQL Editor. Not applied by the app.

create table if not exists venue_owners (
  venue_id       bigint      primary key references fin_venues(id) on delete cascade,
  owner_user_id  uuid        not null references app_users(id) on delete cascade,
  assigned_by    uuid        references app_users(id) on delete set null,
  assigned_at    timestamptz not null default now()
);

create index if not exists venue_owners_owner_idx on venue_owners (owner_user_id);

alter table venue_owners enable row level security;
-- (no policies: service role only)
