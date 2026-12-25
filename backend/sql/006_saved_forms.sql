-- Saved forms (2026-12-24, the owner's call): a doctor can close BreezeFill
-- halfway and carry on from any computer, and can open every form they have
-- finished until they delete it.
--
-- THIS IS THE ONE PLACE PATIENT DATA IS KEPT, and it is only ever ciphertext.
-- `summary`, `body` and every object in the bucket are encrypted in the
-- doctor's browser (frontend/src/savedForms.ts) before they are sent. The key
-- is derived from FORMFILL_FORMS_SECRET, which lives in Vercel and must never
-- be written here: a copy of this database alone must stay unreadable. What
-- is readable is who saved a form, when, and whether it is finished.
--
-- Never add a readable column about a patient, a note or a claim.
--
-- RLS ON, NO POLICIES, as in 001: only the backend's service key reaches it.
-- Apply after 005_demo_codes.sql. Safe to re-run.
--
-- DELETING AN ACCOUNT: the rows go with the auth user, the files do not. First
-- delete the folder named after the user's id in the `saved-forms` bucket.

create table if not exists public.saved_forms (
  user_id     uuid not null references auth.users (id) on delete cascade,
  -- Made in the browser, so the key includes the user: one account can never
  -- write over another's form by naming its id.
  id          uuid not null,
  status      text not null check (status in ('draft', 'done')),
  -- Goes up by one on every save. A save names the version it started from, so
  -- a tab left open elsewhere cannot write over newer work.
  version     integer not null default 1,
  summary     text not null check (char_length(summary) <= 20000),
  body        text not null check (char_length(body) <= 3500000),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  primary key (user_id, id)
);

create index if not exists saved_forms_recent
  on public.saved_forms (user_id, updated_at desc, id);

alter table public.saved_forms enable row level security;
revoke all on public.saved_forms from anon, authenticated;

-- The PDFs, encrypted, as <user id>/<form id>/<file>. Private: no public URL,
-- and no policy that would let a browser key read it.
insert into storage.buckets (id, name, public, file_size_limit)
values ('saved-forms', 'saved-forms', false, 4000000)
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit;
