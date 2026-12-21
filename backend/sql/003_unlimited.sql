-- Master access (2026-12-21, the owner's call): an account that is never
-- counted against the free trial and needs no subscription. Exactly one
-- account holds it — the owner's, so they can demo BreezeFill to doctors
-- without being rate-limited by their own product. Everyone else keeps the
-- three-form trial.
--
-- Set only by hand, with the service key; no route writes this column.
-- Apply after 002_anonymous_trial.sql. Safe to re-run.

alter table public.profiles
  add column if not exists unlimited boolean not null default false;
