-- 011: server-enforced player access.
-- Each session has a secret player code (stored only as a sha256 hash, like the organizer key). Player links carry it
-- (#/s/<id>/p/<code>); links without a valid code open the spectator view. Claim/release/code changes ping the session's
-- realtime topic with v = -1 so open pages refetch (claims do not change the session version). A device claims one player name with the code
-- and gets a random claim token (stored hashed). Score entry from player views needs the code + a valid claim token, and the
-- claimed player must be in the match; "entered by" is the claimed player's name. The organizer key still edits anything.
-- The code itself is derived on the organizer's device (HMAC of the organizer key), so every organizer device can show the
-- same player link. Existing sessions start with no code: the organizer's next visit sets it (gen 1).

alter table pl_private.sessions add column if not exists player_code_hash text;
alter table pl_private.sessions add column if not exists player_code_gen integer not null default 0;

create table if not exists pl_private.claims (
  session_id text not null references pl_private.sessions (id) on delete cascade,
  player_id text not null,
  token_hash text not null,
  claimed_at timestamptz not null default now(),
  primary key (session_id, player_id)
);
create unique index if not exists claims_token_idx on pl_private.claims (session_id, token_hash);
alter table pl_private.claims enable row level security;
revoke all on table pl_private.claims from public, anon, authenticated;
drop policy if exists deny_api_roles on pl_private.claims;
create policy deny_api_roles on pl_private.claims as restrictive for all to anon, authenticated using (false) with check (false);

-- Player-code check: same constant-time hash compare and the same bad-key lockout buckets as the organizer key.
-- A missing code is not an attempt (old links just open the spectator view); a wrong code counts.
create or replace function pl_private.code_ok(p_id text, p_code text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  h text; provided text;
  dummy text := encode(extensions.digest(convert_to('pz-dummy-player-hash-v1', 'UTF8'), 'sha256'), 'hex');
  w timestamptz := to_timestamp(floor(extract(epoch from now()) / 600) * 600);
  n integer; n2 integer; ok boolean;
  ip text := pl_private.client_ip();
  sid text := case when pl_private.id_ok(p_id) then p_id else 'invalid' end;
begin
  if p_code is null or p_code = '' then return false; end if;
  select hits into n from pl_private.rate_limits where bucket = 'badkey:' || ip and window_start = w;
  select hits into n2 from pl_private.rate_limits where bucket = 'badkey:sess:' || sid || ':' || ip and window_start = w;
  if coalesce(n, 0) >= 30 or coalesce(n2, 0) >= 10 then return false; end if;
  provided := pl_private.key_hash(left(p_code, 200));
  if pl_private.id_ok(p_id) then select player_code_hash into h from pl_private.sessions where id = p_id; end if;
  ok := pl_private.hash_eq(provided, coalesce(h, dummy)) and h is not null and p_code ~ '^[A-Za-z0-9_-]{22,64}$';
  if ok then return true; end if;
  insert into pl_private.rate_limits as r (bucket, window_start, hits) values ('badkey:' || ip, w, 1)
    on conflict (bucket, window_start) do update set hits = r.hits + 1;
  insert into pl_private.rate_limits as r (bucket, window_start, hits) values ('badkey:sess:' || sid || ':' || ip, w, 1)
    on conflict (bucket, window_start) do update set hits = r.hits + 1;
  return false;
end $$;

-- Which player a claim token belongs to (null if none). Tokens are only ever compared as hashes.
create or replace function pl_private.claim_of(p_id text, p_token text) returns text
language sql stable security definer set search_path = '' as $$
  select c.player_id from pl_private.claims c
   where c.session_id = p_id and p_token ~ '^[A-Za-z0-9_-]{24,64}$' and c.token_hash = pl_private.key_hash(p_token)
   limit 1
$$;

create or replace function pl_private.check_code(p_id text, p_code text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform pl_private.require_session(p_id);
  return jsonb_build_object('ok', pl_private.code_ok(p_id, p_code));
end $$;

create or replace function pl_private.whoami(p_id text, p_code text, p_token text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform pl_private.rate('whoami:' || pl_private.client_ip(), 120, 60);
  perform pl_private.require_session(p_id);
  if not pl_private.code_ok(p_id, p_code) then return jsonb_build_object('codeOk', false, 'player', null); end if;
  return jsonb_build_object('codeOk', true, 'player', pl_private.claim_of(p_id, p_token));
end $$;

create or replace function pl_private.claim_player(p_id text, p_code text, p_player_id text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_name text; v_tok text; ins text; st jsonb;
begin
  perform pl_private.rate('claim:' || pl_private.client_ip(), 20, 60);
  perform pl_private.rate('claim:sess:' || coalesce(left(p_id, 40), ''), 120, 60);
  perform pl_private.require_session(p_id);
  if not pl_private.code_ok(p_id, p_code) then
    raise exception 'This player link is not valid. Ask the organizer for the current player link.' using errcode = 'P0403';
  end if;
  if p_player_id is null or p_player_id !~ '^[A-Za-z0-9_-]{1,40}$' then raise exception 'Pick a player.' using errcode = 'P0400'; end if;
  select state into st from pl_private.sessions where id = p_id;
  select pl_private.clean_name(p ->> 'name', 40) into v_name from jsonb_array_elements(st -> 'players') p
   where p ->> 'id' = p_player_id and coalesce((p ->> 'removed')::boolean, false) = false limit 1;
  if v_name is null then raise exception 'That player is not in this session.' using errcode = 'P0400'; end if;
  v_tok := translate(encode(extensions.gen_random_bytes(24), 'base64'), '+/', '-_');
  insert into pl_private.claims (session_id, player_id, token_hash) values (p_id, p_player_id, pl_private.key_hash(v_tok))
    on conflict (session_id, player_id) do nothing returning player_id into ins;
  if ins is null then raise exception 'Just taken, pick another.' using errcode = 'P0409'; end if;
  begin perform realtime.send(jsonb_build_object('v', -1), 'v', 'pl:' || p_id, false); exception when others then null; end;
  return jsonb_build_object('ok', true, 'token', v_tok, 'player', p_player_id, 'name', v_name);
end $$;

create or replace function pl_private.release_claim(p_id text, p_key text, p_player_id text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  perform pl_private.require_session(p_id);
  if not pl_private.admin_ok(p_id, p_key) then raise exception 'Organizer link required for that.' using errcode = 'P0403'; end if;
  delete from pl_private.claims where session_id = p_id and player_id = p_player_id;
  get diagnostics n = row_count;
  begin perform realtime.send(jsonb_build_object('v', -1), 'v', 'pl:' || p_id, false); exception when others then null; end;
  return jsonb_build_object('ok', true, 'released', n > 0);
end $$;

-- Organizer sets (or regenerates) the player code. Regenerating invalidates the old player link; existing name claims stay
-- (those phones keep their name once they open the new link). The organizer can release names one by one.
create or replace function pl_private.set_player_code(p_id text, p_key text, p_code text, p_gen integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare cur integer;
begin
  perform pl_private.rate('pcode:' || pl_private.client_ip(), 30, 600);
  perform pl_private.require_session(p_id);
  if not pl_private.admin_ok(p_id, p_key) then raise exception 'Organizer link required for that.' using errcode = 'P0403'; end if;
  if p_code is null or p_code !~ '^[A-Za-z0-9_-]{22,64}$' then raise exception 'Bad player code.' using errcode = 'P0400'; end if;
  if p_gen is null or p_gen < 1 or p_gen > 100000 then raise exception 'Bad player code version.' using errcode = 'P0400'; end if;
  select player_code_gen into cur from pl_private.sessions where id = p_id for update;
  if p_gen < cur then return jsonb_build_object('ok', false, 'gen', cur); end if;
  update pl_private.sessions set player_code_hash = pl_private.key_hash(p_code), player_code_gen = p_gen where id = p_id;
  begin perform realtime.send(jsonb_build_object('v', -1), 'v', 'pl:' || p_id, false); exception when others then null; end;
  return jsonb_build_object('ok', true, 'gen', p_gen);
end $$;

-- get_session also says which player ids are claimed (never tokens) and the player-code version.
create or replace function pl_private.get_session(p_id text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s pl_private.sessions; g text := pl_private.lookup_gate(p_id);
begin
  if g = 'ok' then
    select * into s from pl_private.sessions where id = p_id;
    if found then
      return jsonb_build_object('id', s.id, 'name', s.name, 'version', s.version,
        'updated', (extract(epoch from s.updated_at) * 1000)::bigint,
        'serverTime', (extract(epoch from now()) * 1000)::bigint, 'state', s.state,
        'claimed', coalesce((select jsonb_agg(c.player_id order by c.player_id) from pl_private.claims c where c.session_id = s.id), '[]'::jsonb),
        'pcGen', s.player_code_gen, 'pcSet', s.player_code_hash is not null);
    end if;
    return null;
  end if;
  if g like 'deleted:%' then
    return jsonb_build_object('id', p_id, 'deleted', true, 'reason', substr(g, 9), 'message', pl_private.removed_msg(substr(g, 9)));
  end if;
  if g = 'locked' then
    return jsonb_build_object('error', pl_private.locked_msg(), 'status', 429, 'code', 'locked');
  end if;
  return null;
end $$;

drop function if exists public.pl_submit_score(text, text, integer, integer, integer[], boolean, text, bigint, text);
drop function if exists public.pl_submit_series(text, text, jsonb, text, bigint, text);
drop function if exists pl_private.submit_score(text, text, integer, integer, integer[], boolean, text, bigint, text);
drop function if exists pl_private.submit_series(text, text, jsonb, text, bigint, text);

CREATE OR REPLACE FUNCTION pl_private.submit_score(p_id text, p_match_id text, p_s1 integer, p_s2 integer, p_scores integer[], p_capped boolean, p_by text, p_base_at bigint, p_code text, p_token text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = ''
AS $fn$
declare
  s pl_private.sessions; st jsonb; rnd jsonb; m jsonb; ri integer; mi integer;
  gto integer; wby integer; hi integer; lo integer; v_by text; now_ms bigint; msg text; sc integer[]; old jsonb; v_me text;
begin
  perform pl_private.rate('score:' || coalesce(p_id, ''), 120, 60);
  perform pl_private.rate('scoreip:' || pl_private.client_ip(), 60, 60);
  perform pl_private.require_session(p_id);
  select * into s from pl_private.sessions where id = p_id for update;
  if not found then raise exception 'Session not found.' using errcode = 'P0404'; end if;
  st := s.state;
  if coalesce((st ->> 'ended')::boolean, false) then raise exception 'This session has ended.' using errcode = 'P0400'; end if;
  if coalesce((st -> 'settings' ->> 'allowPlayerScores')::boolean, true) is not true then
    raise exception 'The organizer is entering scores for this session.' using errcode = 'P0403';
  end if;
  select (x.ord - 1)::int, x.r into ri, rnd from jsonb_array_elements(st -> 'rounds') with ordinality x(r, ord)
   where x.r ->> 'status' = 'playing' limit 1;
  if ri is null then raise exception 'Only games in the current round can be scored here. Ask the organizer to fix older games.' using errcode = 'P0400'; end if;
  select (x.ord - 1)::int, x.mm into mi, m from jsonb_array_elements(rnd -> 'matches') with ordinality x(mm, ord)
   where x.mm ->> 'id' = p_match_id limit 1;
  if mi is null then raise exception 'Only games in the current round can be scored here. Ask the organizer to fix older games.' using errcode = 'P0400'; end if;
  if coalesce((m ->> 'bestOf')::int, 1) > 1 and m ->> 'kind' <> 'cutthroat' then
    raise exception 'This match is a best-of series. Refresh the page and enter each game.' using errcode = 'P0400';
  end if;
  if not pl_private.code_ok(p_id, p_code) then
    raise exception 'Ask the organizer for the player link to enter scores.' using errcode = 'P0403';
  end if;
  v_me := pl_private.claim_of(p_id, p_token);
  if v_me is null then
    raise exception 'Pick your name on the player link first. Only players in this match or the organizer can change this score.' using errcode = 'P0403';
  end if;
  if not ((m -> 't1') ? v_me or (m -> 't2') ? v_me) then
    raise exception 'Only players in this match or the organizer can change this score.' using errcode = 'P0403';
  end if;
  old := pl_private.score_snap(m);

  select pl_private.clean_name(p ->> 'name', 30) into v_by from jsonb_array_elements(st -> 'players') p where p ->> 'id' = v_me limit 1;
  if coalesce(v_by, '') = '' then v_by := 'Player'; end if;
  now_ms := (extract(epoch from clock_timestamp()) * 1000)::bigint;

  if m ->> 'kind' = 'cutthroat' then
    sc := p_scores;
    if sc is null or cardinality(sc) <> 3 or exists (select 1 from unnest(sc) v where v is null or v < 0 or v > 99) then
      raise exception 'Enter all three scores.' using errcode = 'P0400';
    end if;
    if m ->> 'status' = 'final' and (p_base_at is null or (m ->> 'at') is distinct from p_base_at::text) then
      return jsonb_build_object('conflict', true, 'error', 'Someone already entered this score.', 'current', m);
    end if;
    m := m || jsonb_build_object('scores', to_jsonb(sc), 's1', (select max(v) from unnest(sc) v), 's2', 0);
    msg := 'Court ' || (m ->> 'court') || ': ' || array_to_string(sc, '-') || ' entered by ' || v_by;
  else
    if p_s1 is null or p_s2 is null or p_s1 < 0 or p_s2 < 0 or p_s1 > 99 or p_s2 > 99 then
      raise exception 'Scores must be whole numbers.' using errcode = 'P0400';
    end if;
    if p_s1 = p_s2 then raise exception 'A game cannot end tied.' using errcode = 'P0400'; end if;
    if not coalesce(p_capped, false) then
      gto := coalesce((st -> 'settings' ->> 'gameTo')::int, 11);
      wby := coalesce((st -> 'settings' ->> 'winBy')::int, 2);
      hi := greatest(p_s1, p_s2); lo := least(p_s1, p_s2);
      if hi < gto then raise exception 'Games go to %. If time ran out, tick "Time cap".', gto using errcode = 'P0400'; end if;
      if hi - lo < wby then raise exception 'Must win by %.', wby using errcode = 'P0400'; end if;
      if hi > gto and hi - lo <> wby then raise exception 'Past %, the winner should be ahead by exactly %.', gto, wby using errcode = 'P0400'; end if;
    end if;
    if m ->> 'status' = 'final' and (p_base_at is null or (m ->> 'at') is distinct from p_base_at::text)
       and not ((m ->> 's1')::int is not distinct from p_s1 and (m ->> 's2')::int is not distinct from p_s2) then
      return jsonb_build_object('conflict', true, 'error', format('A score was already entered: %s-%s. Replace it?', m ->> 's1', m ->> 's2'), 'current', m);
    end if;
    m := m || jsonb_build_object('s1', p_s1, 's2', p_s2, 'capped', coalesce(p_capped, false));
    msg := 'Court ' || (m ->> 'court') || ': ' || p_s1 || '-' || p_s2 || ' entered by ' || v_by;
  end if;
  m := m || jsonb_build_object('status', 'final', 'by', v_by, 'at', now_ms);
  m := pl_private.score_hist(m, old, v_by, now_ms);
  st := jsonb_set(st, array['rounds', ri::text, 'matches', mi::text], m);
  st := jsonb_set(st, '{log}', coalesce(st -> 'log', '[]'::jsonb) || jsonb_build_array(jsonb_build_object('at', now_ms, 'msg', msg)));
  if jsonb_array_length(st -> 'log') > 400 then
    st := jsonb_set(st, '{log}', (select jsonb_agg(e order by o) from jsonb_array_elements(st -> 'log') with ordinality y(e, o)
                                   where o > jsonb_array_length(st -> 'log') - 300));
  end if;
  perform pl_private.push_history(s);
  update pl_private.sessions set state = st, version = s.version + 1, updated_at = now() where id = p_id;
  return jsonb_build_object('ok', true, 'version', s.version + 1, 'match', m);
end $fn$;

CREATE OR REPLACE FUNCTION pl_private.submit_series(p_id text, p_match_id text, p_games jsonb, p_by text, p_base_at bigint, p_code text, p_token text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = ''
AS $fn$
declare
  s pl_private.sessions; st jsonb; rnd jsonb; m jsonb; ri integer; mi integer;
  gto integer; wby integer; bo integer; need integer; v_by text; now_ms bigint; msg text;
  g jsonb; n integer; a integer; b integer; cap boolean; w1 integer := 0; w2 integer := 0; ok_games jsonb := '[]'::jsonb;
  any_cap boolean := false; decided boolean; last_g jsonb; old jsonb; v_me text;
begin
  perform pl_private.rate('score:' || coalesce(p_id, ''), 120, 60);
  perform pl_private.rate('scoreip:' || pl_private.client_ip(), 60, 60);
  perform pl_private.require_session(p_id);
  select * into s from pl_private.sessions where id = p_id for update;
  if not found then raise exception 'Session not found.' using errcode = 'P0404'; end if;
  st := s.state;
  if coalesce((st ->> 'ended')::boolean, false) then raise exception 'This session has ended.' using errcode = 'P0400'; end if;
  if coalesce((st -> 'settings' ->> 'allowPlayerScores')::boolean, true) is not true then
    raise exception 'The organizer is entering scores for this session.' using errcode = 'P0403';
  end if;
  select (x.ord - 1)::int, x.r into ri, rnd from jsonb_array_elements(st -> 'rounds') with ordinality x(r, ord)
   where x.r ->> 'status' = 'playing' limit 1;
  if ri is null then raise exception 'Only games in the current round can be scored here. Ask the organizer to fix older games.' using errcode = 'P0400'; end if;
  select (x.ord - 1)::int, x.mm into mi, m from jsonb_array_elements(rnd -> 'matches') with ordinality x(mm, ord)
   where x.mm ->> 'id' = p_match_id limit 1;
  if mi is null then raise exception 'Only games in the current round can be scored here. Ask the organizer to fix older games.' using errcode = 'P0400'; end if;
  bo := coalesce((m ->> 'bestOf')::int, 1);
  if bo not in (3, 5) or m ->> 'kind' = 'cutthroat' then raise exception 'This match is a single game.' using errcode = 'P0400'; end if;  if not pl_private.code_ok(p_id, p_code) then
    raise exception 'Ask the organizer for the player link to enter scores.' using errcode = 'P0403';
  end if;
  v_me := pl_private.claim_of(p_id, p_token);
  if v_me is null then
    raise exception 'Pick your name on the player link first. Only players in this match or the organizer can change this score.' using errcode = 'P0403';
  end if;
  if not ((m -> 't1') ? v_me or (m -> 't2') ? v_me) then
    raise exception 'Only players in this match or the organizer can change this score.' using errcode = 'P0403';
  end if;
  old := pl_private.score_snap(m);
  need := (bo + 1) / 2;
  if p_games is null or jsonb_typeof(p_games) <> 'array' or jsonb_array_length(p_games) > bo then
    raise exception 'A best-of-% match has at most % games.', bo, bo using errcode = 'P0400';
  end if;
  select pl_private.clean_name(p ->> 'name', 30) into v_by from jsonb_array_elements(st -> 'players') p where p ->> 'id' = v_me limit 1;
  if coalesce(v_by, '') = '' then v_by := 'Player'; end if;
  now_ms := (extract(epoch from clock_timestamp()) * 1000)::bigint;
  gto := coalesce((st -> 'settings' ->> 'gameTo')::int, 11);
  wby := coalesce((st -> 'settings' ->> 'winBy')::int, 2);

  n := 0;
  for g in select value from jsonb_array_elements(p_games) loop
    n := n + 1;
    if jsonb_typeof(g) <> 'array' or jsonb_array_length(g) < 2 or jsonb_typeof(g -> 0) <> 'number' or jsonb_typeof(g -> 1) <> 'number' then
      raise exception 'Game %: enter both scores.', n using errcode = 'P0400';
    end if;
    if w1 >= need or w2 >= need then raise exception 'The series was already decided before game %.', n using errcode = 'P0400'; end if;
    a := (g ->> 0)::int; b := (g ->> 1)::int;
    cap := coalesce((g ->> 2)::int, 0) = 1;
    if a < 0 or b < 0 or a > 99 or b > 99 then raise exception 'Game %: scores must be whole numbers.', n using errcode = 'P0400'; end if;
    if a = b then raise exception 'Game %: a game cannot end tied.', n using errcode = 'P0400'; end if;
    if not cap then
      if greatest(a, b) < gto then raise exception 'Game %: games go to %. If time ran out, tick "Time cap".', n, gto using errcode = 'P0400'; end if;
      if greatest(a, b) - least(a, b) < wby then raise exception 'Game %: must win by %.', n, wby using errcode = 'P0400'; end if;
      if greatest(a, b) > gto and greatest(a, b) - least(a, b) <> wby then raise exception 'Game %: past %, the winner should be ahead by exactly %.', n, gto, wby using errcode = 'P0400'; end if;
    end if;
    if cap then any_cap := true; end if;
    if a > b then w1 := w1 + 1; else w2 := w2 + 1; end if;
    ok_games := ok_games || jsonb_build_array(jsonb_build_array(a, b, case when cap then 1 else 0 end));
  end loop;

  if m ->> 'status' = 'final' and (p_base_at is null or (m ->> 'at') is distinct from p_base_at::text) and (m -> 'games') is distinct from ok_games then
    return jsonb_build_object('conflict', true, 'error', format('A score was already entered: %s-%s in games. Replace it?', m ->> 's1', m ->> 's2'), 'current', m);
  end if;

  decided := w1 >= need or w2 >= need;
  if n = 0 then
    m := m || jsonb_build_object('games', null, 's1', null, 's2', null, 'status', 'pending', 'by', null, 'at', null, 'capped', false);
    msg := 'Court ' || (m ->> 'court') || ': series cleared by ' || v_by;
  elsif decided then
    m := m || jsonb_build_object('games', ok_games, 's1', w1, 's2', w2, 'status', 'final', 'by', v_by, 'at', now_ms, 'capped', any_cap);
    msg := 'Court ' || (m ->> 'court') || ': series ' || w1 || '-' || w2 || ' entered by ' || v_by;
  else
    last_g := ok_games -> (n - 1);
    m := m || jsonb_build_object('games', ok_games, 's1', null, 's2', null, 'status', 'pending', 'by', v_by, 'at', null, 'capped', any_cap);
    msg := 'Court ' || (m ->> 'court') || ': game ' || n || ' ' || (last_g ->> 0) || '-' || (last_g ->> 1) || ' entered by ' || v_by || ' (series ' || w1 || '-' || w2 || ')';
  end if;
  m := pl_private.score_hist(m, old, v_by, now_ms);
  st := jsonb_set(st, array['rounds', ri::text, 'matches', mi::text], m);
  st := jsonb_set(st, '{log}', coalesce(st -> 'log', '[]'::jsonb) || jsonb_build_array(jsonb_build_object('at', now_ms, 'msg', msg)));
  if jsonb_array_length(st -> 'log') > 400 then
    st := jsonb_set(st, '{log}', (select jsonb_agg(e order by o) from jsonb_array_elements(st -> 'log') with ordinality y(e, o)
                                   where o > jsonb_array_length(st -> 'log') - 300));
  end if;
  perform pl_private.push_history(s);
  update pl_private.sessions set state = st, version = s.version + 1, updated_at = now() where id = p_id;
  return jsonb_build_object('ok', true, 'version', s.version + 1, 'match', m, 'decided', decided);
end $fn$;

revoke all on function pl_private.code_ok(text, text), pl_private.claim_of(text, text), pl_private.check_code(text, text),
  pl_private.whoami(text, text, text), pl_private.claim_player(text, text, text), pl_private.release_claim(text, text, text),
  pl_private.set_player_code(text, text, text, integer),
  pl_private.submit_score(text, text, integer, integer, integer[], boolean, text, bigint, text, text),
  pl_private.submit_series(text, text, jsonb, text, bigint, text, text) from public, anon, authenticated;

create or replace function public.pl_submit_score(p_id text, p_match_id text, p_s1 integer default null, p_s2 integer default null,
  p_scores integer[] default null, p_capped boolean default false, p_by text default null, p_base_at bigint default null,
  p_code text default null, p_token text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.submit_score(p_id, p_match_id, p_s1, p_s2, p_scores, p_capped, p_by, p_base_at, p_code, p_token);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0409' or sqlstate 'P0410' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
create or replace function public.pl_submit_series(p_id text, p_match_id text, p_games jsonb, p_by text default null, p_base_at bigint default null,
  p_code text default null, p_token text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.submit_series(p_id, p_match_id, p_games, p_by, p_base_at, p_code, p_token);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0409' or sqlstate 'P0410' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
create or replace function public.pl_check_code(p_id text, p_code text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.check_code(p_id, p_code);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0409' or sqlstate 'P0410' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
create or replace function public.pl_whoami(p_id text, p_code text default null, p_token text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.whoami(p_id, p_code, p_token);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0409' or sqlstate 'P0410' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
create or replace function public.pl_claim(p_id text, p_code text default null, p_player_id text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.claim_player(p_id, p_code, p_player_id);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0409' or sqlstate 'P0410' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
create or replace function public.pl_release_claim(p_id text, p_key text default null, p_player_id text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.release_claim(p_id, p_key, p_player_id);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0409' or sqlstate 'P0410' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
create or replace function public.pl_set_player_code(p_id text, p_key text default null, p_code text default null, p_gen integer default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.set_player_code(p_id, p_key, p_code, p_gen);
exception when sqlstate 'P0400' or sqlstate 'P0403' or sqlstate 'P0404' or sqlstate 'P0409' or sqlstate 'P0410' or sqlstate 'P0429' then
  return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;

revoke all on function public.pl_submit_score(text, text, integer, integer, integer[], boolean, text, bigint, text, text),
  public.pl_submit_series(text, text, jsonb, text, bigint, text, text), public.pl_check_code(text, text),
  public.pl_whoami(text, text, text), public.pl_claim(text, text, text), public.pl_release_claim(text, text, text),
  public.pl_set_player_code(text, text, text, integer) from public;
grant execute on function public.pl_submit_score(text, text, integer, integer, integer[], boolean, text, bigint, text, text),
  public.pl_submit_series(text, text, jsonb, text, bigint, text, text), public.pl_check_code(text, text),
  public.pl_whoami(text, text, text), public.pl_claim(text, text, text), public.pl_release_claim(text, text, text),
  public.pl_set_player_code(text, text, text, integer) to anon, authenticated;
