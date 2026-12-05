-- Private server-only state used for SIDAKSA snapshots, mappings, reviews and audit.
-- Google Sheets remains the read-only operational source of truth.
create table if not exists public.sidaksa_private_state (
  object_key text primary key check (length(object_key) between 1 and 500),
  value text not null,
  etag uuid not null default gen_random_uuid(),
  updated_at timestamptz not null default now(),
  constraint sidaksa_private_state_value_size check (octet_length(value) <= 25165824)
);

alter table public.sidaksa_private_state enable row level security;
revoke all on table public.sidaksa_private_state from anon, authenticated;
grant select, insert, update, delete on table public.sidaksa_private_state to service_role;

create or replace function public.sidaksa_private_state_cas(
  p_key text,
  p_value text,
  p_expected_etag uuid default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  next_etag uuid := gen_random_uuid();
  affected integer;
begin
  if p_key is null or length(p_key) < 1 or length(p_key) > 500
     or p_value is null or octet_length(p_value) > 25165824 then
    raise exception 'invalid state payload' using errcode = '22023';
  end if;

  if p_expected_etag is null then
    insert into public.sidaksa_private_state(object_key, value, etag, updated_at)
    values (p_key, p_value, next_etag, now())
    on conflict (object_key) do nothing;
  else
    update public.sidaksa_private_state
       set value = p_value, etag = next_etag, updated_at = now()
     where object_key = p_key and etag = p_expected_etag;
  end if;

  get diagnostics affected = row_count;
  if affected = 0 then return jsonb_build_object('updated', false); end if;
  return jsonb_build_object('updated', true, 'etag', next_etag);
end;
$$;

revoke all on function public.sidaksa_private_state_cas(text, text, uuid) from public, anon, authenticated;
grant execute on function public.sidaksa_private_state_cas(text, text, uuid) to service_role;
