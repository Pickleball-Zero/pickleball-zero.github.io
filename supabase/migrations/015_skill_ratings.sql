-- 015: self-reported skill ratings (DUPR-style), separately for doubles and singles.
-- Stored on the player object inside session state: players[].rd (doubles) and players[].rs (singles), each a number from
-- 2.000 to 8.000 with at most 3 decimals. A missing key means "NR" (not rated), the default for everybody.
-- Who may change a rating:
--   * the phone that holds the player's claim token (and the session's player code), through pl_set_rating below;
--   * the organizer, through the normal organizer save (it can also clear a rating by removing the key).
-- The same range check runs on every state write (validate_state), so no path can store an out-of-range value.
-- Backward compatible and additive: existing sessions have no rd/rs and pass the new check unchanged; the new function is
-- only called by the new client. Apply this migration BEFORE publishing the client that calls pl_set_rating.

create or replace function pl_private.rating_ok(j jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select case
    when j is null or jsonb_typeof(j) = 'null' then true
    when jsonb_typeof(j) <> 'number' then false
    else (j #>> '{}')::numeric between 2 and 8 and (j #>> '{}')::numeric = round((j #>> '{}')::numeric, 3)
  end
$$;

-- Same body as 001 plus the rating check (kept cheap: players are capped at 300).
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
end $$;

-- A phone sets the rating of the player it has claimed. Both ratings are sent every time: a number sets it, null clears it (NR).
create or replace function pl_private.set_rating(p_id text, p_code text, p_token text, p_dr numeric, p_sr numeric) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  s pl_private.sessions; v_pid text; v_players jsonb; v_state jsonb;
begin
  perform pl_private.rate('rating:' || pl_private.client_ip(), 60, 600);
  perform pl_private.rate('rating:sess:' || coalesce(left(p_id, 40), ''), 300, 600);
  perform pl_private.require_session(p_id);
  -- returned, not raised, so a wrong code still counts toward the bad-link lockout (a raise would roll the counter back)
  if not pl_private.code_ok(p_id, p_code) then
    return jsonb_build_object('error', 'This player link is not valid. Ask the organizer for the current player link.', 'status', 403);
  end if;
  v_pid := pl_private.claim_of(p_id, p_token);
  if v_pid is null then
    return jsonb_build_object('error', 'Pick your name on this phone first.', 'status', 403);
  end if;
  if (p_dr is not null and (p_dr < 2 or p_dr > 8 or p_dr <> round(p_dr, 3)))
     or (p_sr is not null and (p_sr < 2 or p_sr > 8 or p_sr <> round(p_sr, 3))) then
    raise exception 'Skill ratings must be from 2.000 to 8.000.' using errcode = 'P0400';
  end if;
  select * into s from pl_private.sessions where id = p_id for update;
  if not found then raise exception 'Session not found.' using errcode = 'P0404'; end if;
  if coalesce((s.state ->> 'ended')::boolean, false) then
    raise exception 'This session has ended.' using errcode = 'P0409';
  end if;
  select jsonb_agg(
           case when e ->> 'id' = v_pid
             then (e - 'rd' - 'rs')
                  || case when p_dr is not null then jsonb_build_object('rd', round(p_dr, 3)) else '{}'::jsonb end
                  || case when p_sr is not null then jsonb_build_object('rs', round(p_sr, 3)) else '{}'::jsonb end
             else e end order by o)
    into v_players from jsonb_array_elements(s.state -> 'players') with ordinality t(e, o);
  v_state := jsonb_set(s.state, '{players}', coalesce(v_players, '[]'::jsonb));
  if v_state = s.state then
    return jsonb_build_object('ok', true, 'player', v_pid, 'changed', false, 'version', s.version);
  end if;
  perform pl_private.validate_state(v_state);
  -- no undo-history entry: a rating edit is not something the organizer's Undo should step through
  update pl_private.sessions set state = v_state, version = s.version + 1, updated_at = now() where id = p_id;
  return jsonb_build_object('ok', true, 'player', v_pid, 'changed', true, 'version', s.version + 1);
end $$;
revoke all on function pl_private.set_rating(text, text, text, numeric, numeric) from public, anon, authenticated;

create or replace function public.pl_set_rating(p_id text, p_code text default null, p_token text default null, p_dr numeric default null, p_sr numeric default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.set_rating(p_id, p_code, p_token, p_dr, p_sr);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0409' or sqlstate 'P0410' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
revoke all on function public.pl_set_rating(text, text, text, numeric, numeric) from public;
grant execute on function public.pl_set_rating(text, text, text, numeric, numeric) to anon, authenticated;
