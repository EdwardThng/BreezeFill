-- Accounts and the free trial. Applied once to the Supabase project
-- (Singapore, sin1) in the SQL editor or with `psql "$POSTGRES_URL" -f`.
--
-- WHAT THIS DATABASE HOLDS IS ABOUT DOCTORS, NEVER PATIENTS. No note, no
-- claim, no demographic, no filled form has a column here, and none may be
-- added: privacy.html promises that nothing about a patient is retained, and
-- that promise is the one that survives accounts. See
-- docs/decisions/system-design-open.md (2026-12-19).
--
-- RLS ON, NO POLICIES, on every table. Supabase exposes Postgres to browsers
-- through PostgREST with the anon key, and a table with RLS off is readable by
-- anyone holding that key. Only the backend's service-role key (which bypasses
-- RLS) touches these, and the browser never talks to PostgREST at all.

create table if not exists public.profiles (
  user_id          uuid primary key references auth.users (id) on delete cascade,
  -- Lower-case, 3-32 of a-z 0-9 . _ -. Checked here as well as in the API so
  -- a second writer cannot store a username the login page cannot match.
  username         text not null unique check (username ~ '^[a-z0-9._-]{3,32}$'),
  -- The Stripe subscription this account paid for. Unique: one subscription,
  -- one account (owner's call, 2026-12-19). Null for a trial-only user, who has
  -- an auth user but no profile until they pay.
  subscription_id  text unique,
  created_at       timestamptz not null default now()
);

-- One row per trial form used. Rows rather than a counter so the IP cap can be
-- counted over a window, and so a use can be released if the model call it paid
-- for fails.
create table if not exists public.trial_uses (
  id          bigint generated always as identity primary key,
  user_id     uuid not null references auth.users (id) on delete cascade,
  -- HMAC-SHA256 of the client IP with a server secret. Never the raw IP: the
  -- cap needs equality, not the address.
  ip_hash     text not null,
  -- 'map' is a form filled (the thing the three-form limit counts); 'upload'
  -- is a blank form read, which costs model calls and is capped separately so
  -- the trial cannot be used as a free form reader.
  kind        text not null check (kind in ('map', 'upload')),
  created_at  timestamptz not null default now()
);

create index if not exists trial_uses_user_idx on public.trial_uses (user_id, kind);
create index if not exists trial_uses_ip_idx on public.trial_uses (ip_hash, kind, created_at);

alter table public.profiles enable row level security;
alter table public.trial_uses enable row level security;
revoke all on public.profiles from anon, authenticated;
revoke all on public.trial_uses from anon, authenticated;

-- Count and claim in one transaction, under a lock per user and per IP, so two
-- requests racing on the third form cannot both see "two used" and both pass.
-- The limits are passed in by the backend (backend/accounts.py holds them as
-- constants with tests); this function only makes the check atomic.
create or replace function public.claim_trial_use(
  p_user uuid,
  p_ip_hash text,
  p_kind text,
  p_user_limit int,
  p_ip_limit int,
  p_ip_window_days int
)
returns table (ok boolean, used int, reason text)
language plpgsql
security definer
set search_path = public
as $$
declare
  n_user int;
  n_ip int;
begin
  perform pg_advisory_xact_lock(hashtext('trial-user:' || p_user::text));
  perform pg_advisory_xact_lock(hashtext('trial-ip:' || p_ip_hash));

  select count(*) into n_user
    from trial_uses where user_id = p_user and kind = p_kind;
  if n_user >= p_user_limit then
    return query select false, n_user, 'user'::text;
    return;
  end if;

  select count(*) into n_ip
    from trial_uses
   where ip_hash = p_ip_hash and kind = p_kind
     and created_at > now() - make_interval(days => p_ip_window_days);
  if n_ip >= p_ip_limit then
    return query select false, n_user, 'ip'::text;
    return;
  end if;

  insert into trial_uses (user_id, ip_hash, kind) values (p_user, p_ip_hash, p_kind);
  return query select true, n_user + 1, null::text;
end;
$$;

-- Give back the most recent use, when the model call it paid for failed. A
-- doctor whose third form errored has not had their third form.
create or replace function public.release_trial_use(p_user uuid, p_kind text)
returns void
language sql
security definer
set search_path = public
as $$
  delete from trial_uses
   where id = (select id from trial_uses
                where user_id = p_user and kind = p_kind
                order by created_at desc limit 1);
$$;

-- The auth user behind an email, or null. A doctor who tried BreezeFill and
-- then pays with the same address already has an auth user (the trial made
-- one); creating the paid account must adopt it rather than fail on "email
-- exists". auth.users is not exposed through PostgREST, hence a function.
create or replace function public.user_id_for_email(p_email text)
returns uuid
language sql
stable
security definer
set search_path = public, auth
as $$
  select id from auth.users where lower(email) = lower(p_email) limit 1;
$$;

revoke execute on function public.user_id_for_email(text) from public, anon, authenticated;
grant execute on function public.user_id_for_email(text) to service_role;

revoke execute on function public.claim_trial_use(uuid, text, text, int, int, int) from public, anon, authenticated;
revoke execute on function public.release_trial_use(uuid, text) from public, anon, authenticated;
grant execute on function public.claim_trial_use(uuid, text, text, int, int, int) to service_role;
grant execute on function public.release_trial_use(uuid, text) to service_role;
