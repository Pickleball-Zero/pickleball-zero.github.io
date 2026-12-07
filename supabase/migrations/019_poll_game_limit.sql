-- 019: game limit for Find a time responders, and the responder's self-reported ratings on the poll.
-- A responder can answer "How many games will you play?" (Any, 1, 2, 3 or 4). It is stored with the answer
-- (poll_responses.max_games, null = Any) together with the responder's self-reported skill ratings (rd = doubles,
-- rs = singles, 2.000-8.000, null = NR) so the poll organizer can see them next to each name.
-- When a responder joins a session created from the poll (one-tap Join = pl_poll_register), the limit is copied onto the
-- new session player as players[].maxGames (and the ratings as rd/rs). The organizer's scheduler then sits that player out
-- once they have played that many games; the organizer can change or clear it in the session. validate_state checks
-- maxGames (whole number 1-50) on every state write.
-- Backward compatible and additive:
--   * new nullable columns; existing answers read as Any / NR;
--   * pl_poll_respond gains optional parameters p_max, p_dr, p_sr, p_v (all default null). PostgREST matches by argument
--     names, so the old 4-argument call from a cached client resolves to the same function. Without p_v (old client) an
--     edit keeps the stored limit and ratings; with p_v >= 1 (new client) the sent values are authoritative (null = Any/NR);
--   * get_poll / get_poll_admin / owner list only gain fields (old clients ignore them);
--   * the 48-hour poll backup now carries the new fields and restore puts them back.
-- Same security model as 014: SECURITY DEFINER, empty search_path, pl_private stays closed. No secrets in this file.

alter table pl_private.poll_responses add column if not exists max_games smallint check (max_games is null or max_games between 1 and 4);
alter table pl_private.poll_responses add column if not exists rd numeric(5, 3) check (rd is null or rd between 2 and 8);
alter table pl_private.poll_responses add column if not exists rs numeric(5, 3) check (rs is null or rs between 2 and 8);

-- Session players: optional maxGames (whole number 1..50). Same body as 015 plus that check.
create or replace function pl_private.max_games_ok(j jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select case
    when j is null or jsonb_typeof(j) = 'null' then true
    when jsonb_typeof(j) <> 'number' then false
    else (j #>> '{}')::numeric between 1 and 50 and (j #>> '{}')::numeric = trunc((j #>> '{}')::numeric)
  end
$$;

create or replace function pl_private.validate_state(p_state jsonb) returns void
language plpgsql immutable set search_path = '' as $$
begin
  if jsonb_typeof(p_state) <> 'object'
     or jsonb_typeof(p_state -> 'players') <> 'array'
     or jsonb_typeof(p_state -> 'rounds') <> 'array'
     or jsonb_typeof(p_state -> 'courts') <> 'array'
     or jsonb_typeof(p_state -> 'teams') <> 'array'
     or jsonb_typeof(p_state -> 'settings') <> 'object' then
    raise exception 'Bad session data.' using errcode = 'P0400';
  end if;
  if pg_column_size(p_state) > 400000 or length(p_state::text) > 1500000 then
    raise exception 'Session is too large.' using errcode = 'P0400';
  end if;
  if jsonb_array_length(p_state -> 'players') > 300 or jsonb_array_length(p_state -> 'rounds') > 400 then
    raise exception 'Session is too large.' using errcode = 'P0400';
  end if;
  if p_state ? 'adminKey' then
    raise exception 'Bad session data.' using errcode = 'P0400';
  end if;
  if exists (select 1 from jsonb_array_elements(p_state -> 'players') p
              where jsonb_typeof(p) = 'object'
                and (not pl_private.rating_ok(p -> 'rd') or not pl_private.rating_ok(p -> 'rs'))) then
    raise exception 'Skill ratings must be from 2.000 to 8.000.' using errcode = 'P0400';
  end if;
  if exists (select 1 from jsonb_array_elements(p_state -> 'players') p
              where jsonb_typeof(p) = 'object' and not pl_private.max_games_ok(p -> 'maxGames')) then
    raise exception 'A game limit must be a whole number from 1 to 50.' using errcode = 'P0400';
  end if;
end $$;

-- ---------- answer (new full version; the 4-argument private function now calls it as an old client would)
create or replace function pl_private.poll_respond(p_id text, p_token text, p_name text, p_slots integer[],
  p_max integer, p_dr numeric, p_sr numeric, p_v integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  g text; v_name text := pl_private.clean_name(p_name, 30); v_slots smallint[]; me pl_private.poll_responses;
  v_rid text; v_tok text; n integer; v_new boolean := p_v is not null and p_v >= 1;
  v_max smallint := case when p_max is null or p_max <= 0 then null else least(p_max, 4)::smallint end;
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
  if (p_dr is not null and (p_dr < 2 or p_dr > 8 or p_dr <> round(p_dr, 3)))
     or (p_sr is not null and (p_sr < 2 or p_sr > 8 or p_sr <> round(p_sr, 3))) then
    raise exception 'Skill ratings must be from 2.000 to 8.000.' using errcode = 'P0400';
  end if;
  v_slots := pl_private.poll_slots(p_slots);
  perform 1 from pl_private.polls where id = p_id for update;
  if p_token is not null then
    me := pl_private.poll_responder(p_id, p_token);
    if me.rid is null then return jsonb_build_object('error', 'This device''s answer was not found. Send it again as new.', 'status', 403, 'code', 'token'); end if;
    if exists (select 1 from pl_private.poll_responses where poll_id = p_id and rid <> me.rid and lower(name) = lower(v_name)) then
      raise exception 'Someone already answered with that name. Add your last initial.' using errcode = 'P0409';
    end if;
    update pl_private.poll_responses set name = v_name, slots = v_slots, updated_at = now(),
        max_games = case when v_new then v_max else max_games end,
        rd = case when v_new then round(p_dr, 3) else rd end,
        rs = case when v_new then round(p_sr, 3) else rs end
      where poll_id = p_id and rid = me.rid;
    update pl_private.polls set updated_at = now() where id = p_id;
    return jsonb_build_object('ok', true, 'rid', me.rid, 'name', v_name, 'updated', true,
      'max', case when v_new then v_max else me.max_games end);
  end if;
  if exists (select 1 from pl_private.poll_responses where poll_id = p_id and lower(name) = lower(v_name)) then
    raise exception 'Someone already answered with that name. Add your last initial.' using errcode = 'P0409';
  end if;
  select count(*) into n from pl_private.poll_responses where poll_id = p_id;
  if n >= 200 then raise exception 'This poll is full.' using errcode = 'P0409'; end if;
  v_rid := substr(translate(encode(extensions.gen_random_bytes(12), 'base64'), '+/=', 'abc'), 1, 12);
  v_tok := translate(encode(extensions.gen_random_bytes(24), 'base64'), '+/', '-_');
  insert into pl_private.poll_responses (poll_id, rid, token_hash, name, slots, max_games, rd, rs)
    values (p_id, v_rid, pl_private.key_hash(v_tok), v_name, v_slots,
            case when v_new then v_max end, case when v_new then round(p_dr, 3) end, case when v_new then round(p_sr, 3) end);
  update pl_private.polls set updated_at = now() where id = p_id;
  return jsonb_build_object('ok', true, 'rid', v_rid, 'token', v_tok, 'name', v_name, 'max', case when v_new then v_max end);
end $$;
revoke all on function pl_private.poll_respond(text, text, text, integer[], integer, numeric, numeric, integer) from public, anon, authenticated;

create or replace function pl_private.poll_respond(p_id text, p_token text, p_name text, p_slots integer[]) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.poll_respond(p_id, p_token, p_name, p_slots, null, null, null, null);
end $$;
revoke all on function pl_private.poll_respond(text, text, text, integer[]) from public, anon, authenticated;

-- ---------- reads: the responder's own answer and the organizer's list gain max / dr / rs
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
      'me', case when me.rid is null then null else jsonb_build_object('rid', me.rid, 'name', me.name, 'slots', to_jsonb(me.slots),
              'max', me.max_games, 'dr', me.rd, 'sr', me.rs) end,
      'serverTime', (extract(epoch from now()) * 1000)::bigint);
  end if;
  if g like 'deleted:%' then
    return jsonb_build_object('id', p_id, 'deleted', true, 'reason', substr(g, 9), 'message', pl_private.poll_removed_msg(substr(g, 9)));
  end if;
  if g = 'locked' then return jsonb_build_object('error', pl_private.locked_msg(), 'status', 429, 'code', 'locked'); end if;
  return null;
end $$;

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
               'max', r.max_games, 'dr', r.rd, 'sr', r.rs,
               'updated', (extract(epoch from r.updated_at) * 1000)::bigint) order by r.created_at), '[]'::jsonb)
             from pl_private.poll_responses r where r.poll_id = p_id),
    'serverTime', (extract(epoch from now()) * 1000)::bigint);
end $$;

-- ---------- one-tap join: the answer's game limit (and ratings) follow the responder into the session
create or replace function pl_private.poll_register(p_id text, p_token text, p_sid text, p_g text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare g text; me pl_private.poll_responses; p pl_private.polls; w jsonb; s pl_private.sessions; r jsonb; v_patch jsonb; v_state jsonb;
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
  v_patch := '{}'::jsonb
    || case when me.max_games is not null then jsonb_build_object('maxGames', me.max_games) else '{}'::jsonb end
    || case when me.rd is not null then jsonb_build_object('rd', me.rd) else '{}'::jsonb end
    || case when me.rs is not null then jsonb_build_object('rs', me.rs) else '{}'::jsonb end;
  if v_patch <> '{}'::jsonb and r ->> 'player' is not null then
    select * into s from pl_private.sessions where id = p_sid for update;
    select jsonb_set(s.state, '{players}', coalesce(jsonb_agg(case when e ->> 'id' = r ->> 'player' then e || v_patch else e end order by o), '[]'::jsonb))
      into v_state from jsonb_array_elements(s.state -> 'players') with ordinality t(e, o);
    perform pl_private.validate_state(v_state);
    -- same transaction and version as the registration itself (register_player already bumped it and notified)
    update pl_private.sessions set state = v_state where id = p_sid;
  end if;
  return r || jsonb_build_object('sid', p_sid, 'pcode', w ->> 'pcode', 'max', me.max_games);
end $$;

-- ---------- 48-hour backup carries the new fields; restore puts them back
create or replace function pl_private.poll_soft_delete(p_id text, p_actor text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare p pl_private.polls; resp jsonb;
begin
  select * into p from pl_private.polls where id = p_id for update;
  if not found then return false; end if;
  select coalesce(jsonb_agg(jsonb_build_object('rid', r.rid, 'token_hash', r.token_hash, 'name', r.name, 'slots', to_jsonb(r.slots),
           'max', r.max_games, 'rd', r.rd, 'rs', r.rs, 'created', r.created_at, 'updated', r.updated_at)), '[]'::jsonb)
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
  insert into pl_private.poll_responses (poll_id, rid, token_hash, name, slots, max_games, rd, rs, created_at, updated_at)
    select b.id, r ->> 'rid', r ->> 'token_hash', r ->> 'name',
           coalesce((select array_agg(v::smallint) from jsonb_array_elements_text(r -> 'slots') v), '{}'::smallint[]),
           case when jsonb_typeof(r -> 'max') = 'number' and (r ->> 'max')::numeric between 1 and 4 then (r ->> 'max')::smallint end,
           case when jsonb_typeof(r -> 'rd') = 'number' and (r ->> 'rd')::numeric between 2 and 8 then round((r ->> 'rd')::numeric, 3) end,
           case when jsonb_typeof(r -> 'rs') = 'number' and (r ->> 'rs')::numeric between 2 and 8 then round((r ->> 'rs')::numeric, 3) end,
           coalesce((r ->> 'created')::timestamptz, now()), coalesce((r ->> 'updated')::timestamptz, now())
      from jsonb_array_elements(b.responses) r
    on conflict do nothing;
  delete from pl_private.poll_tombstones where id = p_id;
  delete from pl_private.deleted_polls where id = p_id;
  return jsonb_build_object('ok', true, 'restored', true, 'id', p_id, 'version', b.version + 1);
end $$;

-- ---------- owner list: how many answers carry a game limit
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
             'limited', (select count(*) from pl_private.poll_responses x where x.poll_id = p.id and x.max_games is not null),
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

-- ---------- public answer wrapper: one function with optional new parameters (replaces the 4-argument one atomically)
drop function if exists public.pl_poll_respond(text, text, text, integer[]);
create or replace function public.pl_poll_respond(p_id text, p_token text, p_name text, p_slots integer[],
  p_max integer default null, p_dr numeric default null, p_sr numeric default null, p_v integer default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.poll_respond(p_id, p_token, p_name, p_slots, p_max, p_dr, p_sr, p_v);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0409' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;

-- ---------- privileges
revoke all on all functions in schema pl_private from public, anon, authenticated;
revoke all on all tables in schema pl_private from public, anon, authenticated;
revoke all on function public.pl_poll_respond(text, text, text, integer[], integer, numeric, numeric, integer) from public;
grant execute on function public.pl_poll_respond(text, text, text, integer[], integer, numeric, numeric, integer) to anon, authenticated;
notify pgrst, 'reload schema';
