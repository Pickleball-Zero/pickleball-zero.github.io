-- 012: multi-week leagues. A league groups weekly sessions (any format) and is ranked in the browser from the weeks' results.
-- Same security model as sessions: tables in pl_private with RLS deny-all; the only API is public SECURITY DEFINER wrappers
-- with an empty search_path; 32-hex ids; only a hash of the league organizer key is stored; bad links share the session
-- miss counter and 5-minute lockout; wrong keys count like wrong session keys; names are cleaned and the session-name
-- blocklist applies; deletes leave a permanent tombstone, a 48-hour backup the owner can restore, and an audit row with a
-- salted IP hash. Adding a session to a league needs that session's own organizer key, so nobody can pull in someone
-- else's session. No secrets in this file. Additive only: no existing function changes except housekeeping (adds league
-- cleanup) and one new defaulted column on delete_audit.

-- ---------- tables
create table if not exists pl_private.leagues (
  id text primary key check (id ~ '^[a-f0-9]{32}$'),
  name text not null check (char_length(name) between 1 and 60),
  admin_key_hash text not null,
  -- {"weeks":[{"sid":"<session id>","added":<ms>}], "merges":[{"from":"<name key>","to":"<name key>"}], "view":"points"|"tiers"}
  state jsonb not null,
  version integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table if not exists pl_private.league_tombstones (
  id text primary key check (id ~ '^[a-f0-9]{32}$'),
  deleted_at timestamptz not null default now(),
  reason text not null default 'organizer' check (reason in ('organizer', 'owner', 'expired'))
);
create table if not exists pl_private.deleted_leagues (
  id text primary key check (id ~ '^[a-f0-9]{32}$'),
  name text not null,
  admin_key_hash text not null,
  state jsonb not null,
  version integer not null,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  deleted_at timestamptz not null default now(),
  deleted_by text not null check (deleted_by in ('organizer', 'owner'))
);
create index if not exists deleted_leagues_deleted_at_idx on pl_private.deleted_leagues (deleted_at);
create index if not exists leagues_updated_at_idx on pl_private.leagues (updated_at);

alter table pl_private.delete_audit add column if not exists kind text not null default 'session';
alter table pl_private.delete_audit drop constraint if exists delete_audit_kind_check;
alter table pl_private.delete_audit add constraint delete_audit_kind_check check (kind in ('session', 'league'));

do $$
declare t text;
begin
  foreach t in array array['leagues', 'league_tombstones', 'deleted_leagues'] loop
    execute format('alter table pl_private.%I enable row level security', t);
    execute format('revoke all on table pl_private.%I from public, anon, authenticated', t);
    execute format('drop policy if exists deny_api_roles on pl_private.%I', t);
    execute format('create policy deny_api_roles on pl_private.%I as restrictive for all to anon, authenticated using (false) with check (false)', t);
  end loop;
end $$;

-- ---------- helpers
create or replace function pl_private.league_id_ok(p_id text) returns boolean
language sql immutable set search_path = '' as $$ select p_id is not null and p_id ~ '^[a-f0-9]{32}$' $$;

-- Player-name key used for merges: same cleanup as player names, then lower case.
create or replace function pl_private.name_key(p text) returns text
language sql immutable set search_path = '' as $$ select lower(pl_private.clean_name(p, 30)) $$;

create or replace function pl_private.league_removed_msg(p_reason text) returns text language sql immutable set search_path = '' as $$
  select case when p_reason = 'expired' then 'This league expired after 120 days without changes.'
              else 'This league was removed by the organizer.' end $$;

-- Same rules as lookup_gate and the SAME miss/lockout buckets, so league and session guesses share one budget:
-- 5 misses per client IP per minute -> 5-minute lockout. Tombstoned ids are answered first and never count.
create or replace function pl_private.league_gate(p_id text) returns text
language plpgsql volatile security definer set search_path = '' as $$
declare
  ip text := pl_private.client_ip();
  w timestamptz := to_timestamp(floor(extract(epoch from now()) / 60) * 60);
  n integer; r text; good boolean := pl_private.league_id_ok(p_id);
begin
  if good then
    select reason into r from pl_private.league_tombstones where id = p_id;
    if found then return 'deleted:' || r; end if;
  end if;
  if exists (select 1 from pl_private.rate_limits where bucket = 'misslock:' || ip and window_start > now() - interval '5 minutes') then
    return 'locked';
  end if;
  if good and exists (select 1 from pl_private.leagues where id = p_id) then return 'ok'; end if;
  insert into pl_private.rate_limits as rl (bucket, window_start, hits) values ('miss:' || ip, w, 1)
    on conflict (bucket, window_start) do update set hits = rl.hits + 1 returning hits into n;
  if n >= 5 then
    insert into pl_private.rate_limits (bucket, window_start, hits) values ('misslock:' || ip, now(), 1)
      on conflict (bucket, window_start) do nothing;
  end if;
  return 'missing';
end $$;

-- League organizer key check. Never raises, so failed-attempt counters commit. Shares the per-IP wrong-key budget with
-- sessions (30 per 10 minutes) and adds 10 per league per IP. Constant-time compare against a dummy when the id is unknown.
create or replace function pl_private.league_admin_ok(p_id text, p_key text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  h text;
  provided text;
  dummy text := encode(extensions.digest(convert_to('pz-dummy-league-hash-v1', 'UTF8'), 'sha256'), 'hex');
  w timestamptz := to_timestamp(floor(extract(epoch from now()) / 600) * 600);
  n integer; n2 integer; ok boolean;
  ip text := pl_private.client_ip();
  lid text := case when pl_private.league_id_ok(p_id) then p_id else 'invalid' end;
begin
  select hits into n from pl_private.rate_limits where bucket = 'badkey:' || ip and window_start = w;
  select hits into n2 from pl_private.rate_limits where bucket = 'badkey:league:' || lid || ':' || ip and window_start = w;
  if coalesce(n, 0) >= 30 or coalesce(n2, 0) >= 10 then return false; end if;
  provided := pl_private.key_hash(left(coalesce(p_key, ''), 200));
  if pl_private.league_id_ok(p_id) then
    select admin_key_hash into h from pl_private.leagues where id = p_id;
  end if;
  ok := pl_private.hash_eq(provided, coalesce(h, dummy)) and h is not null and p_key is not null
        and length(p_key) >= 16 and length(p_key) <= 200;
  if ok then return true; end if;
  insert into pl_private.rate_limits as r (bucket, window_start, hits) values ('badkey:' || ip, w, 1)
    on conflict (bucket, window_start) do update set hits = r.hits + 1;
  insert into pl_private.rate_limits as r (bucket, window_start, hits) values ('badkey:league:' || lid || ':' || ip, w, 1)
    on conflict (bucket, window_start) do update set hits = r.hits + 1;
  return false;
end $$;

create or replace function pl_private.league_denied() returns jsonb language sql immutable set search_path = '' as $$
  select jsonb_build_object('error', 'League organizer link required for that.', 'status', 403) $$;

-- ---------- create
create or replace function pl_private.create_league(p_name text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_id text := encode(extensions.gen_random_bytes(16), 'hex');
  v_key text := translate(encode(extensions.gen_random_bytes(18), 'base64'), '+/', '-_');
  v_name text := coalesce(nullif(pl_private.clean_name(p_name, 60), ''), 'League');
begin
  perform pl_private.rate('lcreate:' || pl_private.client_ip(), 20, 3600);
  perform pl_private.rate('lcreate:all', 300, 3600);
  if pl_private.name_blocked(v_name) then
    raise exception 'Please choose a different league name.' using errcode = 'P0400';
  end if;
  insert into pl_private.leagues (id, name, admin_key_hash, state)
    values (v_id, v_name, pl_private.key_hash(v_key), jsonb_build_object('weeks', '[]'::jsonb, 'merges', '[]'::jsonb, 'view', 'points'));
  if random() < 0.05 then perform pl_private.housekeeping(); end if;
  return jsonb_build_object('id', v_id, 'key', v_key);
end $$;

-- ---------- read (public: same as each week's spectator link). Each week carries only what standings need.
create or replace function pl_private.league_weeks(p_state jsonb) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(
    case when s.id is not null then jsonb_build_object('sid', w ->> 'sid', 'n', o, 'status', 'ok', 'name', s.name,
                'ended', coalesce((s.state ->> 'ended') in ('true', 't'), false),
                'created', (extract(epoch from s.created_at) * 1000)::bigint,
                'updated', (extract(epoch from s.updated_at) * 1000)::bigint, 'version', s.version,
                'data', jsonb_build_object('players', coalesce(s.state -> 'players', '[]'::jsonb), 'rounds', coalesce(s.state -> 'rounds', '[]'::jsonb),
                                           'teams', coalesce(s.state -> 'teams', '[]'::jsonb), 'settings', coalesce(s.state -> 'settings', '{}'::jsonb)))
         else jsonb_build_object('sid', w ->> 'sid', 'n', o, 'status', 'removed') end
    order by o), '[]'::jsonb)
  from jsonb_array_elements(coalesce(p_state -> 'weeks', '[]'::jsonb)) with ordinality y(w, o)
  left join pl_private.sessions s on s.id = (w ->> 'sid')
$$;

create or replace function pl_private.get_league(p_id text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare l pl_private.leagues; g text := pl_private.league_gate(p_id);
begin
  if g = 'ok' then
    select * into l from pl_private.leagues where id = p_id;
    if found then
      return jsonb_build_object('id', l.id, 'name', l.name, 'version', l.version,
        'view', coalesce(l.state ->> 'view', 'points'), 'merges', coalesce(l.state -> 'merges', '[]'::jsonb),
        'weeks', pl_private.league_weeks(l.state),
        'updated', (extract(epoch from l.updated_at) * 1000)::bigint,
        'serverTime', (extract(epoch from now()) * 1000)::bigint);
    end if;
    return null;
  end if;
  if g like 'deleted:%' then
    return jsonb_build_object('id', p_id, 'deleted', true, 'reason', substr(g, 9), 'message', pl_private.league_removed_msg(substr(g, 9)));
  end if;
  if g = 'locked' then return jsonb_build_object('error', pl_private.locked_msg(), 'status', 429, 'code', 'locked'); end if;
  return null;
end $$;

-- Home list check: up to 30 league ids, same miss/lockout rules.
create or replace function pl_private.league_status(p_ids text[]) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare x text; g text; v_out jsonb := '[]'::jsonb; v_name text;
begin
  if p_ids is null or cardinality(p_ids) > 30 then
    return jsonb_build_object('error', 'Too many leagues to check at once.', 'status', 400);
  end if;
  perform pl_private.rate('lstatus:' || pl_private.client_ip(), 60, 600);
  foreach x in array (select coalesce(array_agg(distinct left(i, 64)), '{}') from unnest(p_ids) i) loop
    g := pl_private.league_gate(x);
    if g = 'ok' then
      select name into v_name from pl_private.leagues where id = x;
      v_out := v_out || jsonb_build_array(jsonb_build_object('id', x, 'status', 'ok', 'name', v_name));
    elsif g like 'deleted:%' then
      v_out := v_out || jsonb_build_array(jsonb_build_object('id', x, 'status', 'deleted', 'reason', substr(g, 9)));
    else
      v_out := v_out || jsonb_build_array(jsonb_build_object('id', x, 'status', g));
    end if;
  end loop;
  return jsonb_build_object('rows', v_out);
end $$;

-- ---------- organizer writes
-- Name, official view, name merges and week order. Weeks can only be reordered here (added with add_week, removed with
-- remove_week). Optimistic version check like admin_save.
create or replace function pl_private.league_save(p_id text, p_key text, p_expected_version integer, p_name text,
  p_view text, p_merges jsonb, p_order text[]) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare l pl_private.leagues; st jsonb; v_name text; m jsonb := '[]'::jsonb; e jsonb; f text; t text; cur text[];
begin
  if not pl_private.league_admin_ok(p_id, p_key) then return pl_private.league_denied(); end if;
  perform pl_private.rate('lsave:' || p_id, 120, 60);
  select * into l from pl_private.leagues where id = p_id for update;
  if not found then raise exception 'League not found.' using errcode = 'P0404'; end if;
  if p_expected_version is not null and l.version <> p_expected_version then
    return jsonb_build_object('conflict', true, 'version', l.version);
  end if;
  st := l.state; v_name := l.name;
  if p_name is not null then
    v_name := coalesce(nullif(pl_private.clean_name(p_name, 60), ''), l.name);
    if v_name is distinct from l.name and pl_private.name_blocked(v_name) then
      raise exception 'Please choose a different league name.' using errcode = 'P0400';
    end if;
  end if;
  if p_view is not null then
    if p_view not in ('points', 'tiers') then raise exception 'Unknown standings view.' using errcode = 'P0400'; end if;
    st := jsonb_set(st, '{view}', to_jsonb(p_view));
  end if;
  if p_merges is not null then
    if jsonb_typeof(p_merges) <> 'array' or jsonb_array_length(p_merges) > 200 then
      raise exception 'Too many name merges.' using errcode = 'P0400';
    end if;
    for e in select x from jsonb_array_elements(p_merges) x loop
      if jsonb_typeof(e) <> 'object' then continue; end if;
      f := pl_private.name_key(e ->> 'from'); t := pl_private.name_key(e ->> 'to');
      if f = '' or t = '' or f = t then continue; end if;
      m := (select coalesce(jsonb_agg(x), '[]'::jsonb) from jsonb_array_elements(m) x where x ->> 'from' <> f)
           || jsonb_build_array(jsonb_build_object('from', f, 'to', t));
    end loop;
    st := jsonb_set(st, '{merges}', m);
  end if;
  if p_order is not null then
    select coalesce(array_agg(w ->> 'sid' order by o), '{}') into cur from jsonb_array_elements(st -> 'weeks') with ordinality y(w, o);
    if cardinality(p_order) <> cardinality(cur) or exists (select 1 from unnest(p_order) x where not (x = any (cur)))
       or (select count(distinct x) from unnest(p_order) x) <> cardinality(cur) then
      raise exception 'Week order does not match this league''s weeks.' using errcode = 'P0400';
    end if;
    st := jsonb_set(st, '{weeks}', (select coalesce(jsonb_agg(w order by array_position(p_order, w ->> 'sid')), '[]'::jsonb)
                                      from jsonb_array_elements(st -> 'weeks') w));
  end if;
  update pl_private.leagues set state = st, name = v_name, version = l.version + 1, updated_at = now() where id = p_id;
  return jsonb_build_object('ok', true, 'version', l.version + 1, 'name', v_name);
end $$;

-- Add a week: needs the league key AND the session's own organizer key (checked with the normal session key rules).
create or replace function pl_private.league_add_week(p_id text, p_key text, p_sid text, p_skey text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare l pl_private.leagues;
begin
  if not pl_private.league_admin_ok(p_id, p_key) then return pl_private.league_denied(); end if;
  perform pl_private.rate('lweek:' || p_id, 60, 3600);
  if not pl_private.id_ok(p_sid) then return jsonb_build_object('error', 'That is not a session link.', 'status', 400); end if;
  if not pl_private.admin_ok(p_sid, p_skey) then
    return jsonb_build_object('error', 'That session''s organizer link is not valid. Use the full organizer link (it ends in ?key=…).', 'status', 403);
  end if;
  select * into l from pl_private.leagues where id = p_id for update;
  if not found then raise exception 'League not found.' using errcode = 'P0404'; end if;
  if exists (select 1 from jsonb_array_elements(l.state -> 'weeks') w where w ->> 'sid' = p_sid) then
    return jsonb_build_object('error', 'That session is already a week in this league.', 'status', 409);
  end if;
  if jsonb_array_length(l.state -> 'weeks') >= 20 then
    return jsonb_build_object('error', 'A league can have up to 20 weeks.', 'status', 400);
  end if;
  update pl_private.leagues
     set state = jsonb_set(state, '{weeks}', (state -> 'weeks') || jsonb_build_array(jsonb_build_object('sid', p_sid, 'added', (extract(epoch from now()) * 1000)::bigint))),
         version = version + 1, updated_at = now()
   where id = p_id;
  return jsonb_build_object('ok', true, 'version', l.version + 1, 'weeks', jsonb_array_length(l.state -> 'weeks') + 1);
end $$;

-- Remove a week from the league (the session itself is not touched).
create or replace function pl_private.league_remove_week(p_id text, p_key text, p_sid text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare l pl_private.leagues;
begin
  if not pl_private.league_admin_ok(p_id, p_key) then return pl_private.league_denied(); end if;
  perform pl_private.rate('lweek:' || p_id, 60, 3600);
  select * into l from pl_private.leagues where id = p_id for update;
  if not found then raise exception 'League not found.' using errcode = 'P0404'; end if;
  if not exists (select 1 from jsonb_array_elements(l.state -> 'weeks') w where w ->> 'sid' = p_sid) then
    return jsonb_build_object('error', 'That session is not a week in this league.', 'status', 404);
  end if;
  update pl_private.leagues
     set state = jsonb_set(state, '{weeks}', (select coalesce(jsonb_agg(w order by o), '[]'::jsonb)
                                                from jsonb_array_elements(state -> 'weeks') with ordinality y(w, o) where w ->> 'sid' <> p_sid)),
         version = version + 1, updated_at = now()
   where id = p_id;
  return jsonb_build_object('ok', true, 'version', l.version + 1);
end $$;

-- ---------- delete: soft (48-hour backup, owner can restore) or hard; both leave a permanent tombstone and an audit row.
create or replace function pl_private.league_soft_delete(p_id text, p_actor text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare l pl_private.leagues;
begin
  select * into l from pl_private.leagues where id = p_id for update;
  if not found then return false; end if;
  insert into pl_private.deleted_leagues (id, name, admin_key_hash, state, version, created_at, updated_at, deleted_at, deleted_by)
    values (l.id, l.name, l.admin_key_hash, l.state, l.version, l.created_at, l.updated_at, now(), p_actor)
    on conflict (id) do update set name = excluded.name, admin_key_hash = excluded.admin_key_hash, state = excluded.state,
      version = excluded.version, created_at = excluded.created_at, updated_at = excluded.updated_at,
      deleted_at = excluded.deleted_at, deleted_by = excluded.deleted_by;
  insert into pl_private.league_tombstones (id, deleted_at, reason) values (p_id, now(), p_actor)
    on conflict (id) do update set deleted_at = now(), reason = excluded.reason;
  insert into pl_private.delete_audit (session_id, actor, ip_hash, kind) values (p_id, p_actor, pl_private.ip_fingerprint(), 'league');
  delete from pl_private.leagues where id = p_id;
  return true;
end $$;

create or replace function pl_private.league_hard_delete(p_id text, p_actor text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare live boolean; backed boolean;
begin
  live := exists (select 1 from pl_private.leagues where id = p_id);
  backed := exists (select 1 from pl_private.deleted_leagues where id = p_id);
  if not live and not backed then return false; end if;
  insert into pl_private.league_tombstones (id, deleted_at, reason) values (p_id, now(), p_actor) on conflict (id) do nothing;
  insert into pl_private.delete_audit (session_id, actor, ip_hash, kind) values (p_id, p_actor, pl_private.ip_fingerprint(), 'league');
  delete from pl_private.leagues where id = p_id;
  delete from pl_private.deleted_leagues where id = p_id;
  return true;
end $$;

create or replace function pl_private.delete_league(p_id text, p_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if not pl_private.league_id_ok(p_id) then return jsonb_build_object('error', 'Bad league id.', 'status', 400); end if;
  perform pl_private.rate('delete:' || pl_private.client_ip(), 20, 3600);
  perform pl_private.rate('ldelete:' || p_id, 15, 3600);
  if not pl_private.league_admin_ok(p_id, p_key) then return pl_private.league_denied(); end if;
  if not pl_private.league_soft_delete(p_id, 'organizer') then return jsonb_build_object('error', 'League not found', 'status', 404); end if;
  return jsonb_build_object('ok', true, 'deleted', true);
end $$;

-- ---------- housekeeping: previous body (008) + league backups and 120-day league expiry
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
  delete from pl_private.deleted_leagues where deleted_at < now() - interval '48 hours';
  insert into pl_private.league_tombstones (id, deleted_at, reason)
    select id, now(), 'expired' from pl_private.leagues where updated_at < now() - interval '120 days'
    on conflict (id) do nothing;
  delete from pl_private.leagues where updated_at < now() - interval '120 days';
  delete from pl_private.rate_limits where window_start < now() - interval '1 day';
end $$;

-- ---------- public wrappers (the only API surface)
create or replace function public.pl_create_league(p_name text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.create_league(p_name);
exception when sqlstate 'P0400' or sqlstate 'P0429' then return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;

create or replace function public.pl_get_league(p_id text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin return pl_private.get_league(p_id);
end $$;

create or replace function public.pl_league_status(p_ids text[]) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin return pl_private.league_status(p_ids);
exception when sqlstate 'P0400' or sqlstate 'P0429' then return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;

create or replace function public.pl_check_league_key(p_id text, p_key text) returns boolean
language plpgsql security definer set search_path = '' as $$
begin return pl_private.league_admin_ok(p_id, p_key);
end $$;

create or replace function public.pl_league_save(p_id text, p_key text, p_expected_version integer default null, p_name text default null,
  p_view text default null, p_merges jsonb default null, p_order text[] default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.league_save(p_id, p_key, p_expected_version, p_name, p_view, p_merges, p_order);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;

create or replace function public.pl_league_add_week(p_id text, p_key text, p_sid text, p_skey text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.league_add_week(p_id, p_key, p_sid, p_skey);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;

create or replace function public.pl_league_remove_week(p_id text, p_key text, p_sid text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.league_remove_week(p_id, p_key, p_sid);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;

create or replace function public.pl_delete_league(p_id text, p_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.delete_league(p_id, p_key);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;

-- ---------- owner RPCs
create or replace function public.pl_owner_list_leagues(p_key text, p_limit integer default 50, p_offset integer default 0,
  p_search text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c integer; v_limit integer; v_off integer; v_q text; v_total integer; v_rows jsonb;
begin
  c := pl_private.owner_ok(p_key);
  if c <> 0 then return pl_private.owner_denied(c); end if;
  v_limit := least(greatest(coalesce(p_limit, 50), 1), 100);
  v_off := greatest(coalesce(p_offset, 0), 0);
  v_q := lower(left(coalesce(p_search, ''), 60));
  select count(*) into v_total from pl_private.leagues l where v_q = '' or strpos(lower(l.name), v_q) > 0 or strpos(l.id, v_q) > 0;
  select coalesce(jsonb_agg(r order by (r ->> 'created')::bigint desc), '[]'::jsonb) into v_rows from (
    select jsonb_build_object('id', l.id, 'name', l.name, 'version', l.version,
             'weeks', jsonb_array_length(coalesce(l.state -> 'weeks', '[]'::jsonb)),
             'weekIds', (select coalesce(jsonb_agg(w ->> 'sid' order by o), '[]'::jsonb) from jsonb_array_elements(coalesce(l.state -> 'weeks', '[]'::jsonb)) with ordinality y(w, o)),
             'view', coalesce(l.state ->> 'view', 'points'),
             'merges', jsonb_array_length(coalesce(l.state -> 'merges', '[]'::jsonb)),
             'created', (extract(epoch from l.created_at) * 1000)::bigint,
             'updated', (extract(epoch from l.updated_at) * 1000)::bigint) r
      from pl_private.leagues l
     where v_q = '' or strpos(lower(l.name), v_q) > 0 or strpos(l.id, v_q) > 0
     order by l.created_at desc limit v_limit offset v_off) x;
  return jsonb_build_object('rows', v_rows, 'total', v_total, 'serverTime', (extract(epoch from now()) * 1000)::bigint);
end $$;

create or replace function public.pl_owner_delete_league(p_key text, p_id text, p_permanent boolean default false) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c integer;
begin
  c := pl_private.owner_ok(p_key);
  if c <> 0 then return pl_private.owner_denied(c); end if;
  if not pl_private.league_id_ok(p_id) then return jsonb_build_object('error', 'Bad league id.', 'status', 400); end if;
  if coalesce(p_permanent, false) then
    if not pl_private.league_hard_delete(p_id, 'owner') then return jsonb_build_object('error', 'League not found', 'status', 404); end if;
    return jsonb_build_object('ok', true, 'deleted', true, 'permanent', true);
  end if;
  if not pl_private.league_soft_delete(p_id, 'owner') then return jsonb_build_object('error', 'League not found', 'status', 404); end if;
  return jsonb_build_object('ok', true, 'deleted', true, 'permanent', false,
    'restorableUntil', (extract(epoch from now() + interval '48 hours') * 1000)::bigint);
end $$;

create or replace function public.pl_owner_restore_league(p_key text, p_id text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c integer; b pl_private.deleted_leagues;
begin
  c := pl_private.owner_ok(p_key);
  if c <> 0 then return pl_private.owner_denied(c); end if;
  if not pl_private.league_id_ok(p_id) then return jsonb_build_object('error', 'Bad league id.', 'status', 400); end if;
  select * into b from pl_private.deleted_leagues where id = p_id for update;
  if not found or b.deleted_at < now() - interval '48 hours' then
    return jsonb_build_object('error', 'No backup to restore. Backups are kept for 48 hours.', 'status', 404);
  end if;
  if exists (select 1 from pl_private.leagues where id = p_id) then
    return jsonb_build_object('error', 'That league already exists.', 'status', 409);
  end if;
  insert into pl_private.leagues (id, name, admin_key_hash, state, version, created_at, updated_at)
    values (b.id, b.name, b.admin_key_hash, b.state, b.version + 1, b.created_at, now());
  delete from pl_private.league_tombstones where id = p_id;
  delete from pl_private.deleted_leagues where id = p_id;
  return jsonb_build_object('ok', true, 'restored', true, 'id', p_id, 'version', b.version + 1);
end $$;

create or replace function public.pl_owner_list_deleted_leagues(p_key text) returns jsonb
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
      'weeks', jsonb_array_length(coalesce(d.state -> 'weeks', '[]'::jsonb)),
      'audit', (select coalesce(jsonb_agg(jsonb_build_object('at', (extract(epoch from a.deleted_at) * 1000)::bigint,
                                 'who', a.actor, 'fp', left(a.ip_hash, 8)) order by a.deleted_at desc), '[]'::jsonb)
                  from pl_private.delete_audit a where a.session_id = d.id and a.kind = 'league')
    ) order by d.deleted_at desc), '[]'::jsonb)
    into v_rows
    from pl_private.deleted_leagues d where d.deleted_at >= now() - interval '48 hours';
  return jsonb_build_object('rows', v_rows, 'serverTime', (extract(epoch from now()) * 1000)::bigint);
end $$;

-- ---------- privileges: pl_private stays closed; only the public wrappers are callable by API roles
revoke all on all functions in schema pl_private from public, anon, authenticated;
revoke all on all tables in schema pl_private from public, anon, authenticated;
revoke all on function public.pl_create_league(text), public.pl_get_league(text), public.pl_league_status(text[]),
  public.pl_check_league_key(text, text), public.pl_league_save(text, text, integer, text, text, jsonb, text[]),
  public.pl_league_add_week(text, text, text, text), public.pl_league_remove_week(text, text, text), public.pl_delete_league(text, text),
  public.pl_owner_list_leagues(text, integer, integer, text), public.pl_owner_delete_league(text, text, boolean),
  public.pl_owner_restore_league(text, text), public.pl_owner_list_deleted_leagues(text) from public;
grant execute on function public.pl_create_league(text), public.pl_get_league(text), public.pl_league_status(text[]),
  public.pl_check_league_key(text, text), public.pl_league_save(text, text, integer, text, text, jsonb, text[]),
  public.pl_league_add_week(text, text, text, text), public.pl_league_remove_week(text, text, text), public.pl_delete_league(text, text),
  public.pl_owner_list_leagues(text, integer, integer, text), public.pl_owner_delete_league(text, text, boolean),
  public.pl_owner_restore_league(text, text), public.pl_owner_list_deleted_leagues(text) to anon, authenticated;
