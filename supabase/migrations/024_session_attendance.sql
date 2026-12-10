-- 024: session details and attendance (PP-55). Additive: one new private function, its public wrapper, and extra keys in
-- the poll's session rows. No table changes.
--
-- The organizer keeps the details in the session state (state.event = { loc, min, max, cancelled, cancelledAt }) and edits
-- them with the shared engine (pl_admin_save), like every other organizer change. validate_state does not reject these keys.
--
-- pl_session_rsvp(p_id, p_code, p_token, p_status): a player answers Going ('going') or Can't ('cant') from their own phone,
-- before the first round. Like pl_player_self (020) there is no player id argument: the claim token decides whose name changes.
-- Attendance follows the check-in state, the same rules as the engine (engine.js attendance / settleAttendance):
--   going = checked in (active);  wait = waitlist (rsvp 'wait', checked out, ordered by rsvpAt);  cant = rsvp 'cant'.
-- Going when state.event.max players are already going puts the player on the waitlist. A fresh sign-up (pl_register or
-- pl_poll_register leave the new name checked in with no rsvpAt) is checked against the maximum the first time it answers.
-- Can't from a going player frees a spot: the first waitlisted player moves up (checked in, upAt set).
-- Under a row lock, so two phones answering at the same moment can't both take the last spot.
-- state.selfPending = true makes the organizer's next action rebuild the upcoming round (same as 020). A log line records it.
create or replace function pl_private.session_rsvp(p_id text, p_code text, p_token text, p_status text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  s pl_private.sessions;
  v_pid text; v_idx integer; p jsonb; v_state jsonb; v_msg text; v_res text;
  v_max integer; v_going integer; v_was_going boolean; w_idx integer; w jsonb;
  now_ms bigint := (extract(epoch from now()) * 1000)::bigint;
begin
  perform pl_private.rate('rsvp:' || pl_private.client_ip(), 40, 600);
  perform pl_private.require_session(p_id);
  -- returned, not raised, so a wrong code still counts toward the bad-link lockout (a raise would roll the counter back)
  if not pl_private.code_ok(p_id, p_code) then
    return jsonb_build_object('error', 'This player link is not valid. Ask the organizer for the current player link.', 'status', 403);
  end if;
  v_pid := pl_private.claim_of(p_id, p_token);
  if v_pid is null then
    return jsonb_build_object('error', 'Pick your name on this phone first.', 'status', 403);
  end if;
  if p_status is null or p_status not in ('going', 'cant') then
    raise exception 'Unknown request.' using errcode = 'P0400';
  end if;
  select * into s from pl_private.sessions where id = p_id for update;
  if not found then raise exception 'Session not found.' using errcode = 'P0404'; end if;
  if coalesce((s.state ->> 'ended')::boolean, false) then
    raise exception 'This session has ended.' using errcode = 'P0409';
  end if;
  if exists (select 1 from jsonb_array_elements(coalesce(s.state -> 'rounds', '[]'::jsonb)) r where r ->> 'status' <> 'upcoming') then
    raise exception 'The session has started. Check in or out on your player page, or ask the organizer.' using errcode = 'P0409';
  end if;
  if p_status = 'going' and coalesce((s.state -> 'event' ->> 'cancelled')::boolean, false) then
    raise exception 'This session is cancelled.' using errcode = 'P0409';
  end if;
  select (o - 1)::integer, e into v_idx, p from jsonb_array_elements(s.state -> 'players') with ordinality x(e, o)
   where e ->> 'id' = v_pid limit 1;
  if p is null or coalesce((p ->> 'removed')::boolean, false) then
    raise exception 'Your name is no longer on the list. Ask the organizer.' using errcode = 'P0404';
  end if;
  v_max := case when (s.state -> 'event' ->> 'max') ~ '^[0-9]{1,3}$' then (s.state -> 'event' ->> 'max')::integer end;
  if v_max is not null and (v_max < 2 or v_max > 120) then v_max := null; end if;
  select count(*) into v_going from jsonb_array_elements(s.state -> 'players') e
   where coalesce((e ->> 'removed')::boolean, false) = false and coalesce((e ->> 'active')::boolean, false);
  v_was_going := coalesce((p ->> 'active')::boolean, false);

  if p_status = 'going' then
    if v_was_going then
      -- a fresh sign-up answers for the first time: it only keeps its spot if there was room without it
      if p ? 'rsvpAt' or v_max is null or v_going - 1 < v_max then
        return jsonb_build_object('ok', true, 'rsvp', 'going', 'effect', 'none', 'version', s.version);
      end if;
      p := (p - 'leaveAfter' - 'selfOut' - 'leftAt') || jsonb_build_object('active', false, 'rsvp', 'wait', 'rsvpAt', coalesce((p ->> 'joinedAt')::bigint, now_ms));
      v_res := 'wait'; v_msg := (p ->> 'name') || ' is on the waitlist (the session is full).';
    elsif p ->> 'rsvp' = 'wait' and v_max is not null and v_going >= v_max then
      return jsonb_build_object('ok', true, 'rsvp', 'wait', 'effect', 'none', 'version', s.version);
    elsif v_max is not null and v_going >= v_max then
      p := (p - 'leaveAfter' - 'selfOut' - 'leftAt') || jsonb_build_object('active', false, 'rsvp', 'wait', 'rsvpAt', now_ms);
      v_res := 'wait'; v_msg := (p ->> 'name') || ' is on the waitlist (the session is full).';
    else
      p := (p - 'rsvp' - 'leaveAfter' - 'selfOut' - 'leftAt') || jsonb_build_object('active', true, 'rsvpAt', now_ms);
      v_res := 'going'; v_msg := (p ->> 'name') || ' is going (from their phone).';
    end if;
  else
    if p ->> 'rsvp' = 'cant' and not v_was_going then
      return jsonb_build_object('ok', true, 'rsvp', 'cant', 'effect', 'none', 'version', s.version);
    end if;
    p := (p - 'leaveAfter' - 'selfOut' - 'leftAt' - 'upAt') || jsonb_build_object('active', false, 'rsvp', 'cant', 'rsvpAt', now_ms);
    v_res := 'cant'; v_msg := (p ->> 'name') || ' can''t make it (from their phone).';
  end if;
  v_state := jsonb_set(s.state, array['players', v_idx::text], p);
  v_state := jsonb_set(v_state, '{log}', coalesce(v_state -> 'log', '[]'::jsonb) || jsonb_build_array(jsonb_build_object('at', now_ms, 'msg', v_msg)));

  -- a spot opened: the first waitlisted player moves up
  if v_res = 'cant' and v_was_going then
    select (o - 1)::integer, e into w_idx, w from jsonb_array_elements(v_state -> 'players') with ordinality x(e, o)
     where coalesce((e ->> 'removed')::boolean, false) = false and not coalesce((e ->> 'active')::boolean, false) and e ->> 'rsvp' = 'wait'
     order by coalesce((e ->> 'rsvpAt')::bigint, 0), o limit 1;
    if w is not null and (v_max is null or v_going - 1 < v_max) then
      w := (w - 'rsvp') || jsonb_build_object('active', true, 'rsvpAt', now_ms, 'upAt', now_ms);
      v_state := jsonb_set(v_state, array['players', w_idx::text], w);
      v_state := jsonb_set(v_state, '{log}', (v_state -> 'log') || jsonb_build_array(jsonb_build_object('at', now_ms, 'msg', (w ->> 'name') || ' moved up from the waitlist.')));
    end if;
  end if;
  v_state := v_state || jsonb_build_object('selfPending', true);
  if jsonb_array_length(v_state -> 'log') > 300 then
    v_state := jsonb_set(v_state, '{log}', (select jsonb_agg(e order by o) from jsonb_array_elements(v_state -> 'log') with ordinality y(e, o) where o > jsonb_array_length(v_state -> 'log') - 300));
  end if;
  perform pl_private.validate_state(v_state);
  perform pl_private.push_history(s);
  update pl_private.sessions set state = v_state, version = s.version + 1, updated_at = now() where id = p_id;
  return jsonb_build_object('ok', true, 'rsvp', v_res, 'effect', 'changed', 'version', s.version + 1);
end $$;
revoke all on function pl_private.session_rsvp(text, text, text, text) from public, anon, authenticated;

create or replace function public.pl_session_rsvp(p_id text, p_code text default null, p_token text default null, p_status text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.session_rsvp(p_id, p_code, p_token, p_status);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0409' or sqlstate 'P0410' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
revoke all on function public.pl_session_rsvp(text, text, text, text) from public;
grant execute on function public.pl_session_rsvp(text, text, text, text) to anon, authenticated;

-- Poll session rows (014) gain 'ev': location, minimum, maximum, cancelled, how many are going and waitlisted, game type and
-- format, so poll responders' cards and the organizer's invite text can show them. Existing keys are unchanged.
create or replace function pl_private.poll_session_rows(p_state jsonb, p_full boolean) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(
    case when s.id is not null then jsonb_build_object('sid', w ->> 'sid', 'status', 'ok', 'name', s.name,
                'date', s.state ->> 'date', 'time', s.state ->> 'time',
                'ended', coalesce((s.state ->> 'ended') in ('true', 't'), false),
                'started', exists (select 1 from jsonb_array_elements(coalesce(s.state -> 'rounds', '[]'::jsonb)) r where r ->> 'status' <> 'upcoming'),
                'regOpen', coalesce((s.state -> 'settings' ->> 'regOpen') <> 'false', true),
                'added', (w ->> 'added')::bigint,
                'ev', jsonb_build_object(
                  'loc', coalesce(left(s.state -> 'event' ->> 'loc', 120), ''),
                  'min', case when (s.state -> 'event' ->> 'min') ~ '^[0-9]{1,3}$' then (s.state -> 'event' ->> 'min')::integer end,
                  'max', case when (s.state -> 'event' ->> 'max') ~ '^[0-9]{1,3}$' then (s.state -> 'event' ->> 'max')::integer end,
                  'cancelled', coalesce((s.state -> 'event' ->> 'cancelled') in ('true', 't'), false),
                  'going', (select count(*) from jsonb_array_elements(coalesce(s.state -> 'players', '[]'::jsonb)) e
                             where coalesce((e ->> 'removed')::boolean, false) = false and coalesce((e ->> 'active')::boolean, false)),
                  'wait', (select count(*) from jsonb_array_elements(coalesce(s.state -> 'players', '[]'::jsonb)) e
                             where coalesce((e ->> 'removed')::boolean, false) = false and not coalesce((e ->> 'active')::boolean, false) and e ->> 'rsvp' = 'wait'),
                  'gt', coalesce(s.state -> 'settings' ->> 'gameType', 'doubles'),
                  'fmt', coalesce(s.state -> 'settings' ->> 'format', 'rotate')))
              || case when p_full then jsonb_build_object('pcode', w ->> 'pcode') else '{}'::jsonb end
         else jsonb_build_object('sid', w ->> 'sid', 'status', 'removed') end
    order by o), '[]'::jsonb)
  from jsonb_array_elements(coalesce(p_state -> 'sessions', '[]'::jsonb)) with ordinality y(w, o)
  left join pl_private.sessions s on s.id = (w ->> 'sid')
$$;
revoke all on function pl_private.poll_session_rows(jsonb, boolean) from public, anon, authenticated;
