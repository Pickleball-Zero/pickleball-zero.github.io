-- 016: a Find a time poll needs a real title.
-- Before: pl_create_poll quietly fell back to the placeholder "Find a time" when the name was empty, so polls could not be
-- told apart. Now creating a poll requires a title (same cleanup and blocklist as before), and a rename cannot blank the
-- title or set it back to a placeholder. Existing polls keep their stored name; the app shows "Untitled poll" for a
-- missing/placeholder name until the organizer renames it.
-- Backward compatible: only these two functions change, no table changes. An old cached client that sends an empty name
-- now gets a clear "Give the poll a title" message instead of a placeholder-named poll.

create or replace function pl_private.poll_title_placeholder(p_name text) returns boolean
language sql immutable set search_path = '' as $$
  select lower(btrim(coalesce(p_name, ''))) in ('', 'find a time', 'untitled poll', 'untitled', 'poll', 'new poll')
$$;

create or replace function pl_private.create_poll(p_name text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_id text := encode(extensions.gen_random_bytes(16), 'hex');
  v_key text := translate(encode(extensions.gen_random_bytes(18), 'base64'), '+/', '-_');
  v_name text := nullif(pl_private.clean_name(p_name, 60), '');
begin
  perform pl_private.rate('pcreate:' || pl_private.client_ip(), 20, 3600);
  perform pl_private.rate('pcreate:all', 300, 3600);
  if pl_private.poll_title_placeholder(v_name) then raise exception 'Give the poll a title, for example Monthly Singles.' using errcode = 'P0400'; end if;
  if char_length(v_name) < 2 then raise exception 'Use at least 2 characters for the title.' using errcode = 'P0400'; end if;
  if pl_private.name_blocked(v_name) then raise exception 'Please choose a different poll name.' using errcode = 'P0400'; end if;
  insert into pl_private.polls (id, name, admin_key_hash, state)
    values (v_id, v_name, pl_private.key_hash(v_key), jsonb_build_object('minPlayers', 4, 'sessions', '[]'::jsonb));
  if random() < 0.05 then perform pl_private.housekeeping(); end if;
  return jsonb_build_object('id', v_id, 'key', v_key);
end $$;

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
    v_name := nullif(pl_private.clean_name(p_name, 60), '');
    if v_name is distinct from p.name then
      if pl_private.poll_title_placeholder(v_name) then raise exception 'Give the poll a title, for example Monthly Singles.' using errcode = 'P0400'; end if;
      if char_length(v_name) < 2 then raise exception 'Use at least 2 characters for the title.' using errcode = 'P0400'; end if;
      if pl_private.name_blocked(v_name) then raise exception 'Please choose a different poll name.' using errcode = 'P0400'; end if;
    end if;
  end if;
  if p_min is not null then
    if p_min < 2 or p_min > 64 then raise exception 'Target must be between 2 and 64 players.' using errcode = 'P0400'; end if;
    st := jsonb_set(st, '{minPlayers}', to_jsonb(p_min));
  end if;
  update pl_private.polls set name = v_name, state = st, version = p.version + 1, updated_at = now() where id = p_id;
  return jsonb_build_object('ok', true, 'version', p.version + 1, 'name', v_name);
end $$;
