-- 021: owner view of name claims (one phone per player name, migration 011).
-- The owner can list claims (session id and name, player id and name, claimed time; never tokens) and release one.
-- Releasing frees the name so any phone can pick it again; the phone that held it is told on its next refresh.
-- Claims hold no user content (only a hashed token), so a release is immediate, with no 48-hour backup.
-- Additive: two owner functions; no table or policy changes.

create or replace function public.pl_owner_list_claims(p_key text, p_session text default null, p_limit integer default 100, p_offset integer default 0) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c integer; v_limit integer; v_off integer; v_total integer; v_rows jsonb;
begin
  c := pl_private.owner_ok(p_key);
  if c <> 0 then return pl_private.owner_denied(c); end if;
  if p_session is not null and p_session !~ '^[a-f0-9]{16,32}$' then return jsonb_build_object('error', 'Bad session id.', 'status', 400); end if;
  v_limit := least(greatest(coalesce(p_limit, 100), 1), 200);
  v_off := greatest(coalesce(p_offset, 0), 0);
  select count(*) into v_total from pl_private.claims cl where p_session is null or cl.session_id = p_session;
  select coalesce(jsonb_agg(r order by (r ->> 'claimed')::bigint desc), '[]'::jsonb) into v_rows from (
    select jsonb_build_object('session', cl.session_id, 'sessionName', s.name, 'player', cl.player_id,
             'playerName', (select left(p ->> 'name', 40) from jsonb_array_elements(coalesce(s.state -> 'players', '[]'::jsonb)) p where p ->> 'id' = cl.player_id limit 1),
             'claimed', (extract(epoch from cl.claimed_at) * 1000)::bigint) r
      from pl_private.claims cl join pl_private.sessions s on s.id = cl.session_id
     where p_session is null or cl.session_id = p_session
     order by cl.claimed_at desc limit v_limit offset v_off) q;
  return jsonb_build_object('rows', v_rows, 'total', v_total);
end $$;

create or replace function public.pl_owner_release_claim(p_key text, p_id text, p_player_id text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c integer; n integer;
begin
  c := pl_private.owner_ok(p_key);
  if c <> 0 then return pl_private.owner_denied(c); end if;
  if p_id is null or p_id !~ '^[a-f0-9]{16,32}$' then return jsonb_build_object('error', 'Bad session id.', 'status', 400); end if;
  if p_player_id is null or char_length(p_player_id) > 64 then return jsonb_build_object('error', 'Bad player id.', 'status', 400); end if;
  delete from pl_private.claims where session_id = p_id and player_id = p_player_id;
  get diagnostics n = row_count;
  if n = 0 then return jsonb_build_object('error', 'Claim not found', 'status', 404); end if;
  begin perform realtime.send(jsonb_build_object('v', -1), 'v', 'pl:' || p_id, false); exception when others then null; end;
  return jsonb_build_object('ok', true, 'released', true);
end $$;

revoke all on function public.pl_owner_list_claims(text, text, integer, integer), public.pl_owner_release_claim(text, text, text) from public;
grant execute on function public.pl_owner_list_claims(text, text, integer, integer), public.pl_owner_release_claim(text, text, text) to anon, authenticated;
