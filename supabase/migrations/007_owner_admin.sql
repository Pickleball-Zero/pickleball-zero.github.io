-- Owner-only admin API. No key, hash or salt lives in this file: the hash is set by a separate one-off statement.
-- 1) client_ip: trust Cloudflare's header (cannot be spoofed by callers), else the LAST x-forwarded-for hop.
--    (The old version used the FIRST hop, which a caller could set to any value to dodge per-IP limits.)

create or replace function pl_private.client_ip() returns text
language sql stable set search_path = '' as $$
  with h as (select coalesce(nullif(current_setting('request.headers', true), ''), '{}')::json as j)
  select coalesce(
    nullif(btrim(h.j ->> 'cf-connecting-ip'), ''),
    nullif(btrim((regexp_split_to_array(coalesce(h.j ->> 'x-forwarded-for', ''), '\s*,\s*'))[
      array_length(regexp_split_to_array(coalesce(h.j ->> 'x-forwarded-for', ''), '\s*,\s*'), 1)]), ''),
    'unknown') from h
$$;
revoke all on function pl_private.client_ip() from public, anon, authenticated;

-- 2) the owner secret: one row, readable by no API role
create table if not exists pl_private.owner_secret (
  id boolean primary key default true check (id),
  key_hash text not null,
  updated_at timestamptz not null default now()
);
alter table pl_private.owner_secret enable row level security;
revoke all on table pl_private.owner_secret from public, anon, authenticated;
drop policy if exists deny_api_roles on pl_private.owner_secret;
create policy deny_api_roles on pl_private.owner_secret as restrictive for all to anon, authenticated using (false) with check (false);

-- constant-time text equality (compares fixed-length digests, always 32 steps)
create or replace function pl_private.ct_eq(a text, b text) returns boolean
language plpgsql immutable set search_path = '' as $$
declare x bytea := extensions.digest(convert_to(coalesce(a, ''), 'UTF8'), 'sha256');
        y bytea := extensions.digest(convert_to(coalesce(b, ''), 'UTF8'), 'sha256');
        d integer := 0; i integer;
begin
  for i in 0..31 loop d := d + (get_byte(x, i) # get_byte(y, i)); end loop;
  return d = 0;
end $$;
revoke all on function pl_private.ct_eq(text, text) from public, anon, authenticated;

-- 3) owner key check. Never raises (so failed-attempt counters commit). Returns: 0 ok, 1 wrong key, 2 locked out.
--    Limits: 5 wrong keys per client IP per 15 minutes; 40 wrong keys across all clients per 15 minutes
--    (global backoff: while tripped, every client is refused until the window rolls over); 600 calls per IP per hour.
--    Lockout is checked BEFORE the slow hash so floods cannot burn CPU.
create or replace function pl_private.owner_ok(p_key text) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  w timestamptz := to_timestamp(floor(extract(epoch from now()) / 900) * 900);
  wh timestamptz := to_timestamp(floor(extract(epoch from now()) / 3600) * 3600);
  ip text := pl_private.client_ip();
  n_ip integer; n_all integer; n_calls integer;
  h text; ok boolean := false;
  dummy constant text := '$2a$12$abcdefghijklmnopqrstuuYb3q0x6Xy1m0m8cKq4q0q0q0q0q0q0q';
begin
  select hits into n_ip from pl_private.rate_limits where bucket = 'owner:bad:' || ip and window_start = w;
  select hits into n_all from pl_private.rate_limits where bucket = 'owner:bad:all' and window_start = w;
  if coalesce(n_ip, 0) >= 5 or coalesce(n_all, 0) >= 40 then return 2; end if;
  insert into pl_private.rate_limits as r (bucket, window_start, hits) values ('owner:calls:' || ip, wh, 1)
    on conflict (bucket, window_start) do update set hits = r.hits + 1 returning hits into n_calls;
  if n_calls > 600 then return 2; end if;

  select key_hash into h from pl_private.owner_secret where id;
  if p_key is not null and length(p_key) between 1 and 200 and h is not null then
    ok := pl_private.ct_eq(extensions.crypt(p_key, h), h);
  else
    perform extensions.crypt(left(coalesce(p_key, ''), 200), dummy);   -- keep timing similar
  end if;
  if ok then return 0; end if;
  insert into pl_private.rate_limits as r (bucket, window_start, hits) values ('owner:bad:' || ip, w, 1)
    on conflict (bucket, window_start) do update set hits = r.hits + 1;
  insert into pl_private.rate_limits as r (bucket, window_start, hits) values ('owner:bad:all', w, 1)
    on conflict (bucket, window_start) do update set hits = r.hits + 1;
  return 1;
end $$;
revoke all on function pl_private.owner_ok(text) from public, anon, authenticated;

create or replace function pl_private.owner_denied(c integer) returns jsonb
language sql immutable set search_path = '' as $$
  select case when c = 2 then jsonb_build_object('error', 'Too many attempts. Try again later.', 'status', 429)
              else jsonb_build_object('error', 'Not allowed.', 'status', 403) end
$$;
revoke all on function pl_private.owner_denied(integer) from public, anon, authenticated;

-- 4) owner RPCs (public wrappers are the only API surface)
create or replace function public.pl_owner_list_sessions(
  p_key text, p_limit integer default 25, p_offset integer default 0,
  p_sort text default 'created', p_dir text default 'desc',
  p_search text default null, p_status text default 'all') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c integer; v_limit integer; v_off integer; v_q text; v_total integer; v_rows jsonb;
        v_sort text := case when p_sort in ('created', 'updated', 'name', 'status', 'players', 'rounds') then p_sort else 'created' end;
        v_desc boolean := lower(coalesce(p_dir, 'desc')) <> 'asc';
begin
  c := pl_private.owner_ok(p_key);
  if c <> 0 then return pl_private.owner_denied(c); end if;
  v_limit := least(greatest(coalesce(p_limit, 25), 1), 100);
  v_off := greatest(coalesce(p_offset, 0), 0);
  v_q := lower(left(coalesce(p_search, ''), 60));
  with base as (
    select s.id, s.name, s.created_at, s.updated_at, s.version,
           coalesce((s.state ->> 'ended') in ('true', 't'), false) as ended,
           jsonb_array_length(s.state -> 'players') as players,
           jsonb_array_length(s.state -> 'rounds') as rounds
      from pl_private.sessions s
     where (v_q = '' or strpos(lower(s.name), v_q) > 0 or strpos(s.id, v_q) > 0)
       and (p_status is null or p_status = 'all'
            or (p_status = 'ended' and coalesce((s.state ->> 'ended') in ('true', 't'), false))
            or (p_status = 'open' and not coalesce((s.state ->> 'ended') in ('true', 't'), false)))
  ), paged as (
    select * from base order by
      case when v_sort = 'name' and not v_desc then lower(name) end asc,
      case when v_sort = 'name' and v_desc then lower(name) end desc,
      case when v_sort = 'status' and not v_desc then ended::int end asc,
      case when v_sort = 'status' and v_desc then ended::int end desc,
      case when v_sort = 'players' and not v_desc then players end asc,
      case when v_sort = 'players' and v_desc then players end desc,
      case when v_sort = 'rounds' and not v_desc then rounds end asc,
      case when v_sort = 'rounds' and v_desc then rounds end desc,
      case when v_sort = 'updated' and not v_desc then updated_at end asc,
      case when v_sort = 'updated' and v_desc then updated_at end desc,
      case when v_sort = 'created' and not v_desc then created_at end asc,
      case when v_sort = 'created' and v_desc then created_at end desc,
      id
    limit v_limit offset v_off
  )
  select (select count(*) from base)::integer,
         coalesce(jsonb_agg(jsonb_build_object(
           'id', p.id, 'name', p.name,
           'created', (extract(epoch from p.created_at) * 1000)::bigint,
           'updated', (extract(epoch from p.updated_at) * 1000)::bigint,
           'lastActivity', (extract(epoch from p.updated_at) * 1000)::bigint,
           'status', case when p.ended then 'ended' else 'open' end,
           'players', p.players, 'rounds', p.rounds, 'version', p.version,
           'games', (select count(*) from pl_private.sessions s2,
                       jsonb_array_elements(s2.state -> 'rounds') r, jsonb_array_elements(r -> 'matches') m
                      where s2.id = p.id and m ->> 'status' = 'final')
         ) order by p.ord), '[]'::jsonb)
    into v_total, v_rows
    from (select paged.*, row_number() over () as ord from paged) p;
  return jsonb_build_object('total', v_total, 'limit', v_limit, 'offset', v_off, 'rows', v_rows,
                            'serverTime', (extract(epoch from now()) * 1000)::bigint);
end $$;

create or replace function public.pl_owner_get_session(p_key text, p_id text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c integer; s pl_private.sessions;
begin
  c := pl_private.owner_ok(p_key);
  if c <> 0 then return pl_private.owner_denied(c); end if;
  if p_id is null or p_id !~ '^[a-f0-9]{16}$' then return jsonb_build_object('error', 'Bad session id.', 'status', 400); end if;
  select * into s from pl_private.sessions where id = p_id;
  if not found then return jsonb_build_object('error', 'Session not found', 'status', 404); end if;
  return jsonb_build_object('id', s.id, 'name', s.name, 'version', s.version,
    'created', (extract(epoch from s.created_at) * 1000)::bigint,
    'updated', (extract(epoch from s.updated_at) * 1000)::bigint,
    'serverTime', (extract(epoch from now()) * 1000)::bigint,
    'state', s.state - 'adminKey');
end $$;

create or replace function public.pl_owner_delete_session(p_key text, p_id text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c integer; v_name text;
begin
  c := pl_private.owner_ok(p_key);
  if c <> 0 then return pl_private.owner_denied(c); end if;
  if p_id is null or p_id !~ '^[a-f0-9]{16}$' then return jsonb_build_object('error', 'Bad session id.', 'status', 400); end if;
  select name into v_name from pl_private.sessions where id = p_id;
  if v_name is null then return jsonb_build_object('error', 'Session not found', 'status', 404); end if;
  insert into pl_private.session_tombstones (id, name, deleted_at) values (p_id, v_name, now())
    on conflict (id) do update set name = excluded.name, deleted_at = now();
  begin
    perform realtime.send(jsonb_build_object('v', 0, 'deleted', true), 'v', 'pl:' || p_id, false);
  exception when others then null;
  end;
  delete from pl_private.sessions where id = p_id;
  return jsonb_build_object('ok', true, 'deleted', true);
end $$;

create or replace function public.pl_owner_stats(p_key text, p_days integer default 30) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c integer; v_days integer; v_days_rows jsonb; v_tot jsonb;
begin
  c := pl_private.owner_ok(p_key);
  if c <> 0 then return pl_private.owner_denied(c); end if;
  v_days := least(greatest(coalesce(p_days, 30), 1), 365);
  select coalesce(jsonb_agg(jsonb_build_object('day', d::date, 'created', coalesce(x.n, 0)) order by d), '[]'::jsonb)
    into v_days_rows
    from generate_series((now() at time zone 'America/Los_Angeles')::date - (v_days - 1), (now() at time zone 'America/Los_Angeles')::date, interval '1 day') d
    left join (select (created_at at time zone 'America/Los_Angeles')::date as day, count(*) n from pl_private.sessions group by 1) x on x.day = d::date;
  select jsonb_build_object('sessions', count(*),
           'ended', count(*) filter (where coalesce((state ->> 'ended') in ('true', 't'), false)),
           'open', count(*) filter (where not coalesce((state ->> 'ended') in ('true', 't'), false)),
           'players', coalesce(sum(jsonb_array_length(state -> 'players')), 0),
           'tombstones', (select count(*) from pl_private.session_tombstones))
    into v_tot from pl_private.sessions;
  return jsonb_build_object('days', v_days_rows, 'totals', v_tot, 'timezone', 'America/Los_Angeles');
end $$;

revoke all on function public.pl_owner_list_sessions(text, integer, integer, text, text, text, text),
  public.pl_owner_get_session(text, text), public.pl_owner_delete_session(text, text), public.pl_owner_stats(text, integer) from public;
grant execute on function public.pl_owner_list_sessions(text, integer, integer, text, text, text, text),
  public.pl_owner_get_session(text, text), public.pl_owner_delete_session(text, text), public.pl_owner_stats(text, integer) to anon, authenticated;
