-- 008: longer session ids, bad-link lockout, permanent tombstones, 48-hour delete backup with owner restore,
-- delete audit (salted IP hash only), and server-side name cleanup + session-name blocklist.
-- No secrets in this file: the audit salt is generated inside the database when this runs.

-- ---------- 1. ids: 16 hex (old) or 32 hex (new), nothing else
create or replace function pl_private.id_ok(p_id text) returns boolean
language sql immutable set search_path = '' as $$
  select p_id is not null and p_id ~ '^[a-f0-9]{16}([a-f0-9]{16})?$'
$$;
revoke all on function pl_private.id_ok(text) from public, anon, authenticated;

alter table pl_private.sessions drop constraint if exists sessions_id_check;
alter table pl_private.sessions add constraint sessions_id_check check (id ~ '^[a-f0-9]{16}([a-f0-9]{16})?$');

-- ---------- 2. permanent tombstones (id + date + reason; names are not kept)
alter table pl_private.session_tombstones drop constraint if exists session_tombstones_id_check;
alter table pl_private.session_tombstones add constraint session_tombstones_id_check check (id ~ '^[a-f0-9]{16}([a-f0-9]{16})?$');
alter table pl_private.session_tombstones alter column name drop not null;
alter table pl_private.session_tombstones alter column name drop default;
alter table pl_private.session_tombstones add column if not exists reason text not null default 'organizer';
alter table pl_private.session_tombstones drop constraint if exists session_tombstones_reason_check;
alter table pl_private.session_tombstones add constraint session_tombstones_reason_check check (reason in ('organizer', 'owner', 'expired'));
update pl_private.session_tombstones set name = null where name is not null and deleted_at < now() - interval '48 hours';

-- ---------- 4. 48-hour backup of deleted sessions
create table if not exists pl_private.deleted_sessions (
  id text primary key check (id ~ '^[a-f0-9]{16}([a-f0-9]{16})?$'),
  name text not null,
  admin_key_hash text not null,
  state jsonb not null,
  version integer not null,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  history jsonb not null default '[]'::jsonb,
  deleted_at timestamptz not null default now(),
  deleted_by text not null check (deleted_by in ('organizer', 'owner'))
);
create index if not exists deleted_sessions_deleted_at_idx on pl_private.deleted_sessions (deleted_at);

-- ---------- 5. delete audit: time, who, salted SHA-256 of client IP (never the raw IP)
create table if not exists pl_private.delete_audit (
  id bigint generated always as identity primary key,
  session_id text not null,
  deleted_at timestamptz not null default now(),
  actor text not null check (actor in ('organizer', 'owner')),
  ip_hash text not null check (ip_hash ~ '^[0-9a-f]{64}$')
);
create index if not exists delete_audit_deleted_at_idx on pl_private.delete_audit (deleted_at);
create index if not exists delete_audit_session_idx on pl_private.delete_audit (session_id);

create table if not exists pl_private.audit_salt (
  id boolean primary key default true check (id),
  salt text not null
);
insert into pl_private.audit_salt (id, salt) values (true, encode(extensions.gen_random_bytes(32), 'hex')) on conflict (id) do nothing;

do $$
declare t text;
begin
  foreach t in array array['deleted_sessions', 'delete_audit', 'audit_salt'] loop
    execute format('alter table pl_private.%I enable row level security', t);
    execute format('revoke all on table pl_private.%I from public, anon, authenticated', t);
    execute format('drop policy if exists deny_api_roles on pl_private.%I', t);
    execute format('create policy deny_api_roles on pl_private.%I as restrictive for all to anon, authenticated using (false) with check (false)', t);
  end loop;
end $$;

create or replace function pl_private.ip_fingerprint() returns text
language sql stable security definer set search_path = '' as $$
  select encode(extensions.digest(convert_to((select salt from pl_private.audit_salt where id) || '|' || pl_private.client_ip(), 'UTF8'), 'sha256'), 'hex')
$$;
revoke all on function pl_private.ip_fingerprint() from public, anon, authenticated;

-- ---------- 6/7. names
-- Trim, strip controls / invisible / zero-width / bidi controls, collapse whitespace, cap length.
create or replace function pl_private.clean_name(p text, p_max integer) returns text
language plpgsql immutable set search_path = '' as $$
declare v text := coalesce(p, '');
begin
  v := regexp_replace(v, '[<>]', '', 'g');
  v := regexp_replace(v, '[\x01-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb\U000e0000-\U000e007f]', '', 'g');
  v := regexp_replace(v, '[\s\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+', ' ', 'g');
  v := btrim(v);
  return btrim(left(v, greatest(coalesce(p_max, 60), 1)));
end $$;
revoke all on function pl_private.clean_name(text, integer) from public, anon, authenticated;

-- Session names only: short list of clearly offensive words and slurs, matched at word starts
-- after lower-casing and undoing common leetspeak. Words like "Dick" or "Cass" are deliberately not listed.
create or replace function pl_private.name_blocked(p text) returns boolean
language plpgsql immutable set search_path = '' as $$
declare
  v text := translate(lower(pl_private.clean_name(p, 200)), '013457@$!|*', 'oieastasiiu');
  pats text[] := array[
    'f+u+c+k+', '\mf+c+k+\M', '\mf+u+k+\M', '\mc+o+c+k+s+u+c+k',
    '\mc+u+n+t+', '\mt+w+a+t+s*\M', '\mw+a+n+k+e+r+s*\M',
    '\ms+h+i+t+(s+|t+y+|h+e+a+d+s*|b+a+g+s*)?\M',
    '\mb+i+t+c+h+(e+s+|y+)?\M', '\mw+h+o+r+e+s*\M', '\ms+l+u+t+s*\M',
    '\mn+i+g{2,}(e+r+|a+h*|a+z+|u+h+)s*\M', '\mf+a+g+(g+o+t+|g+i+t+)?s*\M',
    '\mk+i+k+e+s*\M', '\mr+e+t+a+r+d+(s+|e+d+)?\M', '\mt+r+a+n+n+(y+|i+e+s+)\M',
    '\mw+e+t+b+a+c+k+s*\M', '\mb+e+a+n+e+r+s*\M', '\mg+o+o+k+s*\M', '\ms+p+i+c+s*\M',
    '\mr+a+g+h+e+a+d+s*\M', '\mt+o+w+e+l+h+e+a+d+s*\M'
  ];
  x text;
begin
  foreach x in array pats loop
    if v ~ x then return true; end if;
  end loop;
  return false;
end $$;
revoke all on function pl_private.name_blocked(text) from public, anon, authenticated;

-- Server-authoritative cleanup of free-text names inside a session doc (players; fixed teams are player pairs with no text).
create or replace function pl_private.clean_state(p_state jsonb) returns jsonb
language plpgsql immutable set search_path = '' as $$
declare v jsonb := p_state;
begin
  if jsonb_typeof(v -> 'players') = 'array' then
    v := jsonb_set(v, '{players}', coalesce((
      select jsonb_agg(case when jsonb_typeof(e) = 'object' and e ? 'name'
                            then e || jsonb_build_object('name', coalesce(nullif(pl_private.clean_name(e ->> 'name', 30), ''), 'Player'))
                            else e end order by o)
        from jsonb_array_elements(v -> 'players') with ordinality y(e, o)), '[]'::jsonb));
  end if;
  return v;
end $$;
revoke all on function pl_private.clean_state(jsonb) from public, anon, authenticated;

-- ---------- 2. bad-link lockout
-- Returns 'ok', 'deleted:<reason>', 'locked' or 'missing'. Tombstoned ids are answered first and never count or lock.
-- A miss is any lookup of a malformed or unknown id. 5 misses per client IP per minute -> 5-minute lockout,
-- during which every non-tombstone lookup from that IP gets 'locked' (so hits and misses look the same).
create or replace function pl_private.lookup_gate(p_id text) returns text
language plpgsql volatile security definer set search_path = '' as $$
declare
  ip text := pl_private.client_ip();
  w timestamptz := to_timestamp(floor(extract(epoch from now()) / 60) * 60);
  n integer; r text; good boolean := pl_private.id_ok(p_id);
begin
  if good then
    select reason into r from pl_private.session_tombstones where id = p_id;
    if found then return 'deleted:' || r; end if;
  end if;
  if exists (select 1 from pl_private.rate_limits where bucket = 'misslock:' || ip and window_start > now() - interval '5 minutes') then
    return 'locked';
  end if;
  if good and exists (select 1 from pl_private.sessions where id = p_id) then return 'ok'; end if;
  insert into pl_private.rate_limits as rl (bucket, window_start, hits) values ('miss:' || ip, w, 1)
    on conflict (bucket, window_start) do update set hits = rl.hits + 1 returning hits into n;
  if n >= 5 then
    insert into pl_private.rate_limits (bucket, window_start, hits) values ('misslock:' || ip, now(), 1)
      on conflict (bucket, window_start) do nothing;
  end if;
  return 'missing';
end $$;
revoke all on function pl_private.lookup_gate(text) from public, anon, authenticated;

create or replace function pl_private.locked_msg() returns text language sql immutable set search_path = '' as $$
  select 'Too many invalid links, try again in a few minutes.'::text $$;
revoke all on function pl_private.locked_msg() from public, anon, authenticated;

create or replace function pl_private.removed_msg(p_reason text) returns text language sql immutable set search_path = '' as $$
  select case when p_reason = 'expired' then 'This session expired after 120 days without activity.'
              else 'This session was removed by the organizer.' end $$;
revoke all on function pl_private.removed_msg(text) from public, anon, authenticated;

-- For write paths: raise a clean error unless the session exists.
create or replace function pl_private.require_session(p_id text) returns void
language plpgsql volatile security definer set search_path = '' as $$
declare g text := pl_private.lookup_gate(p_id);
begin
  if g = 'ok' then return; end if;
  if g = 'locked' then raise exception '%', pl_private.locked_msg() using errcode = 'P0429'; end if;
  if g like 'deleted:%' then raise exception '%', pl_private.removed_msg(substr(g, 9)) using errcode = 'P0410'; end if;
  raise exception 'Session not found.' using errcode = 'P0404';
end $$;
revoke all on function pl_private.require_session(text) from public, anon, authenticated;

create or replace function pl_private.get_session(p_id text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare s pl_private.sessions; g text := pl_private.lookup_gate(p_id);
begin
  if g = 'ok' then
    select * into s from pl_private.sessions where id = p_id;
    if found then
      return jsonb_build_object('id', s.id, 'name', s.name, 'version', s.version,
        'updated', (extract(epoch from s.updated_at) * 1000)::bigint,
        'serverTime', (extract(epoch from now()) * 1000)::bigint, 'state', s.state);
    end if;
    return null;
  end if;
  if g like 'deleted:%' then
    return jsonb_build_object('id', p_id, 'deleted', true, 'reason', substr(g, 9), 'message', pl_private.removed_msg(substr(g, 9)));
  end if;
  if g = 'locked' then
    return jsonb_build_object('error', pl_private.locked_msg(), 'status', 429, 'code', 'locked');
  end if;
  return null;
end $$;
revoke all on function pl_private.get_session(text) from public, anon, authenticated;

-- Home list check: up to 30 ids at once, same miss/lockout rules (stops counting once locked).
create or replace function pl_private.session_status(p_ids text[]) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare x text; g text; v_out jsonb := '[]'::jsonb; v_name text;
begin
  if p_ids is null or cardinality(p_ids) > 30 then
    return jsonb_build_object('error', 'Too many sessions to check at once.', 'status', 400);
  end if;
  perform pl_private.rate('status:' || pl_private.client_ip(), 60, 600);
  foreach x in array (select coalesce(array_agg(distinct left(i, 64)), '{}') from unnest(p_ids) i) loop
    g := pl_private.lookup_gate(x);
    if g = 'ok' then
      select name into v_name from pl_private.sessions where id = x;
      v_out := v_out || jsonb_build_array(jsonb_build_object('id', x, 'status', 'ok', 'name', v_name));
    elsif g like 'deleted:%' then
      v_out := v_out || jsonb_build_array(jsonb_build_object('id', x, 'status', 'deleted', 'reason', substr(g, 9)));
    else
      v_out := v_out || jsonb_build_array(jsonb_build_object('id', x, 'status', g));
    end if;
  end loop;
  return jsonb_build_object('rows', v_out);
end $$;
revoke all on function pl_private.session_status(text[]) from public, anon, authenticated;

-- ---------- housekeeping (pg_cron hourly + opportunistic)
create or replace function pl_private.housekeeping() returns void
language plpgsql security definer set search_path = '' as $$
begin
  delete from pl_private.deleted_sessions where deleted_at < now() - interval '48 hours';
  delete from pl_private.delete_audit where deleted_at < now() - interval '48 hours';
  update pl_private.session_tombstones set name = null where name is not null and deleted_at < now() - interval '48 hours';
  insert into pl_private.session_tombstones (id, name, deleted_at, reason)
    select id, null, now(), 'expired' from pl_private.sessions where updated_at < now() - interval '120 days'
    on conflict (id) do nothing;
  delete from pl_private.sessions where updated_at < now() - interval '120 days';
  delete from pl_private.rate_limits where window_start < now() - interval '1 day';
end $$;
revoke all on function pl_private.housekeeping() from public, anon, authenticated;

-- ---------- soft / hard delete
create or replace function pl_private.soft_delete(p_id text, p_actor text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare s pl_private.sessions; h jsonb;
begin
  select * into s from pl_private.sessions where id = p_id for update;
  if not found then return false; end if;
  select coalesce(jsonb_agg(jsonb_build_object('version', x.version, 'state', x.state, 'created_at', x.created_at) order by x.id), '[]'::jsonb)
    into h from pl_private.session_history x where x.session_id = p_id;
  insert into pl_private.deleted_sessions (id, name, admin_key_hash, state, version, created_at, updated_at, history, deleted_at, deleted_by)
    values (s.id, s.name, s.admin_key_hash, s.state, s.version, s.created_at, s.updated_at, h, now(), p_actor)
    on conflict (id) do update set name = excluded.name, admin_key_hash = excluded.admin_key_hash, state = excluded.state,
      version = excluded.version, created_at = excluded.created_at, updated_at = excluded.updated_at,
      history = excluded.history, deleted_at = excluded.deleted_at, deleted_by = excluded.deleted_by;
  insert into pl_private.session_tombstones (id, name, deleted_at, reason) values (p_id, null, now(), p_actor)
    on conflict (id) do update set name = null, deleted_at = now(), reason = excluded.reason;
  insert into pl_private.delete_audit (session_id, actor, ip_hash) values (p_id, p_actor, pl_private.ip_fingerprint());
  begin
    perform realtime.send(jsonb_build_object('v', 0, 'deleted', true), 'v', 'pl:' || p_id, false);
  exception when others then null;
  end;
  delete from pl_private.sessions where id = p_id;
  return true;
end $$;
revoke all on function pl_private.soft_delete(text, text) from public, anon, authenticated;

-- Permanent: no backup. Works on a live session or on one already in the 48-hour backup.
create or replace function pl_private.hard_delete(p_id text, p_actor text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare live boolean; backed boolean;
begin
  live := exists (select 1 from pl_private.sessions where id = p_id);
  backed := exists (select 1 from pl_private.deleted_sessions where id = p_id);
  if not live and not backed then return false; end if;
  insert into pl_private.session_tombstones (id, name, deleted_at, reason) values (p_id, null, now(), p_actor)
    on conflict (id) do update set name = null;
  insert into pl_private.delete_audit (session_id, actor, ip_hash) values (p_id, p_actor, pl_private.ip_fingerprint());
  if live then
    begin
      perform realtime.send(jsonb_build_object('v', 0, 'deleted', true), 'v', 'pl:' || p_id, false);
    exception when others then null;
    end;
    delete from pl_private.sessions where id = p_id;
  end if;
  delete from pl_private.deleted_sessions where id = p_id;
  return true;
end $$;
revoke all on function pl_private.hard_delete(text, text) from public, anon, authenticated;

-- ---------- organizer key check (id rule updated)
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
  sid text := case when pl_private.id_ok(p_id) then p_id else 'invalid' end;
begin
  select hits into n from pl_private.rate_limits where bucket = 'badkey:' || ip and window_start = w;
  select hits into n2 from pl_private.rate_limits where bucket = 'badkey:sess:' || sid || ':' || ip and window_start = w;
  if coalesce(n, 0) >= 30 or coalesce(n2, 0) >= 10 then return false; end if;

  provided := pl_private.key_hash(left(coalesce(p_key, ''), 200));
  if pl_private.id_ok(p_id) then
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

-- ---------- create: 32-hex ids, name cleanup + blocklist
create or replace function pl_private.create_session(p_name text, p_state jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_id text := encode(extensions.gen_random_bytes(16), 'hex');
  v_key text := translate(encode(extensions.gen_random_bytes(18), 'base64'), '+/', '-_');
  v_name text := coalesce(nullif(pl_private.clean_name(p_name, 60), ''), 'Pickleball Zero');
  v_state jsonb;
begin
  perform pl_private.rate('create:' || pl_private.client_ip(), 30, 3600);
  perform pl_private.rate('create:all', 600, 3600);
  if pl_private.name_blocked(v_name) then
    raise exception 'Please choose a different session name.' using errcode = 'P0400';
  end if;
  v_state := coalesce(p_state, '{}'::jsonb);
  if v_state = '{}'::jsonb then
    v_state := jsonb_build_object('players', '[]'::jsonb, 'teams', '[]'::jsonb, 'courts', '[]'::jsonb, 'rounds', '[]'::jsonb,
      'log', '[]'::jsonb, 'nextMode', 'regular', 'medalFormat', null,
      'settings', jsonb_build_object('gameTo', 11, 'winBy', 2, 'timeCapMin', 15, 'autoAdvance', false, 'preferMixed', true,
        'smallCourt', 'auto', 'medalCounts', false, 'scoreMode', 'final', 'allowPlayerScores', true));
  end if;
  perform pl_private.validate_state(v_state);
  v_state := pl_private.clean_state(v_state) || jsonb_build_object('id', v_id, 'name', v_name, 'created', (extract(epoch from now()) * 1000)::bigint);
  insert into pl_private.sessions (id, name, admin_key_hash, state) values (v_id, v_name, pl_private.key_hash(v_key), v_state);
  if random() < 0.05 then perform pl_private.housekeeping(); end if;
  return jsonb_build_object('id', v_id, 'key', v_key);
end $$;
revoke all on function pl_private.create_session(text, jsonb) from public, anon, authenticated;

create or replace function pl_private.admin_save(p_id text, p_key text, p_expected_version integer, p_state jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s pl_private.sessions; v_name text; v_state jsonb;
begin
  if not pl_private.admin_ok(p_id, p_key) then return jsonb_build_object('error', 'Organizer link required for that.', 'status', 403); end if;
  perform pl_private.rate('save:' || p_id, 240, 60);
  select * into s from pl_private.sessions where id = p_id for update;
  if not found then raise exception 'Session not found.' using errcode = 'P0404'; end if;
  if s.version <> p_expected_version then
    return jsonb_build_object('conflict', true, 'version', s.version);
  end if;
  perform pl_private.validate_state(p_state);
  v_name := coalesce(nullif(pl_private.clean_name(p_state ->> 'name', 60), ''), s.name);
  if v_name is distinct from s.name and pl_private.name_blocked(v_name) then
    raise exception 'Please choose a different session name.' using errcode = 'P0400';
  end if;
  v_state := pl_private.clean_state(p_state);
  perform pl_private.push_history(s);
  update pl_private.sessions
     set state = v_state || jsonb_build_object('id', s.id, 'name', v_name),
         name = v_name, version = s.version + 1, updated_at = now()
   where id = p_id;
  return jsonb_build_object('ok', true, 'version', s.version + 1);
end $$;
revoke all on function pl_private.admin_save(text, text, integer, jsonb) from public, anon, authenticated;

create or replace function pl_private.delete_session(p_id text, p_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if not pl_private.id_ok(p_id) then
    return jsonb_build_object('error', 'Bad session id.', 'status', 400);
  end if;
  perform pl_private.rate('delete:' || pl_private.client_ip(), 20, 3600);
  perform pl_private.rate('delete:sess:' || p_id, 15, 3600);
  if not pl_private.admin_ok(p_id, p_key) then
    return jsonb_build_object('error', 'Organizer link required for that.', 'status', 403);
  end if;
  if not pl_private.soft_delete(p_id, 'organizer') then
    return jsonb_build_object('error', 'Session not found', 'status', 404);
  end if;
  if random() < 0.2 then perform pl_private.housekeeping(); end if;
  return jsonb_build_object('ok', true, 'deleted', true);
end $$;
revoke all on function pl_private.delete_session(text, text) from public, anon, authenticated;

-- ---------- player score entry: same lookup gate; cleaned "entered by" name
CREATE OR REPLACE FUNCTION pl_private.submit_score(p_id text, p_match_id text, p_s1 integer, p_s2 integer, p_scores integer[], p_capped boolean, p_by text, p_base_at bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = ''
AS $fn$
declare
  s pl_private.sessions; st jsonb; rnd jsonb; m jsonb; ri integer; mi integer;
  gto integer; wby integer; hi integer; lo integer; v_by text; now_ms bigint; msg text; sc integer[];
begin
  perform pl_private.rate('score:' || coalesce(p_id, ''), 120, 60);
  perform pl_private.rate('scoreip:' || pl_private.client_ip(), 60, 60);
  perform pl_private.require_session(p_id);
  select * into s from pl_private.sessions where id = p_id for update;
  if not found then raise exception 'Session not found.' using errcode = 'P0404'; end if;
  st := s.state;
  if coalesce((st -> 'settings' ->> 'allowPlayerScores')::boolean, true) is not true then
    raise exception 'The organizer is entering scores for this session.' using errcode = 'P0403';
  end if;
  select (x.ord - 1)::int, x.r into ri, rnd from jsonb_array_elements(st -> 'rounds') with ordinality x(r, ord)
   where x.r ->> 'status' = 'playing' limit 1;
  if ri is null then raise exception 'Only games in the current round can be scored here. Ask the organizer to fix older games.' using errcode = 'P0400'; end if;
  select (x.ord - 1)::int, x.mm into mi, m from jsonb_array_elements(rnd -> 'matches') with ordinality x(mm, ord)
   where x.mm ->> 'id' = p_match_id limit 1;
  if mi is null then raise exception 'Only games in the current round can be scored here. Ask the organizer to fix older games.' using errcode = 'P0400'; end if;
  if coalesce((m ->> 'bestOf')::int, 1) > 1 and m ->> 'kind' <> 'cutthroat' then
    raise exception 'This match is a best-of series. Refresh the page and enter each game.' using errcode = 'P0400';
  end if;

  v_by := pl_private.clean_name(p_by, 30);
  if v_by = '' then v_by := 'Player'; end if;
  now_ms := (extract(epoch from clock_timestamp()) * 1000)::bigint;

  if m ->> 'kind' = 'cutthroat' then
    sc := p_scores;
    if sc is null or cardinality(sc) <> 3 or exists (select 1 from unnest(sc) v where v is null or v < 0 or v > 99) then
      raise exception 'Enter all three scores.' using errcode = 'P0400';
    end if;
    if m ->> 'status' = 'final' and (p_base_at is null or (m ->> 'at') is distinct from p_base_at::text) then
      return jsonb_build_object('conflict', true, 'error', 'Someone already entered this score.', 'current', m);
    end if;
    m := m || jsonb_build_object('scores', to_jsonb(sc), 's1', (select max(v) from unnest(sc) v), 's2', 0);
    msg := 'Court ' || (m ->> 'court') || ': ' || array_to_string(sc, '-') || ' entered by ' || v_by;
  else
    if p_s1 is null or p_s2 is null or p_s1 < 0 or p_s2 < 0 or p_s1 > 99 or p_s2 > 99 then
      raise exception 'Scores must be whole numbers.' using errcode = 'P0400';
    end if;
    if p_s1 = p_s2 then raise exception 'A game cannot end tied.' using errcode = 'P0400'; end if;
    if not coalesce(p_capped, false) then
      gto := coalesce((st -> 'settings' ->> 'gameTo')::int, 11);
      wby := coalesce((st -> 'settings' ->> 'winBy')::int, 2);
      hi := greatest(p_s1, p_s2); lo := least(p_s1, p_s2);
      if hi < gto then raise exception 'Games go to %. If time ran out, tick "Time cap".', gto using errcode = 'P0400'; end if;
      if hi - lo < wby then raise exception 'Must win by %.', wby using errcode = 'P0400'; end if;
      if hi > gto and hi - lo <> wby then raise exception 'Past %, the winner should be ahead by exactly %.', gto, wby using errcode = 'P0400'; end if;
    end if;
    if m ->> 'status' = 'final' and (p_base_at is null or (m ->> 'at') is distinct from p_base_at::text)
       and not ((m ->> 's1')::int is not distinct from p_s1 and (m ->> 's2')::int is not distinct from p_s2) then
      return jsonb_build_object('conflict', true, 'error', format('A score was already entered: %s-%s. Replace it?', m ->> 's1', m ->> 's2'), 'current', m);
    end if;
    m := m || jsonb_build_object('s1', p_s1, 's2', p_s2, 'capped', coalesce(p_capped, false));
    msg := 'Court ' || (m ->> 'court') || ': ' || p_s1 || '-' || p_s2 || ' entered by ' || v_by;
  end if;
  m := m || jsonb_build_object('status', 'final', 'by', v_by, 'at', now_ms);
  st := jsonb_set(st, array['rounds', ri::text, 'matches', mi::text], m);
  st := jsonb_set(st, '{log}', coalesce(st -> 'log', '[]'::jsonb) || jsonb_build_array(jsonb_build_object('at', now_ms, 'msg', msg)));
  if jsonb_array_length(st -> 'log') > 400 then
    st := jsonb_set(st, '{log}', (select jsonb_agg(e order by o) from jsonb_array_elements(st -> 'log') with ordinality y(e, o)
                                   where o > jsonb_array_length(st -> 'log') - 300));
  end if;
  perform pl_private.push_history(s);
  update pl_private.sessions set state = st, version = s.version + 1, updated_at = now() where id = p_id;
  return jsonb_build_object('ok', true, 'version', s.version + 1, 'match', m);
end $fn$;

CREATE OR REPLACE FUNCTION pl_private.submit_series(p_id text, p_match_id text, p_games jsonb, p_by text, p_base_at bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = ''
AS $fn$
declare
  s pl_private.sessions; st jsonb; rnd jsonb; m jsonb; ri integer; mi integer;
  gto integer; wby integer; bo integer; need integer; v_by text; now_ms bigint; msg text;
  g jsonb; n integer; a integer; b integer; cap boolean; w1 integer := 0; w2 integer := 0; ok_games jsonb := '[]'::jsonb;
  any_cap boolean := false; decided boolean; last_g jsonb;
begin
  perform pl_private.rate('score:' || coalesce(p_id, ''), 120, 60);
  perform pl_private.rate('scoreip:' || pl_private.client_ip(), 60, 60);
  perform pl_private.require_session(p_id);
  select * into s from pl_private.sessions where id = p_id for update;
  if not found then raise exception 'Session not found.' using errcode = 'P0404'; end if;
  st := s.state;
  if coalesce((st ->> 'ended')::boolean, false) then raise exception 'This session has ended.' using errcode = 'P0400'; end if;
  if coalesce((st -> 'settings' ->> 'allowPlayerScores')::boolean, true) is not true then
    raise exception 'The organizer is entering scores for this session.' using errcode = 'P0403';
  end if;
  select (x.ord - 1)::int, x.r into ri, rnd from jsonb_array_elements(st -> 'rounds') with ordinality x(r, ord)
   where x.r ->> 'status' = 'playing' limit 1;
  if ri is null then raise exception 'Only games in the current round can be scored here. Ask the organizer to fix older games.' using errcode = 'P0400'; end if;
  select (x.ord - 1)::int, x.mm into mi, m from jsonb_array_elements(rnd -> 'matches') with ordinality x(mm, ord)
   where x.mm ->> 'id' = p_match_id limit 1;
  if mi is null then raise exception 'Only games in the current round can be scored here. Ask the organizer to fix older games.' using errcode = 'P0400'; end if;
  bo := coalesce((m ->> 'bestOf')::int, 1);
  if bo not in (3, 5) or m ->> 'kind' = 'cutthroat' then raise exception 'This match is a single game.' using errcode = 'P0400'; end if;
  need := (bo + 1) / 2;
  if p_games is null or jsonb_typeof(p_games) <> 'array' or jsonb_array_length(p_games) > bo then
    raise exception 'A best-of-% match has at most % games.', bo, bo using errcode = 'P0400';
  end if;
  v_by := pl_private.clean_name(p_by, 30);
  if v_by = '' then v_by := 'Player'; end if;
  now_ms := (extract(epoch from clock_timestamp()) * 1000)::bigint;
  gto := coalesce((st -> 'settings' ->> 'gameTo')::int, 11);
  wby := coalesce((st -> 'settings' ->> 'winBy')::int, 2);

  n := 0;
  for g in select value from jsonb_array_elements(p_games) loop
    n := n + 1;
    if jsonb_typeof(g) <> 'array' or jsonb_array_length(g) < 2 or jsonb_typeof(g -> 0) <> 'number' or jsonb_typeof(g -> 1) <> 'number' then
      raise exception 'Game %: enter both scores.', n using errcode = 'P0400';
    end if;
    if w1 >= need or w2 >= need then raise exception 'The series was already decided before game %.', n using errcode = 'P0400'; end if;
    a := (g ->> 0)::int; b := (g ->> 1)::int;
    cap := coalesce((g ->> 2)::int, 0) = 1;
    if a < 0 or b < 0 or a > 99 or b > 99 then raise exception 'Game %: scores must be whole numbers.', n using errcode = 'P0400'; end if;
    if a = b then raise exception 'Game %: a game cannot end tied.', n using errcode = 'P0400'; end if;
    if not cap then
      if greatest(a, b) < gto then raise exception 'Game %: games go to %. If time ran out, tick "Time cap".', n, gto using errcode = 'P0400'; end if;
      if greatest(a, b) - least(a, b) < wby then raise exception 'Game %: must win by %.', n, wby using errcode = 'P0400'; end if;
      if greatest(a, b) > gto and greatest(a, b) - least(a, b) <> wby then raise exception 'Game %: past %, the winner should be ahead by exactly %.', n, gto, wby using errcode = 'P0400'; end if;
    end if;
    if cap then any_cap := true; end if;
    if a > b then w1 := w1 + 1; else w2 := w2 + 1; end if;
    ok_games := ok_games || jsonb_build_array(jsonb_build_array(a, b, case when cap then 1 else 0 end));
  end loop;

  if m ->> 'status' = 'final' and (p_base_at is null or (m ->> 'at') is distinct from p_base_at::text) and (m -> 'games') is distinct from ok_games then
    return jsonb_build_object('conflict', true, 'error', format('A score was already entered: %s-%s in games. Replace it?', m ->> 's1', m ->> 's2'), 'current', m);
  end if;

  decided := w1 >= need or w2 >= need;
  if n = 0 then
    m := m || jsonb_build_object('games', null, 's1', null, 's2', null, 'status', 'pending', 'by', null, 'at', null, 'capped', false);
    msg := 'Court ' || (m ->> 'court') || ': series cleared by ' || v_by;
  elsif decided then
    m := m || jsonb_build_object('games', ok_games, 's1', w1, 's2', w2, 'status', 'final', 'by', v_by, 'at', now_ms, 'capped', any_cap);
    msg := 'Court ' || (m ->> 'court') || ': series ' || w1 || '-' || w2 || ' entered by ' || v_by;
  else
    last_g := ok_games -> (n - 1);
    m := m || jsonb_build_object('games', ok_games, 's1', null, 's2', null, 'status', 'pending', 'by', v_by, 'at', null, 'capped', any_cap);
    msg := 'Court ' || (m ->> 'court') || ': game ' || n || ' ' || (last_g ->> 0) || '-' || (last_g ->> 1) || ' entered by ' || v_by || ' (series ' || w1 || '-' || w2 || ')';
  end if;
  st := jsonb_set(st, array['rounds', ri::text, 'matches', mi::text], m);
  st := jsonb_set(st, '{log}', coalesce(st -> 'log', '[]'::jsonb) || jsonb_build_array(jsonb_build_object('at', now_ms, 'msg', msg)));
  if jsonb_array_length(st -> 'log') > 400 then
    st := jsonb_set(st, '{log}', (select jsonb_agg(e order by o) from jsonb_array_elements(st -> 'log') with ordinality y(e, o)
                                   where o > jsonb_array_length(st -> 'log') - 300));
  end if;
  perform pl_private.push_history(s);
  update pl_private.sessions set state = st, version = s.version + 1, updated_at = now() where id = p_id;
  return jsonb_build_object('ok', true, 'version', s.version + 1, 'match', m, 'decided', decided);
end $fn$;
revoke all on function pl_private.submit_score(text, text, integer, integer, integer[], boolean, text, bigint), pl_private.submit_series(text, text, jsonb, text, bigint) from public, anon, authenticated;

-- ---------- public wrappers (P0410 = removed)
create or replace function public.pl_get_session(p_id text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin return pl_private.get_session(p_id);
end $$;

create or replace function public.pl_session_status(p_ids text[]) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin return pl_private.session_status(p_ids);
exception when sqlstate 'P0400' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;

create or replace function public.pl_submit_score(p_id text, p_match_id text, p_s1 integer default null, p_s2 integer default null,
  p_scores integer[] default null, p_capped boolean default false, p_by text default null, p_base_at bigint default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.submit_score(p_id, p_match_id, p_s1, p_s2, p_scores, p_capped, p_by, p_base_at);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0410' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;

create or replace function public.pl_submit_series(p_id text, p_match_id text, p_games jsonb, p_by text default null, p_base_at bigint default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.submit_series(p_id, p_match_id, p_games, p_by, p_base_at);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0410' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;

revoke all on function public.pl_session_status(text[]) from public;
grant execute on function public.pl_session_status(text[]) to anon, authenticated;

-- ---------- owner RPCs
create or replace function public.pl_owner_get_session(p_key text, p_id text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c integer; s pl_private.sessions;
begin
  c := pl_private.owner_ok(p_key);
  if c <> 0 then return pl_private.owner_denied(c); end if;
  if not pl_private.id_ok(p_id) then return jsonb_build_object('error', 'Bad session id.', 'status', 400); end if;
  select * into s from pl_private.sessions where id = p_id;
  if not found then return jsonb_build_object('error', 'Session not found', 'status', 404); end if;
  return jsonb_build_object('id', s.id, 'name', s.name, 'version', s.version,
    'created', (extract(epoch from s.created_at) * 1000)::bigint,
    'updated', (extract(epoch from s.updated_at) * 1000)::bigint,
    'serverTime', (extract(epoch from now()) * 1000)::bigint,
    'state', s.state - 'adminKey');
end $$;

drop function if exists public.pl_owner_delete_session(text, text);
-- Default: soft delete with a 48-hour backup. p_permanent: delete now with no backup
-- (also purges an existing backup of an already-deleted session).
create or replace function public.pl_owner_delete_session(p_key text, p_id text, p_permanent boolean default false) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c integer;
begin
  c := pl_private.owner_ok(p_key);
  if c <> 0 then return pl_private.owner_denied(c); end if;
  if not pl_private.id_ok(p_id) then return jsonb_build_object('error', 'Bad session id.', 'status', 400); end if;
  if coalesce(p_permanent, false) then
    if not pl_private.hard_delete(p_id, 'owner') then return jsonb_build_object('error', 'Session not found', 'status', 404); end if;
    return jsonb_build_object('ok', true, 'deleted', true, 'permanent', true);
  end if;
  if not pl_private.soft_delete(p_id, 'owner') then return jsonb_build_object('error', 'Session not found', 'status', 404); end if;
  return jsonb_build_object('ok', true, 'deleted', true, 'permanent', false,
    'restorableUntil', (extract(epoch from now() + interval '48 hours') * 1000)::bigint);
end $$;

create or replace function public.pl_owner_restore_session(p_key text, p_id text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c integer; b pl_private.deleted_sessions;
begin
  c := pl_private.owner_ok(p_key);
  if c <> 0 then return pl_private.owner_denied(c); end if;
  if not pl_private.id_ok(p_id) then return jsonb_build_object('error', 'Bad session id.', 'status', 400); end if;
  select * into b from pl_private.deleted_sessions where id = p_id for update;
  if not found or b.deleted_at < now() - interval '48 hours' then
    return jsonb_build_object('error', 'No backup to restore. Backups are kept for 48 hours.', 'status', 404);
  end if;
  if exists (select 1 from pl_private.sessions where id = p_id) then
    return jsonb_build_object('error', 'That session already exists.', 'status', 409);
  end if;
  insert into pl_private.sessions (id, name, admin_key_hash, state, version, created_at, updated_at)
    values (b.id, b.name, b.admin_key_hash, b.state, b.version + 1, b.created_at, now());
  insert into pl_private.session_history (session_id, version, state, created_at)
    select p_id, (e ->> 'version')::int, e -> 'state', coalesce((e ->> 'created_at')::timestamptz, now())
      from jsonb_array_elements(b.history) with ordinality y(e, o) order by o;
  delete from pl_private.session_tombstones where id = p_id;
  delete from pl_private.deleted_sessions where id = p_id;
  return jsonb_build_object('ok', true, 'restored', true, 'id', p_id, 'version', b.version + 1);
end $$;

create or replace function public.pl_owner_list_deleted(p_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c integer; v_rows jsonb;
begin
  c := pl_private.owner_ok(p_key);
  if c <> 0 then return pl_private.owner_denied(c); end if;
  perform pl_private.housekeeping();
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', d.id, 'name', d.name, 'deletedBy', d.deleted_by,
      'deleted', (extract(epoch from d.deleted_at) * 1000)::bigint,
      'expires', (extract(epoch from d.deleted_at + interval '48 hours') * 1000)::bigint,
      'msLeft', greatest(0, (extract(epoch from (d.deleted_at + interval '48 hours' - now())) * 1000)::bigint),
      'players', jsonb_array_length(coalesce(d.state -> 'players', '[]'::jsonb)),
      'rounds', jsonb_array_length(coalesce(d.state -> 'rounds', '[]'::jsonb)),
      'audit', (select coalesce(jsonb_agg(jsonb_build_object('at', (extract(epoch from a.deleted_at) * 1000)::bigint,
                                 'who', a.actor, 'fp', left(a.ip_hash, 8)) order by a.deleted_at desc), '[]'::jsonb)
                  from pl_private.delete_audit a where a.session_id = d.id)
    ) order by d.deleted_at desc), '[]'::jsonb)
    into v_rows
    from pl_private.deleted_sessions d where d.deleted_at >= now() - interval '48 hours';
  return jsonb_build_object('rows', v_rows, 'serverTime', (extract(epoch from now()) * 1000)::bigint);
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
           'tombstones', (select count(*) from pl_private.session_tombstones),
           'restorable', (select count(*) from pl_private.deleted_sessions where deleted_at >= now() - interval '48 hours'))
    into v_tot from pl_private.sessions;
  return jsonb_build_object('days', v_days_rows, 'totals', v_tot, 'timezone', 'America/Los_Angeles');
end $$;

revoke all on function public.pl_owner_get_session(text, text), public.pl_owner_delete_session(text, text, boolean),
  public.pl_owner_restore_session(text, text), public.pl_owner_list_deleted(text), public.pl_owner_stats(text, integer) from public;
grant execute on function public.pl_owner_get_session(text, text), public.pl_owner_delete_session(text, text, boolean),
  public.pl_owner_restore_session(text, text), public.pl_owner_list_deleted(text), public.pl_owner_stats(text, integer) to anon, authenticated;

revoke all on all functions in schema pl_private from public, anon, authenticated;
revoke all on all tables in schema pl_private from public, anon, authenticated;

-- ---------- hourly housekeeping (purges 48-hour backups/audit, keeps tombstones)
create extension if not exists pg_cron;
select cron.schedule('pz-housekeeping', '17 * * * *', 'select pl_private.housekeeping()');
