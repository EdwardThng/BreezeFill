-- The anonymous free trial (2026-12-21, the owner's call): no sign-up, no
-- download. A visitor tries the whole product from the landing page and is
-- limited to TRIAL_FORM_LIMIT forms per network, counted by an HMAC of the IP
-- (never the IP itself). An account exists only after paying.
--
-- A row with user_id NULL is an anonymous use. Still nothing about a patient:
-- the row is (keyed IP hash, kind, time) and no more.
--
-- Apply after 001_accounts.sql. Safe to re-run.

alter table public.trial_uses alter column user_id drop not null;

create index if not exists trial_uses_anon_idx
  on public.trial_uses (ip_hash, kind) where user_id is null;

-- Spend one anonymous use, or refuse. No time window: the limit is a hard
-- three per network, not three per month.
create or replace function public.claim_anon_trial_use(
  p_ip_hash text,
  p_kind text,
  p_limit int
)
returns table (ok boolean, used int)
language plpgsql
security definer
set search_path = public
as $$
declare
  n int;
begin
  perform pg_advisory_xact_lock(hashtext('trial-anon:' || p_ip_hash));
  select count(*) into n
    from trial_uses where user_id is null and ip_hash = p_ip_hash and kind = p_kind;
  if n >= p_limit then
    return query select false, n;
    return;
  end if;
  insert into trial_uses (user_id, ip_hash, kind) values (null, p_ip_hash, p_kind);
  return query select true, n + 1;
end;
$$;

-- Give back the most recent anonymous use, when the model call it paid for
-- failed: a form that errored has not been tried.
create or replace function public.release_anon_trial_use(p_ip_hash text, p_kind text)
returns void
language sql
security definer
set search_path = public
as $$
  delete from trial_uses
   where id = (
     select id from trial_uses
      where user_id is null and ip_hash = p_ip_hash and kind = p_kind
      order by created_at desc
      limit 1
   );
$$;

revoke all on function public.claim_anon_trial_use(text, text, int) from public, anon, authenticated;
revoke all on function public.release_anon_trial_use(text, text) from public, anon, authenticated;
grant execute on function public.claim_anon_trial_use(text, text, int) to service_role;
grant execute on function public.release_anon_trial_use(text, text) to service_role;
