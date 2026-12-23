-- The doctor's own details (2026-12-23, the owner's call): asked once, one
-- question at a time, after paying, and copied onto PDF claim forms.
--
-- STILL ABOUT THE DOCTOR, NEVER A PATIENT. Every column describes the person
-- who pays for BreezeFill and signs the form. No note, claim, patient detail
-- or filled form may ever get a column here.
--
-- A table of its own rather than columns on profiles: this row is personal
-- data the doctor may edit or have deleted, and profiles is what sign-in and
-- billing read on every request.
--
-- RLS ON, NO POLICIES, as in 001: only the backend's service key reaches it.
-- Apply after 003_unlimited.sql. Safe to re-run.

create table if not exists public.doctor_details (
  user_id         uuid primary key references auth.users (id) on delete cascade,
  full_name       text not null check (char_length(full_name) between 1 and 120),
  mcr_number      text not null check (char_length(mcr_number) between 1 and 20),
  clinic_name     text not null check (char_length(clinic_name) between 1 and 160),
  clinic_address  text not null check (char_length(clinic_address) between 1 and 300),
  clinic_phone    text not null check (char_length(clinic_phone) between 1 and 40),
  -- The e-signature: a PNG, base64. Null when the doctor skipped it. Put on a
  -- form only by the doctor's own click on that form's signature box.
  signature       text check (char_length(signature) <= 400000),
  updated_at      timestamptz not null default now()
);

alter table public.doctor_details enable row level security;
revoke all on public.doctor_details from anon, authenticated;
