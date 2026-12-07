-- 020: players check themselves in and out, and leave early, from their own phone.
-- Entry point pl_player_self(p_id, p_code, p_token, p_action). There is no player id argument: the claim token
-- (from pl_claim / pl_register) decides whose record changes, so a phone can only ever change its own name.
-- Needs a valid player code too (wrong codes count toward the same bad-link lockout).
-- The organizer setting state.settings.selfCheck (unset = allowed) turns it off.
-- Actions:
--   'in'    check in (also undoes an early leave);
--   'leave' (alias 'out') leaving early: if the player is in an unfinished game of the round on court they finish it
--           (player.leaveAfter = that round id; the organizer's engine takes them out when the next round starts),
--           otherwise they are checked out at once (active false, leftAt, selfOut);
--   'stay'  undo a pending "leaving after this round" (or check back in after leaving now).
-- Stats are untouched. state.selfPending = true makes the organizer's next action rebuild the upcoming round
-- (same pattern as regPending in 013). A log line records each change.
-- Backward compatible: one new private function and its public wrapper; existing RPCs and tables are unchanged.
create or replace function pl_private.player_self(p_id text, p_code text, p_token text, p_action text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  s pl_private.sessions;
  v_pid text; v_idx integer; p jsonb; v_cur jsonb; v_state jsonb; v_msg text; v_effect text;
  in_game boolean := false;
  now_ms bigint := (extract(epoch from now()) * 1000)::bigint;
  v_act text := case when p_action = 'out' then 'leave' else p_action end;
begin
  perform pl_private.rate('self:' || pl_private.client_ip(), 40, 600);
  perform pl_private.require_session(p_id);
  -- returned, not raised, so a wrong code still counts toward the bad-link lockout (a raise would roll the counter back)
  if not pl_private.code_ok(p_id, p_code) then
    return jsonb_build_object('error', 'This player link is not valid. Ask the organizer for the current player link.', 'status', 403);
  end if;
  v_pid := pl_private.claim_of(p_id, p_token);
  if v_pid is null then
    return jsonb_build_object('error', 'Pick your name on this phone first.', 'status', 403);
  end if;
  if v_act is null or v_act not in ('in', 'leave', 'stay') then
    raise exception 'Unknown request.' using errcode = 'P0400';
  end if;
  select * into s from pl_private.sessions where id = p_id for update;
  if not found then raise exception 'Session not found.' using errcode = 'P0404'; end if;
  if coalesce((s.state ->> 'ended')::boolean, false) then
    raise exception 'This session has ended.' using errcode = 'P0409';
  end if;
  if coalesce((s.state -> 'settings' ->> 'selfCheck')::boolean, true) = false then
    raise exception 'The organizer has turned off checking in and out from phones. Ask the organizer.' using errcode = 'P0403';
  end if;
  select (o - 1)::integer, e into v_idx, p from jsonb_array_elements(s.state -> 'players') with ordinality x(e, o)
   where e ->> 'id' = v_pid limit 1;
  if p is null or coalesce((p ->> 'removed')::boolean, false) then
    raise exception 'Your name is no longer on the list. Ask the organizer.' using errcode = 'P0404';
  end if;
  select r into v_cur from jsonb_array_elements(s.state -> 'rounds') r where r ->> 'status' = 'playing' limit 1;
  if v_cur is not null then
    select exists (select 1 from jsonb_array_elements(v_cur -> 'matches') m
                    where coalesce(m ->> 'status', 'pending') not in ('final', 'skipped')
                      and ((m -> 't1') ? v_pid or (m -> 't2') ? v_pid)) into in_game;
  end if;
  if v_act = 'in' or (v_act = 'stay' and not (p ? 'leaveAfter')) then
    if coalesce((p ->> 'active')::boolean, false) and not (p ? 'leaveAfter') then
      return jsonb_build_object('ok', true, 'effect', 'none', 'version', s.version);
    end if;
    p := (p - 'leaveAfter' - 'leftAt' - 'selfOut') || jsonb_build_object('active', true);
    v_msg := (p ->> 'name') || ' checked in from their phone.'; v_effect := 'in';
  elsif v_act = 'stay' then
    p := p - 'leaveAfter';
    v_msg := (p ->> 'name') || ' is staying after all (from their phone).'; v_effect := 'stay';
  else
    if not coalesce((p ->> 'active')::boolean, false) then
      return jsonb_build_object('ok', true, 'effect', 'none', 'version', s.version);
    end if;
    if in_game then
      if p ->> 'leaveAfter' = v_cur ->> 'id' then
        return jsonb_build_object('ok', true, 'effect', 'after', 'version', s.version);
      end if;
      p := p || jsonb_build_object('leaveAfter', v_cur ->> 'id');
      v_msg := (p ->> 'name') || ' is leaving after this round (from their phone).'; v_effect := 'after';
    else
      p := (p - 'leaveAfter') || jsonb_build_object('active', false, 'leftAt', now_ms, 'selfOut', true);
      v_msg := (p ->> 'name') || ' left early (from their phone).'; v_effect := 'now';
    end if;
  end if;
  v_state := jsonb_set(s.state, array['players', v_idx::text], p);
  v_state := v_state || jsonb_build_object('selfPending', true);
  v_state := jsonb_set(v_state, '{log}', coalesce(v_state -> 'log', '[]'::jsonb) || jsonb_build_array(jsonb_build_object('at', now_ms, 'msg', v_msg)));
  if jsonb_array_length(v_state -> 'log') > 300 then
    v_state := jsonb_set(v_state, '{log}', (select jsonb_agg(e order by o) from jsonb_array_elements(v_state -> 'log') with ordinality y(e, o) where o > jsonb_array_length(v_state -> 'log') - 300));
  end if;
  perform pl_private.validate_state(v_state);
  perform pl_private.push_history(s);
  update pl_private.sessions set state = v_state, version = s.version + 1, updated_at = now() where id = p_id;
  return jsonb_build_object('ok', true, 'effect', v_effect, 'version', s.version + 1);
end $$;
revoke all on function pl_private.player_self(text, text, text, text) from public, anon, authenticated;

create or replace function public.pl_player_self(p_id text, p_code text default null, p_token text default null, p_action text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.player_self(p_id, p_code, p_token, p_action);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0409' or sqlstate 'P0410' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
revoke all on function public.pl_player_self(text, text, text, text) from public;
grant execute on function public.pl_player_self(text, text, text, text) to anon, authenticated;
