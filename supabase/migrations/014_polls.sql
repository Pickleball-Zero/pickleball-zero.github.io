-- 014: "Find a time" availability polls, dated sessions on the home list.
-- A poll collects the hours people are usually free (Sunday-Saturday, 8 AM-10 PM, one-hour slots 0..97 = day*14 + hour-8).
-- The organizer sees a heatmap and creates normal sessions from the poll; responders then see those sessions on their own
-- device and can register with one tap (reuses pl_private.register_player from 013).
-- Same security model as sessions and leagues: tables in pl_private with RLS deny-all; the only API is public SECURITY
-- DEFINER wrappers with an empty search_path; 32-hex ids; only hashes of organizer keys and responder tokens are stored; bad
-- links share the session miss counter and 5-minute lockout; wrong keys share the wrong-key budget; names are cleaned and the
-- blocklist applies; deletes leave a tombstone, a 48-hour backup the owner can restore, and an audit row.
-- Invite-only: there is no list or search; a poll is reachable only by its id (the link), and its sessions only through the
-- poll or their own links. Additive: new tables and functions; session_status gains extra fields (old clients ignore them);
-- housekeeping gains poll cleanup; delete_audit.kind accepts 'poll'. No secrets in this file.

-- ---------- tables
create table if not exists pl_private.polls (
  id text primary key check (id ~ '^[a-f0-9]{32}$'),
  name text not null check (char_length(name) between 1 and 60),
  admin_key_hash text not null,
  -- {"minPlayers":4, "sessions":[{"sid":"<session id>","pcode":"<player code>","added":<ms>}]}
  state jsonb not null,
  version integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table if not exists pl_private.poll_responses (
  poll_id text not null references pl_private.polls (id) on delete cascade,
  rid text not null check (rid ~ '^[A-Za-z0-9]{10,16}$'),
  token_hash text not null,
  name text not null check (char_length(name) between 1 and 30),
  slots smallint[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (poll_id, rid)
);
create index if not exists poll_responses_token_idx on pl_private.poll_responses (poll_id, token_hash);
create table if not exists pl_private.poll_tombstones (
  id text primary key check (id ~ '^[a-f0-9]{32}$'),
  deleted_at timestamptz not null default now(),
  reason text not null default 'organizer' check (reason in ('organizer', 'owner', 'expired'))
);
create table if not exists pl_private.deleted_polls (
  id text primary key check (id ~ '^[a-f0-9]{32}$'),
  name text not null,
  admin_key_hash text not null,
  state jsonb not null,
  responses jsonb not null default '[]'::jsonb,
  version integer not null,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  deleted_at timestamptz not null default now(),
  deleted_by text not null check (deleted_by in ('organizer', 'owner'))
);
create index if not exists deleted_polls_deleted_at_idx on pl_private.deleted_polls (deleted_at);
create index if not exists polls_updated_at_idx on pl_private.polls (updated_at);

alter table pl_private.delete_audit drop constraint if exists delete_audit_kind_check;
alter table pl_private.delete_audit add constraint delete_audit_kind_check check (kind in ('session', 'league', 'poll'));

do $$
declare t text;
begin
  foreach t in array array['polls', 'poll_responses', 'poll_tombstones', 'deleted_polls'] loop
    execute format('alter table pl_private.%I enable row level security', t);
    execute format('revoke all on table pl_private.%I from public, anon, authenticated', t);
    execute format('drop policy if exists deny_api_roles on pl_private.%I', t);
    execute format('create policy deny_api_roles on pl_private.%I as restrictive for all to anon, authenticated using (false) with check (false)', t);
  end loop;
end $$;

-- ---------- helpers
create or replace function pl_private.poll_id_ok(p_id text) returns boolean
language sql immutable set search_path = '' as $$ select p_id is not null and p_id ~ '^[a-f0-9]{32}$' $$;

create or replace function pl_private.poll_removed_msg(p_reason text) returns text language sql immutable set search_path = '' as $$
  select case when p_reason = 'expired' then 'This poll expired after 120 days without changes.'
              else 'This poll was removed by the organizer.' end $$;

-- Same rules and the SAME miss/lockout buckets as sessions and leagues: 5 misses per IP per minute -> 5-minute lockout.
create or replace function pl_private.poll_gate(p_id text) returns text
language plpgsql volatile security definer set search_path = '' as $$
declare
  ip text := pl_private.client_ip();
  w timestamptz := to_timestamp(floor(extract(epoch from now()) / 60) * 60);
  n integer; r text; good boolean := pl_private.poll_id_ok(p_id);
begin
  if good then
    select reason into r from pl_private.poll_tombstones where id = p_id;
    if found then return 'deleted:' || r; end if;
  end if;
  if exists (select 1 from pl_private.rate_limits where bucket = 'misslock:' || ip and window_start > now() - interval '5 minutes') then
    return 'locked';
  end if;
  if good and exists (select 1 from pl_private.polls where id = p_id) then return 'ok'; end if;
  insert into pl_private.rate_limits as rl (bucket, window_start, hits) values ('miss:' || ip, w, 1)
    on conflict (bucket, window_start) do update set hits = rl.hits + 1 returning hits into n;
  if n >= 5 then
    insert into pl_private.rate_limits (bucket, window_start, hits) values ('misslock:' || ip, now(), 1)
      on conflict (bucket, window_start) do nothing;
  end if;
  return 'missing';
end $$;

-- Poll organizer key check. Never raises, so failed-attempt counters commit. Shares the per-IP wrong-key budget
-- (30 per 10 minutes) and adds 10 per poll per IP.
create or replace function pl_private.poll_admin_ok(p_id text, p_key text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  h text; provided text;
  dummy text := encode(extensions.digest(convert_to('pz-dummy-poll-hash-v1', 'UTF8'), 'sha256'), 'hex');
  w timestamptz := to_timestamp(floor(extract(epoch from now()) / 600) * 600);
  n integer; n2 integer; ok boolean;
  ip text := pl_private.client_ip();
  pid text := case when pl_private.poll_id_ok(p_id) then p_id else 'invalid' end;
begin
  select hits into n from pl_private.rate_limits where bucket = 'badkey:' || ip and window_start = w;
  select hits into n2 from pl_private.rate_limits where bucket = 'badkey:poll:' || pid || ':' || ip and window_start = w;
  if coalesce(n, 0) >= 30 or coalesce(n2, 0) >= 10 then return false; end if;
  provided := pl_private.key_hash(left(coalesce(p_key, ''), 200));
  if pl_private.poll_id_ok(p_id) then select admin_key_hash into h from pl_private.polls where id = p_id; end if;
  ok := pl_private.hash_eq(provided, coalesce(h, dummy)) and h is not null and p_key is not null
        and length(p_key) >= 16 and length(p_key) <= 200;
  if ok then return true; end if;
  insert into pl_private.rate_limits as r (bucket, window_start, hits) values ('badkey:' || ip, w, 1)
    on conflict (bucket, window_start) do update set hits = r.hits + 1;
  insert into pl_private.rate_limits as r (bucket, window_start, hits) values ('badkey:poll:' || pid || ':' || ip, w, 1)
    on conflict (bucket, window_start) do update set hits = r.hits + 1;
  return false;
end $$;

create or replace function pl_private.poll_denied() returns jsonb language sql immutable set search_path = '' as $$
  select jsonb_build_object('error', 'Poll organizer link required for that.', 'status', 403) $$;

-- The responder row for a token (null when the token is missing or wrong). Wrong tokens are rate limited per IP.
create or replace function pl_private.poll_responder(p_id text, p_token text) returns pl_private.poll_responses
language plpgsql security definer set search_path = '' as $$
declare r pl_private.poll_responses;
begin
  if p_token is null or p_token !~ '^[A-Za-z0-9_-]{24,64}$' then return null; end if;
  select * into r from pl_private.poll_responses where poll_id = p_id and token_hash = pl_private.key_hash(p_token);
  if not found then
    insert into pl_private.rate_limits as rl (bucket, window_start, hits)
      values ('badkey:' || pl_private.client_ip(), to_timestamp(floor(extract(epoch from now()) / 600) * 600), 1)
      on conflict (bucket, window_start) do update set hits = rl.hits + 1;
    return null;
  end if;
  return r;
end $$;

-- Hours as slot numbers 0..97; duplicates removed, sorted.
create or replace function pl_private.poll_slots(p_slots integer[]) returns smallint[]
language plpgsql immutable set search_path = '' as $$
begin
  if p_slots is null then return '{}'::smallint[]; end if;
  if cardinality(p_slots) > 98 or exists (select 1 from unnest(p_slots) x where x is null or x < 0 or x > 97) then
    raise exception 'Bad hours.' using errcode = 'P0400';
  end if;
  return (select coalesce(array_agg(distinct x::smallint order by x::smallint), '{}'::smallint[]) from unnest(p_slots) x);
end $$;

-- Sessions created from a poll, with what the home list needs (date, time, ended, started). The player code is included
-- only for the organizer or a responder (p_full).
create or replace function pl_private.poll_session_rows(p_state jsonb, p_full boolean) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(
    case when s.id is not null then jsonb_build_object('sid', w ->> 'sid', 'status', 'ok', 'name', s.name,
                'date', s.state ->> 'date', 'time', s.state ->> 'time',
                'ended', coalesce((s.state ->> 'ended') in ('true', 't'), false),
                'started', exists (select 1 from jsonb_array_elements(coalesce(s.state -> 'rounds', '[]'::jsonb)) r where r ->> 'status' <> 'upcoming'),
                'regOpen', coalesce((s.state -> 'settings' ->> 'regOpen') <> 'false', true),
                'added', (w ->> 'added')::bigint)
              || case when p_full then jsonb_build_object('pcode', w ->> 'pcode') else '{}'::jsonb end
         else jsonb_build_object('sid', w ->> 'sid', 'status', 'removed') end
    order by o), '[]'::jsonb)
  from jsonb_array_elements(coalesce(p_state -> 'sessions', '[]'::jsonb)) with ordinality y(w, o)
  left join pl_private.sessions s on s.id = (w ->> 'sid')
$$;

-- ---------- create
create or replace function pl_private.create_poll(p_name text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_id text := encode(extensions.gen_random_bytes(16), 'hex');
  v_key text := translate(encode(extensions.gen_random_bytes(18), 'base64'), '+/', '-_');
  v_name text := coalesce(nullif(pl_private.clean_name(p_name, 60), ''), 'Find a time');
begin
  perform pl_private.rate('pcreate:' || pl_private.client_ip(), 20, 3600);
  perform pl_private.rate('pcreate:all', 300, 3600);
  if pl_private.name_blocked(v_name) then raise exception 'Please choose a different poll name.' using errcode = 'P0400'; end if;
  insert into pl_private.polls (id, name, admin_key_hash, state)
    values (v_id, v_name, pl_private.key_hash(v_key), jsonb_build_object('minPlayers', 4, 'sessions', '[]'::jsonb));
  if random() < 0.05 then perform pl_private.housekeeping(); end if;
  return jsonb_build_object('id', v_id, 'key', v_key);
end $$;

-- ---------- read
-- Anyone with the poll link: name, target, number of responses, sessions (no player codes). With this device's responder
-- token: also its own response and the player codes, so it can open or join those sessions.
create or replace function pl_private.get_poll(p_id text, p_token text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare p pl_private.polls; g text := pl_private.poll_gate(p_id); me pl_private.poll_responses; n integer;
begin
  if g = 'ok' then
    select * into p from pl_private.polls where id = p_id;
    if p_token is not null then
      perform pl_private.rate('ptok:' || pl_private.client_ip(), 120, 600);
      me := pl_private.poll_responder(p_id, p_token);
    end if;
    select count(*) into n from pl_private.poll_responses where poll_id = p_id;
    return jsonb_build_object('id', p.id, 'name', p.name, 'version', p.version,
      'minPlayers', coalesce((p.state ->> 'minPlayers')::int, 4), 'responses', n,
      'sessions', pl_private.poll_session_rows(p.state, me.rid is not null),
      'me', case when me.rid is null then null else jsonb_build_object('rid', me.rid, 'name', me.name, 'slots', to_jsonb(me.slots)) end,
      'serverTime', (extract(epoch from now()) * 1000)::bigint);
  end if;
  if g like 'deleted:%' then
    return jsonb_build_object('id', p_id, 'deleted', true, 'reason', substr(g, 9), 'message', pl_private.poll_removed_msg(substr(g, 9)));
  end if;
  if g = 'locked' then return jsonb_build_object('error', pl_private.locked_msg(), 'status', 429, 'code', 'locked'); end if;
  return null;
end $$;

-- Organizer: everything, including every response for the heatmap.
create or replace function pl_private.get_poll_admin(p_id text, p_key text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare p pl_private.polls; g text := pl_private.poll_gate(p_id);
begin
  if g like 'deleted:%' then
    return jsonb_build_object('id', p_id, 'deleted', true, 'reason', substr(g, 9), 'message', pl_private.poll_removed_msg(substr(g, 9)));
  end if;
  if g = 'locked' then return jsonb_build_object('error', pl_private.locked_msg(), 'status', 429, 'code', 'locked'); end if;
  if g <> 'ok' then return null; end if;
  if not pl_private.poll_admin_ok(p_id, p_key) then return pl_private.poll_denied(); end if;
  select * into p from pl_private.polls where id = p_id;
  return jsonb_build_object('id', p.id, 'name', p.name, 'version', p.version,
    'minPlayers', coalesce((p.state ->> 'minPlayers')::int, 4),
    'sessions', pl_private.poll_session_rows(p.state, true),
    'list', (select coalesce(jsonb_agg(jsonb_build_object('rid', r.rid, 'name', r.name, 'slots', to_jsonb(r.slots),
               'updated', (extract(epoch from r.updated_at) * 1000)::bigint) order by r.created_at), '[]'::jsonb)
             from pl_private.poll_responses r where r.poll_id = p_id),
    'serverTime', (extract(epoch from now()) * 1000)::bigint);
end $$;

-- Home list: up to 30 polls with this device's tokens ([{"id":..,"token":..}]), same miss/lockout rules.
create or replace function pl_private.poll_status(p_items jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare e jsonb; x text; g text; v_out jsonb := '[]'::jsonb; p pl_private.polls; me pl_private.poll_responses;
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) > 30 then
    return jsonb_build_object('error', 'Too many polls to check at once.', 'status', 400);
  end if;
  perform pl_private.rate('pstatus:' || pl_private.client_ip(), 60, 600);
  for e in select v from jsonb_array_elements(p_items) v loop
    if jsonb_typeof(e) <> 'object' then continue; end if;
    x := left(coalesce(e ->> 'id', ''), 64);
    g := pl_private.poll_gate(x);
    if g = 'ok' then
      select * into p from pl_private.polls where id = x;
      me := null;
      if e ->> 'token' is not null then me := pl_private.poll_responder(x, e ->> 'token'); end if;
      v_out := v_out || jsonb_build_array(jsonb_build_object('id', x, 'status', 'ok', 'name', p.name,
        'responded', me.rid is not null, 'sessions', case when me.rid is not null then pl_private.poll_session_rows(p.state, true) else '[]'::jsonb end));
    elsif g like 'deleted:%' then
      v_out := v_out || jsonb_build_array(jsonb_build_object('id', x, 'status', 'deleted', 'reason', substr(g, 9)));
    else
      v_out := v_out || jsonb_build_array(jsonb_build_object('id', x, 'status', g));
    end if;
  end loop;
  return jsonb_build_object('rows', v_out);
end $$;

-- ---------- responders
-- New response (no token): name + hours, returns a token kept on this device. With a token: edit that response.
create or replace function pl_private.poll_respond(p_id text, p_token text, p_name text, p_slots integer[]) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  g text; v_name text := pl_private.clean_name(p_name, 30); v_slots smallint[]; me pl_private.poll_responses;
  v_rid text; v_tok text; n integer;
begin
  perform pl_private.rate('presp:' || pl_private.client_ip(), 30, 600);
  perform pl_private.rate('presp:poll:' || left(coalesce(p_id, ''), 40), 300, 600);
  g := pl_private.poll_gate(p_id);
  if g = 'locked' then return jsonb_build_object('error', pl_private.locked_msg(), 'status', 429); end if;
  if g like 'deleted:%' then return jsonb_build_object('error', pl_private.poll_removed_msg(substr(g, 9)), 'status', 410); end if;
  if g <> 'ok' then return jsonb_build_object('error', 'Poll not found.', 'status', 404); end if;
  if v_name is null or v_name = '' then raise exception 'Type your name.' using errcode = 'P0400'; end if;
  if char_length(v_name) < 2 then raise exception 'Use at least 2 characters.' using errcode = 'P0400'; end if;
  if pl_private.name_blocked(v_name) then raise exception 'Please choose a different name.' using errcode = 'P0400'; end if;
  v_slots := pl_private.poll_slots(p_slots);
  perform 1 from pl_private.polls where id = p_id for update;
  if p_token is not null then
    me := pl_private.poll_responder(p_id, p_token);
    if me.rid is null then return jsonb_build_object('error', 'This device''s answer was not found. Send it again as new.', 'status', 403, 'code', 'token'); end if;
    if exists (select 1 from pl_private.poll_responses where poll_id = p_id and rid <> me.rid and lower(name) = lower(v_name)) then
      raise exception 'Someone already answered with that name. Add your last initial.' using errcode = 'P0409';
    end if;
    update pl_private.poll_responses set name = v_name, slots = v_slots, updated_at = now() where poll_id = p_id and rid = me.rid;
    update pl_private.polls set updated_at = now() where id = p_id;
    return jsonb_build_object('ok', true, 'rid', me.rid, 'name', v_name, 'updated', true);
  end if;
  if exists (select 1 from pl_private.poll_responses where poll_id = p_id and lower(name) = lower(v_name)) then
    raise exception 'Someone already answered with that name. Add your last initial.' using errcode = 'P0409';
  end if;
  select count(*) into n from pl_private.poll_responses where poll_id = p_id;
  if n >= 200 then raise exception 'This poll is full.' using errcode = 'P0409'; end if;
  v_rid := substr(translate(encode(extensions.gen_random_bytes(12), 'base64'), '+/=', 'abc'), 1, 12);
  v_tok := translate(encode(extensions.gen_random_bytes(24), 'base64'), '+/', '-_');
  insert into pl_private.poll_responses (poll_id, rid, token_hash, name, slots) values (p_id, v_rid, pl_private.key_hash(v_tok), v_name, v_slots);
  update pl_private.polls set updated_at = now() where id = p_id;
  return jsonb_build_object('ok', true, 'rid', v_rid, 'token', v_tok, 'name', v_name);
end $$;

-- One-tap registration into a session created from this poll, as the name this device answered with. Same limits as the
-- player-link registration (shared per-IP and per-session buckets) and honors the session's Registration open/closed.
create or replace function pl_private.poll_register(p_id text, p_token text, p_sid text, p_g text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare g text; me pl_private.poll_responses; p pl_private.polls; w jsonb; s pl_private.sessions; r jsonb;
begin
  perform pl_private.rate('reg:' || pl_private.client_ip(), 6, 600);
  perform pl_private.rate('reg:sess:' || coalesce(left(p_sid, 40), ''), 40, 600);
  g := pl_private.poll_gate(p_id);
  if g = 'locked' then return jsonb_build_object('error', pl_private.locked_msg(), 'status', 429); end if;
  if g <> 'ok' then return jsonb_build_object('error', 'Poll not found.', 'status', 404); end if;
  me := pl_private.poll_responder(p_id, p_token);
  if me.rid is null then return jsonb_build_object('error', 'Answer the poll on this device first.', 'status', 403); end if;
  select * into p from pl_private.polls where id = p_id;
  select x into w from jsonb_array_elements(coalesce(p.state -> 'sessions', '[]'::jsonb)) x where x ->> 'sid' = p_sid limit 1;
  if w is null then return jsonb_build_object('error', 'That session is not part of this poll.', 'status', 404); end if;
  select * into s from pl_private.sessions where id = p_sid;
  if not found then return jsonb_build_object('error', 'That session was removed.', 'status', 410); end if;
  if coalesce(s.state -> 'settings' ->> 'regOpen', 'true') = 'false' then
    raise exception 'Registration is closed. Ask the organizer to add you.' using errcode = 'P0403';
  end if;
  r := pl_private.register_player(p_sid, me.name, p_g, 'poll');
  return r || jsonb_build_object('sid', p_sid, 'pcode', w ->> 'pcode');
end $$;

-- ---------- organizer writes
create or replace function pl_private.poll_save(p_id text, p_key text, p_name text, p_min integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare p pl_private.polls; v_name text; st jsonb;
begin
  if not pl_private.poll_admin_ok(p_id, p_key) then return pl_private.poll_denied(); end if;
  perform pl_private.rate('psave:' || p_id, 120, 60);
  select * into p from pl_private.polls where id = p_id for update;
  if not found then raise exception 'Poll not found.' using errcode = 'P0404'; end if;
  st := p.state; v_name := p.name;
  if p_name is not null then
    v_name := coalesce(nullif(pl_private.clean_name(p_name, 60), ''), p.name);
    if v_name is distinct from p.name and pl_private.name_blocked(v_name) then
      raise exception 'Please choose a different poll name.' using errcode = 'P0400';
    end if;
  end if;
  if p_min is not null then
    if p_min < 2 or p_min > 64 then raise exception 'Target must be between 2 and 64 players.' using errcode = 'P0400'; end if;
    st := jsonb_set(st, '{minPlayers}', to_jsonb(p_min));
  end if;
  update pl_private.polls set name = v_name, state = st, version = p.version + 1, updated_at = now() where id = p_id;
  return jsonb_build_object('ok', true, 'version', p.version + 1, 'name', v_name);
end $$;

-- Link a session to the poll: needs the poll key, the session's own organizer key, and the session's current player code.
create or replace function pl_private.poll_add_session(p_id text, p_key text, p_sid text, p_skey text, p_pcode text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare p pl_private.polls;
begin
  if not pl_private.poll_admin_ok(p_id, p_key) then return pl_private.poll_denied(); end if;
  perform pl_private.rate('psess:' || p_id, 60, 3600);
  if not pl_private.id_ok(p_sid) then return jsonb_build_object('error', 'That is not a session link.', 'status', 400); end if;
  if not pl_private.admin_ok(p_sid, p_skey) then
    return jsonb_build_object('error', 'That session''s organizer link is not valid.', 'status', 403);
  end if;
  if not pl_private.code_ok(p_sid, p_pcode) then
    return jsonb_build_object('error', 'Set up the session''s player link first.', 'status', 400);
  end if;
  select * into p from pl_private.polls where id = p_id for update;
  if not found then raise exception 'Poll not found.' using errcode = 'P0404'; end if;
  if jsonb_array_length(p.state -> 'sessions') >= 60 then
    return jsonb_build_object('error', 'A poll can have up to 60 sessions. Remove an old one first.', 'status', 400);
  end if;
  update pl_private.polls
     set state = jsonb_set(state, '{sessions}', (select coalesce(jsonb_agg(x), '[]'::jsonb) from jsonb_array_elements(state -> 'sessions') x where x ->> 'sid' <> p_sid)
                 || jsonb_build_array(jsonb_build_object('sid', p_sid, 'pcode', p_pcode, 'added', (extract(epoch from now()) * 1000)::bigint))),
         version = version + 1, updated_at = now()
   where id = p_id;
  return jsonb_build_object('ok', true, 'version', p.version + 1);
end $$;

create or replace function pl_private.poll_remove_session(p_id text, p_key text, p_sid text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare p pl_private.polls;
begin
  if not pl_private.poll_admin_ok(p_id, p_key) then return pl_private.poll_denied(); end if;
  perform pl_private.rate('psess:' || p_id, 60, 3600);
  select * into p from pl_private.polls where id = p_id for update;
  if not found then raise exception 'Poll not found.' using errcode = 'P0404'; end if;
  update pl_private.polls
     set state = jsonb_set(state, '{sessions}', (select coalesce(jsonb_agg(x order by o), '[]'::jsonb) from jsonb_array_elements(state -> 'sessions') with ordinality y(x, o) where x ->> 'sid' <> p_sid)),
         version = version + 1, updated_at = now()
   where id = p_id;
  return jsonb_build_object('ok', true, 'version', p.version + 1);
end $$;

create or replace function pl_private.poll_remove_response(p_id text, p_key text, p_rid text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  if not pl_private.poll_admin_ok(p_id, p_key) then return pl_private.poll_denied(); end if;
  perform pl_private.rate('psave:' || p_id, 120, 60);
  delete from pl_private.poll_responses where poll_id = p_id and rid = p_rid;
  get diagnostics n = row_count;
  update pl_private.polls set version = version + 1, updated_at = now() where id = p_id;
  return jsonb_build_object('ok', true, 'removed', n > 0);
end $$;

-- ---------- delete: soft (48-hour backup incl. responses) or hard; both leave a tombstone and an audit row.
create or replace function pl_private.poll_soft_delete(p_id text, p_actor text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare p pl_private.polls; resp jsonb;
begin
  select * into p from pl_private.polls where id = p_id for update;
  if not found then return false; end if;
  select coalesce(jsonb_agg(jsonb_build_object('rid', r.rid, 'token_hash', r.token_hash, 'name', r.name, 'slots', to_jsonb(r.slots),
           'created', r.created_at, 'updated', r.updated_at)), '[]'::jsonb)
    into resp from pl_private.poll_responses r where r.poll_id = p_id;
  insert into pl_private.deleted_polls (id, name, admin_key_hash, state, responses, version, created_at, updated_at, deleted_at, deleted_by)
    values (p.id, p.name, p.admin_key_hash, p.state, resp, p.version, p.created_at, p.updated_at, now(), p_actor)
    on conflict (id) do update set name = excluded.name, admin_key_hash = excluded.admin_key_hash, state = excluded.state,
      responses = excluded.responses, version = excluded.version, created_at = excluded.created_at, updated_at = excluded.updated_at,
      deleted_at = excluded.deleted_at, deleted_by = excluded.deleted_by;
  insert into pl_private.poll_tombstones (id, deleted_at, reason) values (p_id, now(), p_actor)
    on conflict (id) do update set deleted_at = now(), reason = excluded.reason;
  insert into pl_private.delete_audit (session_id, actor, ip_hash, kind) values (p_id, p_actor, pl_private.ip_fingerprint(), 'poll');
  delete from pl_private.polls where id = p_id;
  return true;
end $$;

create or replace function pl_private.poll_hard_delete(p_id text, p_actor text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare live boolean; backed boolean;
begin
  live := exists (select 1 from pl_private.polls where id = p_id);
  backed := exists (select 1 from pl_private.deleted_polls where id = p_id);
  if not live and not backed then return false; end if;
  insert into pl_private.poll_tombstones (id, deleted_at, reason) values (p_id, now(), p_actor) on conflict (id) do nothing;
  insert into pl_private.delete_audit (session_id, actor, ip_hash, kind) values (p_id, p_actor, pl_private.ip_fingerprint(), 'poll');
  delete from pl_private.polls where id = p_id;
  delete from pl_private.deleted_polls where id = p_id;
  return true;
end $$;

create or replace function pl_private.delete_poll(p_id text, p_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if not pl_private.poll_id_ok(p_id) then return jsonb_build_object('error', 'Bad poll id.', 'status', 400); end if;
  perform pl_private.rate('delete:' || pl_private.client_ip(), 20, 3600);
  perform pl_private.rate('pdelete:' || p_id, 15, 3600);
  if not pl_private.poll_admin_ok(p_id, p_key) then return pl_private.poll_denied(); end if;
  if not pl_private.poll_soft_delete(p_id, 'organizer') then return jsonb_build_object('error', 'Poll not found', 'status', 404); end if;
  return jsonb_build_object('ok', true, 'deleted', true);
end $$;

-- ---------- housekeeping: previous body (012) + poll backups and 120-day poll expiry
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
  delete from pl_private.deleted_polls where deleted_at < now() - interval '48 hours';
  insert into pl_private.poll_tombstones (id, deleted_at, reason)
    select id, now(), 'expired' from pl_private.polls where updated_at < now() - interval '120 days'
    on conflict (id) do nothing;
  delete from pl_private.polls where updated_at < now() - interval '120 days';
  delete from pl_private.rate_limits where window_start < now() - interval '1 day';
end $$;

-- ---------- home list: session status now also carries date, time, ended and started (older pages ignore the extras)
create or replace function pl_private.session_status(p_ids text[]) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare x text; g text; v_out jsonb := '[]'::jsonb; s pl_private.sessions;
begin
  if p_ids is null or cardinality(p_ids) > 30 then
    return jsonb_build_object('error', 'Too many sessions to check at once.', 'status', 400);
  end if;
  perform pl_private.rate('status:' || pl_private.client_ip(), 60, 600);
  foreach x in array (select coalesce(array_agg(distinct left(i, 64)), '{}') from unnest(p_ids) i) loop
    g := pl_private.lookup_gate(x);
    if g = 'ok' then
      select * into s from pl_private.sessions where id = x;
      v_out := v_out || jsonb_build_array(jsonb_build_object('id', x, 'status', 'ok', 'name', s.name,
        'date', s.state ->> 'date', 'time', s.state ->> 'time',
        'ended', coalesce((s.state ->> 'ended') in ('true', 't'), false),
        'started', exists (select 1 from jsonb_array_elements(coalesce(s.state -> 'rounds', '[]'::jsonb)) r where r ->> 'status' <> 'upcoming')));
    elsif g like 'deleted:%' then
      v_out := v_out || jsonb_build_array(jsonb_build_object('id', x, 'status', 'deleted', 'reason', substr(g, 9)));
    else
      v_out := v_out || jsonb_build_array(jsonb_build_object('id', x, 'status', g));
    end if;
  end loop;
  return jsonb_build_object('rows', v_out);
end $$;

-- ---------- public wrappers (the only API surface)
create or replace function public.pl_create_poll(p_name text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.create_poll(p_name);
exception when sqlstate 'P0400' or sqlstate 'P0429' then return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
create or replace function public.pl_get_poll(p_id text, p_token text default null) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin return pl_private.get_poll(p_id, p_token);
exception when sqlstate 'P0429' then return jsonb_build_object('error', sqlerrm, 'status', 429);
end $$;
create or replace function public.pl_get_poll_admin(p_id text, p_key text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin return pl_private.get_poll_admin(p_id, p_key);
end $$;
create or replace function public.pl_poll_status(p_items jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin return pl_private.poll_status(p_items);
exception when sqlstate 'P0400' or sqlstate 'P0429' then return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
create or replace function public.pl_check_poll_key(p_id text, p_key text) returns boolean
language plpgsql security definer set search_path = '' as $$
begin return pl_private.poll_admin_ok(p_id, p_key);
end $$;
create or replace function public.pl_poll_respond(p_id text, p_token text, p_name text, p_slots integer[]) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.poll_respond(p_id, p_token, p_name, p_slots);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0409' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
create or replace function public.pl_poll_register(p_id text, p_token text, p_sid text, p_g text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.poll_register(p_id, p_token, p_sid, p_g);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0409' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
create or replace function public.pl_poll_save(p_id text, p_key text, p_name text default null, p_min integer default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.poll_save(p_id, p_key, p_name, p_min);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
create or replace function public.pl_poll_add_session(p_id text, p_key text, p_sid text, p_skey text, p_pcode text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.poll_add_session(p_id, p_key, p_sid, p_skey, p_pcode);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
create or replace function public.pl_poll_remove_session(p_id text, p_key text, p_sid text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.poll_remove_session(p_id, p_key, p_sid);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
create or replace function public.pl_poll_remove_response(p_id text, p_key text, p_rid text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.poll_remove_response(p_id, p_key, p_rid);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
create or replace function public.pl_delete_poll(p_id text, p_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.delete_poll(p_id, p_key);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;

-- ---------- owner RPCs
create or replace function public.pl_owner_list_polls(p_key text, p_limit integer default 50, p_offset integer default 0,
  p_search text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c integer; v_limit integer; v_off integer; v_q text; v_total integer; v_rows jsonb;
begin
  c := pl_private.owner_ok(p_key);
  if c <> 0 then return pl_private.owner_denied(c); end if;
  v_limit := least(greatest(coalesce(p_limit, 50), 1), 100);
  v_off := greatest(coalesce(p_offset, 0), 0);
  v_q := lower(left(coalesce(p_search, ''), 60));
  select count(*) into v_total from pl_private.polls p where v_q = '' or strpos(lower(p.name), v_q) > 0 or strpos(p.id, v_q) > 0;
  select coalesce(jsonb_agg(r order by (r ->> 'created')::bigint desc), '[]'::jsonb) into v_rows from (
    select jsonb_build_object('id', p.id, 'name', p.name, 'version', p.version,
             'responses', (select count(*) from pl_private.poll_responses x where x.poll_id = p.id),
             'sessions', jsonb_array_length(coalesce(p.state -> 'sessions', '[]'::jsonb)),
             'sessionIds', (select coalesce(jsonb_agg(w ->> 'sid' order by o), '[]'::jsonb) from jsonb_array_elements(coalesce(p.state -> 'sessions', '[]'::jsonb)) with ordinality y(w, o)),
             'minPlayers', coalesce((p.state ->> 'minPlayers')::int, 4),
             'created', (extract(epoch from p.created_at) * 1000)::bigint,
             'updated', (extract(epoch from p.updated_at) * 1000)::bigint) r
      from pl_private.polls p
     where v_q = '' or strpos(lower(p.name), v_q) > 0 or strpos(p.id, v_q) > 0
     order by p.created_at desc limit v_limit offset v_off) x;
  return jsonb_build_object('rows', v_rows, 'total', v_total, 'serverTime', (extract(epoch from now()) * 1000)::bigint);
end $$;

create or replace function public.pl_owner_delete_poll(p_key text, p_id text, p_permanent boolean default false) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c integer;
begin
  c := pl_private.owner_ok(p_key);
  if c <> 0 then return pl_private.owner_denied(c); end if;
  if not pl_private.poll_id_ok(p_id) then return jsonb_build_object('error', 'Bad poll id.', 'status', 400); end if;
  if coalesce(p_permanent, false) then
    if not pl_private.poll_hard_delete(p_id, 'owner') then return jsonb_build_object('error', 'Poll not found', 'status', 404); end if;
    return jsonb_build_object('ok', true, 'deleted', true, 'permanent', true);
  end if;
  if not pl_private.poll_soft_delete(p_id, 'owner') then return jsonb_build_object('error', 'Poll not found', 'status', 404); end if;
  return jsonb_build_object('ok', true, 'deleted', true, 'permanent', false,
    'restorableUntil', (extract(epoch from now() + interval '48 hours') * 1000)::bigint);
end $$;

create or replace function public.pl_owner_restore_poll(p_key text, p_id text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c integer; b pl_private.deleted_polls;
begin
  c := pl_private.owner_ok(p_key);
  if c <> 0 then return pl_private.owner_denied(c); end if;
  if not pl_private.poll_id_ok(p_id) then return jsonb_build_object('error', 'Bad poll id.', 'status', 400); end if;
  select * into b from pl_private.deleted_polls where id = p_id for update;
  if not found or b.deleted_at < now() - interval '48 hours' then
    return jsonb_build_object('error', 'No backup to restore. Backups are kept for 48 hours.', 'status', 404);
  end if;
  if exists (select 1 from pl_private.polls where id = p_id) then
    return jsonb_build_object('error', 'That poll already exists.', 'status', 409);
  end if;
  insert into pl_private.polls (id, name, admin_key_hash, state, version, created_at, updated_at)
    values (b.id, b.name, b.admin_key_hash, b.state, b.version + 1, b.created_at, now());
  insert into pl_private.poll_responses (poll_id, rid, token_hash, name, slots, created_at, updated_at)
    select b.id, r ->> 'rid', r ->> 'token_hash', r ->> 'name',
           coalesce((select array_agg(v::smallint) from jsonb_array_elements_text(r -> 'slots') v), '{}'::smallint[]),
           coalesce((r ->> 'created')::timestamptz, now()), coalesce((r ->> 'updated')::timestamptz, now())
      from jsonb_array_elements(b.responses) r
    on conflict do nothing;
  delete from pl_private.poll_tombstones where id = p_id;
  delete from pl_private.deleted_polls where id = p_id;
  return jsonb_build_object('ok', true, 'restored', true, 'id', p_id, 'version', b.version + 1);
end $$;

create or replace function public.pl_owner_list_deleted_polls(p_key text) returns jsonb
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
      'responses', jsonb_array_length(d.responses),
      'sessions', jsonb_array_length(coalesce(d.state -> 'sessions', '[]'::jsonb)),
      'audit', (select coalesce(jsonb_agg(jsonb_build_object('at', (extract(epoch from a.deleted_at) * 1000)::bigint,
                                 'who', a.actor, 'fp', left(a.ip_hash, 8)) order by a.deleted_at desc), '[]'::jsonb)
                  from pl_private.delete_audit a where a.session_id = d.id and a.kind = 'poll')
    ) order by d.deleted_at desc), '[]'::jsonb)
    into v_rows
    from pl_private.deleted_polls d where d.deleted_at >= now() - interval '48 hours';
  return jsonb_build_object('rows', v_rows, 'serverTime', (extract(epoch from now()) * 1000)::bigint);
end $$;

-- ---------- privileges: pl_private stays closed; only the public wrappers are callable by API roles
revoke all on all functions in schema pl_private from public, anon, authenticated;
revoke all on all tables in schema pl_private from public, anon, authenticated;
revoke all on function public.pl_create_poll(text), public.pl_get_poll(text, text), public.pl_get_poll_admin(text, text),
  public.pl_poll_status(jsonb), public.pl_check_poll_key(text, text), public.pl_poll_respond(text, text, text, integer[]),
  public.pl_poll_register(text, text, text, text), public.pl_poll_save(text, text, text, integer),
  public.pl_poll_add_session(text, text, text, text, text), public.pl_poll_remove_session(text, text, text),
  public.pl_poll_remove_response(text, text, text), public.pl_delete_poll(text, text),
  public.pl_owner_list_polls(text, integer, integer, text), public.pl_owner_delete_poll(text, text, boolean),
  public.pl_owner_restore_poll(text, text), public.pl_owner_list_deleted_polls(text) from public;
grant execute on function public.pl_create_poll(text), public.pl_get_poll(text, text), public.pl_get_poll_admin(text, text),
  public.pl_poll_status(jsonb), public.pl_check_poll_key(text, text), public.pl_poll_respond(text, text, text, integer[]),
  public.pl_poll_register(text, text, text, text), public.pl_poll_save(text, text, text, integer),
  public.pl_poll_add_session(text, text, text, text, text), public.pl_poll_remove_session(text, text, text),
  public.pl_poll_remove_response(text, text, text), public.pl_delete_poll(text, text),
  public.pl_owner_list_polls(text, integer, integer, text), public.pl_owner_delete_poll(text, text, boolean),
  public.pl_owner_restore_poll(text, text), public.pl_owner_list_deleted_polls(text) to anon, authenticated;
