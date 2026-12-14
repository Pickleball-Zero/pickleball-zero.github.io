-- 025: poll attendance on sessions created from a poll (PP-65). Additive: three new private functions and two public
-- wrappers. No table changes, no changes to existing functions, so older pages keep working unchanged.
--
-- Which poll a session came from is read from the poll's own session list (polls.state.sessions[].sid, written by
-- pl_poll_add_session, which needs both the poll's and the session's organizer keys).
--
-- pl_session_poll(p_id, p_code): anyone holding the session's PLAYER link gets the linked poll's id and title (for the
--   "See the poll" button), and nothing else: no names, no hours, no counts.
-- pl_session_poll_admin(p_id, p_key): only the session's ORGANIZER link gets the poll id and title plus every answer
--   (name, hours, game limit), so the organizer page can show Going / Can't make it / No response yet / Answered the poll
--   but not free then. A wrong key returns an error and counts toward the shared wrong-key budget (admin_ok).
-- Players never get the answer list: the only function that returns it checks the organizer key.
create or replace function pl_private.session_poll_of(p_sid text) returns pl_private.polls
language sql stable security definer set search_path = '' as $$
  select p.* from pl_private.polls p
   where pl_private.id_ok(p_sid)
     and coalesce(p.state -> 'sessions', '[]'::jsonb) @> jsonb_build_array(jsonb_build_object('sid', p_sid))
     and not exists (select 1 from pl_private.poll_tombstones t where t.id = p.id)
   order by p.updated_at desc
   limit 1
$$;
revoke all on function pl_private.session_poll_of(text) from public, anon, authenticated;

create or replace function pl_private.session_poll(p_id text, p_code text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare p pl_private.polls;
begin
  perform pl_private.rate('spoll:' || pl_private.client_ip(), 120, 600);
  perform pl_private.require_session(p_id);
  -- returned, not raised, so a wrong code still counts toward the bad-link lockout (a raise would roll the counter back)
  if not pl_private.code_ok(p_id, p_code) then
    return jsonb_build_object('error', 'This player link is not valid. Ask the organizer for the current player link.', 'status', 403);
  end if;
  p := pl_private.session_poll_of(p_id);
  if p.id is null then return jsonb_build_object('ok', true, 'poll', null); end if;
  return jsonb_build_object('ok', true, 'poll', p.id, 'name', p.name);
end $$;
revoke all on function pl_private.session_poll(text, text) from public, anon, authenticated;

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
    'list', (select coalesce(jsonb_agg(jsonb_build_object('name', r.name, 'slots', to_jsonb(r.slots), 'max', r.max_games)
               order by r.created_at), '[]'::jsonb)
             from pl_private.poll_responses r where r.poll_id = p.id),
    'serverTime', (extract(epoch from now()) * 1000)::bigint);
end $$;
revoke all on function pl_private.session_poll_admin(text, text) from public, anon, authenticated;

create or replace function public.pl_session_poll(p_id text, p_code text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.session_poll(p_id, p_code);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0409' or sqlstate 'P0410' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
create or replace function public.pl_session_poll_admin(p_id text, p_key text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.session_poll_admin(p_id, p_key);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0409' or sqlstate 'P0410' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
revoke all on function public.pl_session_poll(text, text), public.pl_session_poll_admin(text, text) from public;
grant execute on function public.pl_session_poll(text, text), public.pl_session_poll_admin(text, text) to anon, authenticated;
