-- Organizer delete with tombstones + broadcast; constant-time key check;
-- tighter rate limits; public RPCs are SECURITY DEFINER; revoke pl_private from API roles.

create table if not exists pl_private.session_tombstones (
  id text primary key check (id ~ '^[a-f0-9]{16}$'),
  name text not null default 'Pickleball Zero' check (char_length(name) <= 60),
  deleted_at timestamptz not null default now()
);
alter table pl_private.session_tombstones enable row level security;
revoke all on table pl_private.session_tombstones from public, anon, authenticated;
drop policy if exists deny_api_roles on pl_private.session_tombstones;
create policy deny_api_roles on pl_private.session_tombstones as restrictive for all to anon, authenticated using (false) with check (false);
create index if not exists session_tombstones_deleted_at_idx on pl_private.session_tombstones (deleted_at);

-- Constant-time compare of two hex hashes (always scans 32 bytes).
create or replace function pl_private.hash_eq(a text, b text) returns boolean
language plpgsql immutable set search_path = '' as $$
declare
  x bytea;
  y bytea;
  d integer := 0;
  i integer;
begin
  if a is null or b is null or a !~ '^[0-9a-f]+$' or b !~ '^[0-9a-f]+$' then
    x := decode(repeat('00', 32), 'hex');
    y := decode(repeat('ff', 32), 'hex');
  else
    x := decode(rpad(a, 64, '0'), 'hex');
    y := decode(rpad(b, 64, '0'), 'hex');
  end if;
  for i in 0..31 loop
    d := d + (get_byte(x, i) # get_byte(y, i));
  end loop;
  return d = 0 and length(coalesce(a, '')) = 64 and length(coalesce(b, '')) = 64;
end $$;
revoke all on function pl_private.hash_eq(text, text) from public, anon, authenticated;

create or replace function pl_private.id_ok(p_id text) returns boolean
language sql immutable set search_path = '' as $$
  select p_id is not null and (
    p_id ~ '^[a-f0-9]{16}$'
    or p_id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
  )
$$;
revoke all on function pl_private.id_ok(text) from public, anon, authenticated;

-- Always hashes the provided key, compares in constant time, and counts failures
-- per client IP and per session+IP. Lockout: 30 bad keys / 10 min per IP, or 10 / 10 min per session+IP.
create or replace function pl_private.admin_ok(p_id text, p_key text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  h text;
  provided text;
  dummy text := encode(extensions.digest(convert_to('pz-dummy-admin-hash-v1', 'UTF8'), 'sha256'), 'hex');
  w timestamptz := to_timestamp(floor(extract(epoch from now()) / 600) * 600);
  n integer;
  n2 integer;
  ok boolean;
  ip text := pl_private.client_ip();
  sid text := case when p_id ~ '^[a-f0-9]{16}$' then p_id else 'invalid' end;
begin
  select hits into n from pl_private.rate_limits where bucket = 'badkey:' || ip and window_start = w;
  select hits into n2 from pl_private.rate_limits where bucket = 'badkey:sess:' || sid || ':' || ip and window_start = w;
  if coalesce(n, 0) >= 30 or coalesce(n2, 0) >= 10 then return false; end if;

  provided := pl_private.key_hash(left(coalesce(p_key, ''), 200));
  if p_id ~ '^[a-f0-9]{16}$' then
    select admin_key_hash into h from pl_private.sessions where id = p_id;
  end if;
  ok := pl_private.hash_eq(provided, coalesce(h, dummy))
        and h is not null
        and p_key is not null
        and length(p_key) >= 16
        and length(p_key) <= 200;
  if ok then return true; end if;

  insert into pl_private.rate_limits as r (bucket, window_start, hits) values ('badkey:' || ip, w, 1)
    on conflict (bucket, window_start) do update set hits = r.hits + 1;
  insert into pl_private.rate_limits as r (bucket, window_start, hits) values ('badkey:sess:' || sid || ':' || ip, w, 1)
    on conflict (bucket, window_start) do update set hits = r.hits + 1;
  return false;
end $$;
revoke all on function pl_private.admin_ok(text, text) from public, anon, authenticated;

create or replace function pl_private.get_session(p_id text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare s pl_private.sessions; v_name text;
begin
  if p_id is null or p_id !~ '^[a-f0-9]{16}$' then return null; end if;
  select * into s from pl_private.sessions where id = p_id;
  if found then
    return jsonb_build_object('id', s.id, 'name', s.name, 'version', s.version,
      'updated', (extract(epoch from s.updated_at) * 1000)::bigint,
      'serverTime', (extract(epoch from now()) * 1000)::bigint, 'state', s.state);
  end if;
  select name into v_name from pl_private.session_tombstones where id = p_id;
  if found then
    return jsonb_build_object('id', p_id, 'name', v_name, 'deleted', true);
  end if;
  return null;
end $$;
revoke all on function pl_private.get_session(text) from public, anon, authenticated;

create or replace function pl_private.delete_session(p_id text, p_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_name text;
begin
  if not pl_private.id_ok(p_id) then
    return jsonb_build_object('error', 'Bad session id.', 'status', 400);
  end if;
  perform pl_private.rate('delete:' || pl_private.client_ip(), 20, 3600);
  perform pl_private.rate('delete:sess:' || p_id, 15, 3600);
  if not pl_private.admin_ok(p_id, p_key) then
    return jsonb_build_object('error', 'Organizer link required for that.', 'status', 403);
  end if;
  select name into v_name from pl_private.sessions where id = p_id;
  if v_name is null then
    return jsonb_build_object('error', 'Session not found', 'status', 404);
  end if;
  insert into pl_private.session_tombstones (id, name, deleted_at) values (p_id, v_name, now())
    on conflict (id) do update set name = excluded.name, deleted_at = now();
  begin
    perform realtime.send(jsonb_build_object('v', 0, 'deleted', true), 'v', 'pl:' || p_id, false);
  exception when others then null;
  end;
  delete from pl_private.sessions where id = p_id;
  if random() < 0.05 then
    delete from pl_private.sessions where updated_at < now() - interval '120 days';
    delete from pl_private.session_tombstones where deleted_at < now() - interval '14 days';
  end if;
  return jsonb_build_object('ok', true, 'deleted', true);
end $$;
revoke all on function pl_private.delete_session(text, text) from public, anon, authenticated;

-- Public RPCs: SECURITY DEFINER so API roles need no access to pl_private.
create or replace function public.pl_create_session(p_name text default null, p_state jsonb default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.create_session(p_name, p_state);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;

create or replace function public.pl_get_session(p_id text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin return pl_private.get_session(p_id);
end $$;

create or replace function public.pl_check_key(p_id text, p_key text) returns boolean
language plpgsql security definer set search_path = '' as $$
begin return pl_private.check_key(p_id, p_key);
end $$;

create or replace function public.pl_admin_save(p_id text, p_key text, p_expected_version integer, p_state jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.admin_save(p_id, p_key, p_expected_version, p_state);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;

create or replace function public.pl_admin_undo(p_id text, p_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.admin_undo(p_id, p_key);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;

create or replace function public.pl_delete_session(p_id text, p_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.delete_session(p_id, p_key);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;

create or replace function public.pl_submit_score(p_id text, p_match_id text, p_s1 integer default null, p_s2 integer default null,
  p_scores integer[] default null, p_capped boolean default false, p_by text default null, p_base_at bigint default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.submit_score(p_id, p_match_id, p_s1, p_s2, p_scores, p_capped, p_by, p_base_at);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;

create or replace function public.pl_submit_series(p_id text, p_match_id text, p_games jsonb, p_by text default null, p_base_at bigint default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.submit_series(p_id, p_match_id, p_games, p_by, p_base_at);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;

revoke all on function public.pl_create_session(text, jsonb), public.pl_get_session(text), public.pl_check_key(text, text),
  public.pl_admin_save(text, text, integer, jsonb), public.pl_admin_undo(text, text), public.pl_delete_session(text, text),
  public.pl_submit_score(text, text, integer, integer, integer[], boolean, text, bigint),
  public.pl_submit_series(text, text, jsonb, text, bigint) from public;
grant execute on function public.pl_create_session(text, jsonb), public.pl_get_session(text), public.pl_check_key(text, text),
  public.pl_admin_save(text, text, integer, jsonb), public.pl_admin_undo(text, text), public.pl_delete_session(text, text),
  public.pl_submit_score(text, text, integer, integer, integer[], boolean, text, bigint),
  public.pl_submit_series(text, text, jsonb, text, bigint) to anon, authenticated;

-- API roles must not reach the private schema or its functions/tables.
revoke all on all functions in schema pl_private from public, anon, authenticated;
revoke all on all tables in schema pl_private from public, anon, authenticated;
revoke all on schema pl_private from public, anon, authenticated;
alter default privileges in schema pl_private revoke execute on functions from public, anon, authenticated;
alter default privileges in schema pl_private revoke all on tables from public, anon, authenticated;
