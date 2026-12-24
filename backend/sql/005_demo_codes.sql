-- Demo codes (2026-12-24, the owner's call): they replace the public free
-- trial. The owner hands a doctor a code; the code opens BreezeFill on the
-- website with no account and no payment, for 30 days and 100 forms.
--
-- About a doctor, never a patient: who the code was given to, when it runs
-- out, and how many forms it has filled. No note, claim or form comes here.
--
-- Apply after 004_doctor_details.sql, in the Supabase SQL editor. Safe to
-- re-run. Then, in the same editor:
--
--   select new_demo_code('Dr Tan, Bedok');              -- makes and shows a code
--   select * from demo_codes order by created_at desc;  -- who has used what
--   update demo_codes set active = false where code = '7K4M-Q2XP';  -- switch off

create table if not exists public.demo_codes (
  code       text primary key check (code ~ '^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$'),
  label      text not null check (length(trim(label)) between 1 and 120),
  active     boolean not null default true,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '30 days',
  forms      int not null default 0,  -- forms filled; the limit is DEMO_FORM_LIMIT
  uploads    int not null default 0,  -- new blank forms read by the model
  last_used  timestamptz
);

-- RLS on with no policies: only the service key reaches it.
alter table public.demo_codes enable row level security;
revoke all on public.demo_codes from anon, authenticated;
grant select, insert, update, delete on public.demo_codes to service_role;

-- Eight characters from 32, leaving out 0, 1, I and O, which are misread on
-- paper. The bytes are gen_random_uuid()'s random ones (6 and 8 are not).
create or replace function public.new_demo_code(p_label text)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_alphabet constant text := '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  v_bytes bytea := uuid_send(gen_random_uuid());
  v_code text := '';
  v_at int;
begin
  foreach v_at in array array[0, 1, 2, 3, 4, 5, 10, 11] loop
    v_code := v_code || substr(v_alphabet, get_byte(v_bytes, v_at) % 32 + 1, 1);
  end loop;
  v_code := substr(v_code, 1, 4) || '-' || substr(v_code, 5, 4);
  insert into demo_codes (code, label) values (v_code, trim(p_label));
  return v_code;
end;
$$;

-- Whether a code works and, with p_spend, one use taken from it. The row lock
-- is what stops two requests at once both taking the last form.
create or replace function public.use_demo_code(
  p_code text, p_kind text, p_limit int, p_spend boolean
)
returns table (ok boolean, reason text)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row demo_codes%rowtype;
begin
  if p_kind not in ('map', 'upload') then
    raise exception 'unknown kind';
  end if;

  select * into v_row from demo_codes d where d.code = p_code for update;
  if not found then
    return query select false, 'unknown'; return;
  end if;
  if not v_row.active then
    return query select false, 'off'; return;
  end if;
  if v_row.expires_at <= now() then
    return query select false, 'expired'; return;
  end if;
  if (case p_kind when 'map' then v_row.forms else v_row.uploads end) >= p_limit then
    return query select false, 'used'; return;
  end if;

  if p_spend then
    update demo_codes d
       set forms     = d.forms + (p_kind = 'map')::int,
           uploads   = d.uploads + (p_kind = 'upload')::int,
           last_used = now()
     where d.code = p_code;
  end if;
  return query select true, null::text;
end;
$$;

-- Give one back when the form could not be mapped or read.
create or replace function public.release_demo_code(p_code text, p_kind text)
returns void
language sql
security definer
set search_path = public
as $$
  update demo_codes d
     set forms   = greatest(0, d.forms - (p_kind = 'map')::int),
         uploads = greatest(0, d.uploads - (p_kind = 'upload')::int)
   where d.code = p_code;
$$;

revoke all on function public.new_demo_code(text) from public, anon, authenticated;
revoke all on function public.use_demo_code(text, text, int, boolean) from public, anon, authenticated;
revoke all on function public.release_demo_code(text, text) from public, anon, authenticated;
grant execute on function public.new_demo_code(text) to service_role;
grant execute on function public.use_demo_code(text, text, int, boolean) to service_role;
grant execute on function public.release_demo_code(text, text) to service_role;
