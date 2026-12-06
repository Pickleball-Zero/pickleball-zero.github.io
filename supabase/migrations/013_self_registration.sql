-- 013: player self-registration and "Not you? Switch".
-- A player link (#/s/<id>/p/<code>) can register a new name while the organizer's setting "Registration" is open
-- (state.settings.regOpen, default open). The new player joins the session's player pool (active, flagged self:true) and
-- the registering phone gets a claim token for it in the same transaction, like pl_claim. Names get the same cleanup as
-- organizer names (30-character cap), the session-name blocklist, and a case-insensitive duplicate check. Per-IP and
-- per-session rate limits plus a per-session cap keep the list from being spammed.
-- state.regPending = true tells the organizer's next action (or open organizer device) to rebuild the upcoming round, the
-- same way organizer-added players are folded into the schedule.
-- pl_private.register_player does the work without any link check so later flows (for example sessions created from an
-- availability poll) can reuse it behind their own access check. pl_register is the player-link entry point.
-- A phone can also release its own claim (proved by its claim token) to pick a different name.
-- Backward compatible: only new functions; existing RPCs and tables are unchanged.

-- Shared worker: add one player and claim it for the caller. Callers must check access and rate limits first.
create or replace function pl_private.register_player(p_id text, p_name text, p_g text, p_source text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  s pl_private.sessions;
  v_name text := pl_private.clean_name(p_name, 30);
  v_g text := case when p_g in ('M', 'F') then p_g else '' end;
  v_pid text; v_tok text; n_self integer; n_all integer; tries integer := 0;
  now_ms bigint := (extract(epoch from now()) * 1000)::bigint;
  v_state jsonb;
begin
  if v_name is null or v_name = '' then raise exception 'Type your name.' using errcode = 'P0400'; end if;
  if char_length(v_name) < 2 then raise exception 'Use at least 2 characters.' using errcode = 'P0400'; end if;
  if pl_private.name_blocked(v_name) then raise exception 'Please choose a different name.' using errcode = 'P0400'; end if;
  select * into s from pl_private.sessions where id = p_id for update;
  if not found then raise exception 'Session not found.' using errcode = 'P0404'; end if;
  if coalesce((s.state ->> 'ended')::boolean, false) then
    raise exception 'This session has ended.' using errcode = 'P0409';
  end if;
  if exists (select 1 from jsonb_array_elements(s.state -> 'players') p
              where coalesce((p ->> 'removed')::boolean, false) = false and lower(p ->> 'name') = lower(v_name)) then
    raise exception 'That name is already on the list. Pick it from the list, or add your last initial.' using errcode = 'P0409';
  end if;
  select count(*) filter (where coalesce((p ->> 'self')::boolean, false)), count(*) filter (where coalesce((p ->> 'removed')::boolean, false) = false)
    into n_self, n_all from jsonb_array_elements(s.state -> 'players') p;
  if n_self >= 60 or n_all >= 120 then
    raise exception 'This session is full. Ask the organizer to add you.' using errcode = 'P0409';
  end if;
  loop
    v_pid := 'r' || substr(translate(encode(extensions.gen_random_bytes(8), 'base64'), '+/=', 'abc'), 1, 9);
    exit when not exists (select 1 from jsonb_array_elements(s.state -> 'players') p where p ->> 'id' = v_pid);
    tries := tries + 1; if tries > 5 then raise exception 'Try again.' using errcode = 'P0409'; end if;
  end loop;
  v_state := jsonb_set(s.state, '{players}', (s.state -> 'players') || jsonb_build_array(jsonb_build_object(
    'id', v_pid, 'name', v_name, 'g', v_g, 'active', true, 'removed', false, 'joinedAt', now_ms, 'self', true, 'via', left(coalesce(p_source, 'link'), 20))));
  v_state := v_state || jsonb_build_object('regPending', true);
  v_state := jsonb_set(v_state, '{log}', coalesce(v_state -> 'log', '[]'::jsonb) || jsonb_build_array(jsonb_build_object('at', now_ms, 'msg', v_name || ' joined from the player link.')));
  if jsonb_array_length(v_state -> 'log') > 300 then
    v_state := jsonb_set(v_state, '{log}', (select jsonb_agg(e order by o) from jsonb_array_elements(v_state -> 'log') with ordinality y(e, o) where o > jsonb_array_length(v_state -> 'log') - 300));
  end if;
  perform pl_private.validate_state(v_state);
  perform pl_private.push_history(s);
  update pl_private.sessions set state = v_state, version = s.version + 1, updated_at = now() where id = p_id;
  v_tok := translate(encode(extensions.gen_random_bytes(24), 'base64'), '+/', '-_');
  insert into pl_private.claims (session_id, player_id, token_hash) values (p_id, v_pid, pl_private.key_hash(v_tok));
  return jsonb_build_object('ok', true, 'token', v_tok, 'player', v_pid, 'name', v_name, 'version', s.version + 1);
end $$;
revoke all on function pl_private.register_player(text, text, text, text) from public, anon, authenticated;

-- Player-link registration: valid player code, registration open, rate limits.
create or replace function pl_private.register_self(p_id text, p_code text, p_name text, p_g text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare st jsonb;
begin
  perform pl_private.rate('reg:' || pl_private.client_ip(), 6, 600);
  perform pl_private.rate('reg:sess:' || coalesce(left(p_id, 40), ''), 40, 600);
  perform pl_private.require_session(p_id);
  -- returned, not raised, so a wrong code still counts toward the bad-link lockout (a raise would roll the counter back)
  if not pl_private.code_ok(p_id, p_code) then
    return jsonb_build_object('error', 'This player link is not valid. Ask the organizer for the current player link.', 'status', 403);
  end if;
  select state into st from pl_private.sessions where id = p_id;
  if coalesce((st -> 'settings' ->> 'regOpen')::boolean, true) = false then
    raise exception 'Registration is closed. Pick your name from the list, or ask the organizer to add you.' using errcode = 'P0403';
  end if;
  return pl_private.register_player(p_id, p_name, p_g, 'link');
end $$;
revoke all on function pl_private.register_self(text, text, text, text) from public, anon, authenticated;

-- A phone releases its own claim (it must hold the claim token) so it can pick a different name.
create or replace function pl_private.release_own_claim(p_id text, p_code text, p_token text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  perform pl_private.rate('unclaim:' || pl_private.client_ip(), 20, 600);
  perform pl_private.require_session(p_id);
  -- returned, not raised, so a wrong code still counts toward the bad-link lockout (a raise would roll the counter back)
  if not pl_private.code_ok(p_id, p_code) then
    return jsonb_build_object('error', 'This player link is not valid. Ask the organizer for the current player link.', 'status', 403);
  end if;
  if p_token is null or p_token !~ '^[A-Za-z0-9_-]{24,64}$' then return jsonb_build_object('ok', true, 'released', false); end if;
  delete from pl_private.claims where session_id = p_id and token_hash = pl_private.key_hash(p_token);
  get diagnostics n = row_count;
  begin perform realtime.send(jsonb_build_object('v', -1), 'v', 'pl:' || p_id, false); exception when others then null; end;
  return jsonb_build_object('ok', true, 'released', n > 0);
end $$;
revoke all on function pl_private.release_own_claim(text, text, text) from public, anon, authenticated;

create or replace function public.pl_register(p_id text, p_code text default null, p_name text default null, p_g text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.register_self(p_id, p_code, p_name, p_g);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0409' or sqlstate 'P0410' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
create or replace function public.pl_release_own_claim(p_id text, p_code text default null, p_token text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.release_own_claim(p_id, p_code, p_token);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0409' or sqlstate 'P0410' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
revoke all on function public.pl_register(text, text, text, text), public.pl_release_own_claim(text, text, text) from public;
grant execute on function public.pl_register(text, text, text, text), public.pl_release_own_claim(text, text, text) to anon, authenticated;
