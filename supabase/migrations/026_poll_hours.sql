-- PP-66: poll hours chosen by the organizer.
-- A poll can ask about its own whole-hour range (start 0-22, end 2-24, at least 2 hours) instead of 8 AM-10 PM.
-- The range is kept in polls.state as "hours": [start, end] only when it differs from the default, so every existing poll
-- (no "hours") keeps 8 AM-10 PM. Slots keep their encoding, counted from the poll's own start:
--   slot = day * (end - start) + (hour - start), day 0 = Sunday.
-- For a default poll that is the same day * 14 + (hour - 8) as before, so stored answers need no change.
--
-- Backward compatible: no table or column changes. New functions: poll_hours, poll_slots_n, create_poll_hours and the
-- public pl_create_poll_hours. The read functions below are the current ones with one extra "hours" key in their result
-- (older pages ignore it). poll_respond is the current one plus a check: a page older than p_v 2 cannot answer a poll
-- with its own hours (it would draw the wrong grid); answers to default polls are checked exactly as before.

create or replace function pl_private.poll_hours(p_state jsonb) returns integer[]
language plpgsql immutable set search_path = '' as $$
declare a integer; b integer;
begin
  if p_state is null or jsonb_typeof(p_state -> 'hours') <> 'array' or jsonb_array_length(p_state -> 'hours') <> 2 then return array[8, 22]; end if;
  begin
    a := (p_state -> 'hours' ->> 0)::integer; b := (p_state -> 'hours' ->> 1)::integer;
  exception when others then return array[8, 22];
  end;
  if a is null or b is null or a < 0 or b > 24 or b - a < 2 then return array[8, 22]; end if;
  return array[a, b];
end $$;
revoke all on function pl_private.poll_hours(jsonb) from public, anon, authenticated;

-- Like poll_slots, for a grid of p_n slots (7 days times the poll's hours).
create or replace function pl_private.poll_slots_n(p_slots integer[], p_n integer) returns smallint[]
language plpgsql immutable set search_path = '' as $$
begin
  if p_slots is null then return '{}'::smallint[]; end if;
  if p_n is null or p_n < 14 or p_n > 168 then raise exception 'Bad hours.' using errcode = 'P0400'; end if;
  if cardinality(p_slots) > p_n or exists (select 1 from unnest(p_slots) x where x is null or x < 0 or x >= p_n) then
    raise exception 'Bad hours.' using errcode = 'P0400';
  end if;
  return (select coalesce(array_agg(distinct x::smallint order by x::smallint), '{}'::smallint[]) from unnest(p_slots) x);
end $$;
revoke all on function pl_private.poll_slots_n(integer[], integer) from public, anon, authenticated;

-- Create a poll with its own hours. Same checks and limits as create_poll; the default range stores no "hours".
create or replace function pl_private.create_poll_hours(p_name text, p_start integer, p_end integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_id text := encode(extensions.gen_random_bytes(16), 'hex');
  v_key text := translate(encode(extensions.gen_random_bytes(18), 'base64'), '+/', '-_');
  v_name text := nullif(pl_private.clean_name(p_name, 60), '');
  v_state jsonb := jsonb_build_object('minPlayers', 4, 'sessions', '[]'::jsonb);
begin
  perform pl_private.rate('pcreate:' || pl_private.client_ip(), 20, 3600);
  perform pl_private.rate('pcreate:all', 300, 3600);
  if pl_private.poll_title_placeholder(v_name) then raise exception 'Give the poll a title, for example Monthly Singles.' using errcode = 'P0400'; end if;
  if char_length(v_name) < 2 then raise exception 'Use at least 2 characters for the title.' using errcode = 'P0400'; end if;
  if pl_private.name_blocked(v_name) then raise exception 'Please choose a different poll name.' using errcode = 'P0400'; end if;
  if p_start is null or p_end is null or p_start < 0 or p_end > 24 or p_end - p_start < 2 then
    raise exception 'Pick a start and end time at least 2 hours apart.' using errcode = 'P0400';
  end if;
  if not (p_start = 8 and p_end = 22) then v_state := v_state || jsonb_build_object('hours', jsonb_build_array(p_start, p_end)); end if;
  insert into pl_private.polls (id, name, admin_key_hash, state)
    values (v_id, v_name, pl_private.key_hash(v_key), v_state);
  if random() < 0.05 then perform pl_private.housekeeping(); end if;
  return jsonb_build_object('id', v_id, 'key', v_key, 'hours', to_jsonb(pl_private.poll_hours(v_state)));
end $$;
revoke all on function pl_private.create_poll_hours(text, integer, integer) from public, anon, authenticated;

create or replace function public.pl_create_poll_hours(p_name text, p_start integer default 8, p_end integer default 22) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.create_poll_hours(p_name, p_start, p_end);
exception when sqlstate 'P0400' or sqlstate 'P0429' then return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
revoke all on function public.pl_create_poll_hours(text, integer, integer) from public;
grant execute on function public.pl_create_poll_hours(text, integer, integer) to anon, authenticated;

-- Answers: the poll's own hours decide how many slots there are.
create or replace function pl_private.poll_respond(p_id text, p_token text, p_name text, p_slots integer[], p_max integer, p_dr numeric, p_sr numeric, p_v integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  g text; v_name text := pl_private.clean_name(p_name, 30); v_slots smallint[]; me pl_private.poll_responses;
  v_rid text; v_tok text; n integer; v_new boolean := p_v is not null and p_v >= 1;
  v_max smallint := case when p_max is null or p_max <= 0 then null else least(p_max, 4)::smallint end;
  v_hours integer[];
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
  -- PP-66: polls created with their own hours (state.hours) number their slots from that range. A client older than
  -- p_v 2 draws every poll as 8 AM-10 PM, so it must reload before answering one of those polls. Polls with the
  -- default hours are checked exactly as before.
  select pl_private.poll_hours(state) into v_hours from pl_private.polls where id = p_id;
  if v_hours <> array[8, 22] and coalesce(p_v, 0) < 2 then
    raise exception 'This poll asks about different hours. Refresh the page, then send your hours again.' using errcode = 'P0409';
  end if;
  v_slots := case when coalesce(p_v, 0) >= 2 then pl_private.poll_slots_n(p_slots, 7 * (v_hours[2] - v_hours[1]))
                  else pl_private.poll_slots(p_slots) end;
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
end $function$;

-- Reads: the same results plus "hours": [start, end].
create or replace function pl_private.get_poll(p_id text, p_token text) returns jsonb
language plpgsql security definer set search_path = '' as $$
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
      'hours', to_jsonb(pl_private.poll_hours(p.state)),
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
language plpgsql security definer set search_path = '' as $$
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
    'hours', to_jsonb(pl_private.poll_hours(p.state)),
    'sessions', pl_private.poll_session_rows(p.state, true),
    'list', (select coalesce(jsonb_agg(jsonb_build_object('rid', r.rid, 'name', r.name, 'slots', to_jsonb(r.slots),
               'max', r.max_games, 'dr', r.rd, 'sr', r.rs,
               'updated', (extract(epoch from r.updated_at) * 1000)::bigint) order by r.created_at), '[]'::jsonb)
             from pl_private.poll_responses r where r.poll_id = p_id),
    'serverTime', (extract(epoch from now()) * 1000)::bigint);
end $$;

create or replace function pl_private.poll_status(p_items jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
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
        'hours', to_jsonb(pl_private.poll_hours(p.state)),
        'responded', me.rid is not null, 'sessions', case when me.rid is not null then pl_private.poll_session_rows(p.state, true) else '[]'::jsonb end));
    elsif g like 'deleted:%' then
      v_out := v_out || jsonb_build_array(jsonb_build_object('id', x, 'status', 'deleted', 'reason', substr(g, 9)));
    else
      v_out := v_out || jsonb_build_array(jsonb_build_object('id', x, 'status', g));
    end if;
  end loop;
  return jsonb_build_object('rows', v_out);
end $$;

create or replace function pl_private.session_poll_admin(p_id text, p_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare p pl_private.polls;
begin
  perform pl_private.rate('spolla:' || pl_private.client_ip(), 240, 600);
  perform pl_private.require_session(p_id);
  -- returned, not raised, so a wrong key still counts toward the wrong-key budget
  if not pl_private.admin_ok(p_id, p_key) then
    return jsonb_build_object('error', 'This organizer link is not valid.', 'status', 403);
  end if;
  p := pl_private.session_poll_of(p_id);
  if p.id is null then return jsonb_build_object('ok', true, 'poll', null); end if;
  return jsonb_build_object('ok', true, 'poll', p.id, 'name', p.name,
    'hours', to_jsonb(pl_private.poll_hours(p.state)),
    'list', (select coalesce(jsonb_agg(jsonb_build_object('name', r.name, 'slots', to_jsonb(r.slots), 'max', r.max_games)
               order by r.created_at), '[]'::jsonb)
             from pl_private.poll_responses r where r.poll_id = p.id),
    'serverTime', (extract(epoch from now()) * 1000)::bigint);
end $$;
