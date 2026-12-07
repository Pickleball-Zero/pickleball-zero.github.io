-- 017: "Stay in sync" for organizer devices (end-to-end encrypted).
-- A sync group holds ONE opaque blob: the organizer's own lists (sessions, leagues, polls, with their organizer keys) and the
-- list of linked devices, encrypted on the device with AES-GCM under a key derived (HKDF) from a random sync secret that
-- never reaches the server. The group is addressed by a separate HKDF-derived lookup id; the server stores only its sha256.
-- Linking: the inviting device stores the sync secret wrapped (AES-GCM) under a random one-time key that travels only in
-- the link's URL fragment; the server keeps the wrapped secret under the sha256 of a random link token, for 10 minutes, and
-- hands it out once (then erases it). Unknown link tokens count toward the existing bad-link lockout.
-- Unlinking a device rotates the secret: a new group is created and the old row keeps only per-device re-key envelopes
-- (ECDH, readable only by the remaining devices' private keys) so remaining devices can move over; the old blob is erased.
-- Housekeeping removes groups unused for 120 days and spent links after a day.
-- Additive: two new tables (RLS deny-all, no grants) and new SECURITY DEFINER functions; housekeeping gains two deletes.

create table if not exists pl_private.sync_groups (
  gid_hash text primary key check (gid_hash ~ '^[a-f0-9]{64}$'),
  version integer not null default 1,
  blob text check (blob is null or (char_length(blob) <= 400000 and blob ~ '^[A-Za-z0-9_-]+$')),
  moved boolean not null default false,
  rekey jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_used_at timestamptz not null default now(),
  moved_at timestamptz
);
create index if not exists sync_groups_last_used_idx on pl_private.sync_groups (last_used_at);
create table if not exists pl_private.sync_links (
  token_hash text primary key check (token_hash ~ '^[a-f0-9]{64}$'),
  gid_hash text not null,
  wrapped text check (wrapped is null or (char_length(wrapped) <= 400 and wrapped ~ '^[A-Za-z0-9_-]+$')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz
);
create index if not exists sync_links_gid_idx on pl_private.sync_links (gid_hash);
create index if not exists sync_links_expires_idx on pl_private.sync_links (expires_at);

do $$
declare t text;
begin
  foreach t in array array['sync_groups', 'sync_links'] loop
    execute format('alter table pl_private.%I enable row level security', t);
    execute format('revoke all on table pl_private.%I from public, anon, authenticated', t);
    execute format('drop policy if exists deny_api_roles on pl_private.%I', t);
    execute format('create policy deny_api_roles on pl_private.%I as restrictive for all to anon, authenticated using (false) with check (false)', t);
  end loop;
end $$;

-- lookup ids and link tokens are 32 random bytes as unpadded base64url (43 chars)
create or replace function pl_private.sync_tok_ok(p text) returns boolean
language sql immutable set search_path = '' as $$ select coalesce(p ~ '^[A-Za-z0-9_-]{43}$', false) $$;
create or replace function pl_private.sync_blob_ok(p text, p_max integer) returns boolean
language sql immutable set search_path = '' as $$ select coalesce(char_length(p) between 16 and p_max and p ~ '^[A-Za-z0-9_-]+$', false) $$;

create or replace function pl_private.sync_create(p_gid text, p_blob text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare h text;
begin
  perform pl_private.rate('screate:' || pl_private.client_ip(), 20, 3600);
  perform pl_private.rate('screate:all', 500, 3600);
  if not pl_private.sync_tok_ok(p_gid) or not pl_private.sync_blob_ok(p_blob, 400000) then raise exception 'Bad sync data.' using errcode = 'P0400'; end if;
  h := pl_private.key_hash(p_gid);
  insert into pl_private.sync_groups (gid_hash, blob) values (h, p_blob) on conflict (gid_hash) do nothing;
  if not found then raise exception 'Sync group already exists.' using errcode = 'P0409'; end if;
  if random() < 0.05 then perform pl_private.housekeeping(); end if;
  return jsonb_build_object('ok', true, 'version', 1);
end $$;

create or replace function pl_private.sync_get(p_gid text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare g pl_private.sync_groups;
begin
  perform pl_private.rate('sget:' || pl_private.client_ip(), 600, 600);
  if not pl_private.sync_tok_ok(p_gid) then raise exception 'Bad sync data.' using errcode = 'P0400'; end if;
  select * into g from pl_private.sync_groups where gid_hash = pl_private.key_hash(p_gid);
  if not found then return jsonb_build_object('error', 'This device is no longer linked.', 'status', 404, 'gone', true); end if;
  if g.last_used_at < now() - interval '1 hour' then
    update pl_private.sync_groups set last_used_at = now() where gid_hash = g.gid_hash;
  end if;
  return jsonb_build_object('ok', true, 'version', g.version, 'blob', g.blob, 'moved', g.moved, 'rekey', g.rekey);
end $$;

create or replace function pl_private.sync_put(p_gid text, p_version integer, p_blob text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare g pl_private.sync_groups;
begin
  perform pl_private.rate('sput:' || pl_private.client_ip(), 300, 600);
  if not pl_private.sync_tok_ok(p_gid) or not pl_private.sync_blob_ok(p_blob, 400000) then raise exception 'Bad sync data.' using errcode = 'P0400'; end if;
  select * into g from pl_private.sync_groups where gid_hash = pl_private.key_hash(p_gid) for update;
  if not found then return jsonb_build_object('error', 'This device is no longer linked.', 'status', 404, 'gone', true); end if;
  if g.moved then return jsonb_build_object('error', 'The sync key changed.', 'status', 409, 'moved', true); end if;
  if p_version is distinct from g.version then return jsonb_build_object('conflict', true, 'version', g.version); end if;
  update pl_private.sync_groups set blob = p_blob, version = g.version + 1, updated_at = now(), last_used_at = now() where gid_hash = g.gid_hash;
  return jsonb_build_object('ok', true, 'version', g.version + 1);
end $$;

-- Unlink with key rotation: the new group starts with the re-encrypted blob; the old row keeps only the re-key envelopes.
create or replace function pl_private.sync_rotate(p_gid text, p_version integer, p_new_gid text, p_new_blob text, p_rekey jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare g pl_private.sync_groups; nh text;
begin
  perform pl_private.rate('srotate:' || pl_private.client_ip(), 30, 3600);
  if not pl_private.sync_tok_ok(p_gid) or not pl_private.sync_tok_ok(p_new_gid) or p_gid = p_new_gid or not pl_private.sync_blob_ok(p_new_blob, 400000) then
    raise exception 'Bad sync data.' using errcode = 'P0400';
  end if;
  if p_rekey is null or jsonb_typeof(p_rekey) <> 'array' or jsonb_array_length(p_rekey) > 20 or length(p_rekey::text) > 20000 then
    raise exception 'Bad sync data.' using errcode = 'P0400';
  end if;
  select * into g from pl_private.sync_groups where gid_hash = pl_private.key_hash(p_gid) for update;
  if not found then return jsonb_build_object('error', 'This device is no longer linked.', 'status', 404, 'gone', true); end if;
  if g.moved then return jsonb_build_object('error', 'The sync key changed.', 'status', 409, 'moved', true); end if;
  if p_version is distinct from g.version then return jsonb_build_object('conflict', true, 'version', g.version); end if;
  nh := pl_private.key_hash(p_new_gid);
  insert into pl_private.sync_groups (gid_hash, blob) values (nh, p_new_blob) on conflict (gid_hash) do nothing;
  if not found then raise exception 'Sync group already exists.' using errcode = 'P0409'; end if;
  update pl_private.sync_groups set moved = true, blob = null, rekey = p_rekey, moved_at = now(), version = g.version + 1, updated_at = now()
   where gid_hash = g.gid_hash;
  delete from pl_private.sync_links where gid_hash = g.gid_hash;
  return jsonb_build_object('ok', true, 'version', 1);
end $$;

-- Stop syncing entirely (the last device leaves): removes the group and its links.
create or replace function pl_private.sync_delete(p_gid text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare h text; n integer;
begin
  perform pl_private.rate('sdelete:' || pl_private.client_ip(), 30, 3600);
  if not pl_private.sync_tok_ok(p_gid) then raise exception 'Bad sync data.' using errcode = 'P0400'; end if;
  h := pl_private.key_hash(p_gid);
  delete from pl_private.sync_links where gid_hash = h;
  delete from pl_private.sync_groups where gid_hash = h;
  get diagnostics n = row_count;
  return jsonb_build_object('ok', true, 'deleted', n > 0);
end $$;

-- A one-time link: replaces this group's earlier unused links. TTL is at most 10 minutes (shorter only for tests).
create or replace function pl_private.sync_link_create(p_gid text, p_token text, p_wrapped text, p_ttl integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare h text; ttl integer := least(greatest(coalesce(p_ttl, 600), 5), 600); exp timestamptz;
begin
  perform pl_private.rate('slink:' || pl_private.client_ip(), 30, 3600);
  if not pl_private.sync_tok_ok(p_gid) or not pl_private.sync_tok_ok(p_token) or not pl_private.sync_blob_ok(p_wrapped, 400) then
    raise exception 'Bad sync data.' using errcode = 'P0400';
  end if;
  h := pl_private.key_hash(p_gid);
  if not exists (select 1 from pl_private.sync_groups where gid_hash = h and not moved) then
    return jsonb_build_object('error', 'This device is no longer linked.', 'status', 404, 'gone', true);
  end if;
  delete from pl_private.sync_links where gid_hash = h and used_at is null;
  exp := now() + make_interval(secs => ttl);
  insert into pl_private.sync_links (token_hash, gid_hash, wrapped, expires_at) values (pl_private.key_hash(p_token), h, p_wrapped, exp);
  if random() < 0.05 then perform pl_private.housekeeping(); end if;
  return jsonb_build_object('ok', true, 'expiresAt', (extract(epoch from exp) * 1000)::bigint, 'ttl', ttl);
end $$;

-- Redeem a link once. Unknown tokens count toward the bad-link lockout (returned, not raised, so the count sticks).
create or replace function pl_private.sync_link_join(p_token text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  l pl_private.sync_links;
  w timestamptz := to_timestamp(floor(extract(epoch from now()) / 600) * 600);
  ip text := pl_private.client_ip(); n integer; n2 integer;
begin
  perform pl_private.rate('sjoin:' || ip, 60, 600);
  select hits into n from pl_private.rate_limits where bucket = 'badkey:' || ip and window_start = w;
  select hits into n2 from pl_private.rate_limits where bucket = 'badkey:sync:' || ip and window_start = w;
  if coalesce(n, 0) >= 30 or coalesce(n2, 0) >= 10 then
    return jsonb_build_object('error', 'Too many wrong links from this network. Wait 10 minutes and try again.', 'status', 429, 'locked', true);
  end if;
  if pl_private.sync_tok_ok(p_token) then
    select * into l from pl_private.sync_links where token_hash = pl_private.key_hash(p_token) for update;
  end if;
  if l.token_hash is null then
    insert into pl_private.rate_limits as r (bucket, window_start, hits) values ('badkey:' || ip, w, 1)
      on conflict (bucket, window_start) do update set hits = r.hits + 1;
    insert into pl_private.rate_limits as r (bucket, window_start, hits) values ('badkey:sync:' || ip, w, 1)
      on conflict (bucket, window_start) do update set hits = r.hits + 1;
    return jsonb_build_object('error', 'This link is not valid. Make a new one on your other device.', 'status', 403);
  end if;
  if l.used_at is not null or l.wrapped is null then
    return jsonb_build_object('error', 'This link was already used. Make a new one on your other device.', 'status', 410, 'used', true);
  end if;
  if l.expires_at < now() then
    update pl_private.sync_links set wrapped = null where token_hash = l.token_hash;
    return jsonb_build_object('error', 'This link expired. Make a new one on your other device.', 'status', 410, 'expired', true);
  end if;
  update pl_private.sync_links set used_at = now(), wrapped = null where token_hash = l.token_hash;
  return jsonb_build_object('ok', true, 'wrapped', l.wrapped);
end $$;

revoke all on function pl_private.sync_tok_ok(text), pl_private.sync_blob_ok(text, integer), pl_private.sync_create(text, text), pl_private.sync_get(text),
  pl_private.sync_put(text, integer, text), pl_private.sync_rotate(text, integer, text, text, jsonb), pl_private.sync_delete(text),
  pl_private.sync_link_create(text, text, text, integer), pl_private.sync_link_join(text) from public, anon, authenticated;

-- ---------- public entry points (errors come back as {error, status})
create or replace function public.pl_sync_create(p_gid text, p_blob text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.sync_create(p_gid, p_blob);
exception when sqlstate 'P0400' or sqlstate 'P0409' or sqlstate 'P0429' then return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
create or replace function public.pl_sync_get(p_gid text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.sync_get(p_gid);
exception when sqlstate 'P0400' or sqlstate 'P0429' then return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
create or replace function public.pl_sync_put(p_gid text, p_version integer, p_blob text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.sync_put(p_gid, p_version, p_blob);
exception when sqlstate 'P0400' or sqlstate 'P0429' then return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
create or replace function public.pl_sync_rotate(p_gid text, p_version integer, p_new_gid text, p_new_blob text, p_rekey jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.sync_rotate(p_gid, p_version, p_new_gid, p_new_blob, p_rekey);
exception when sqlstate 'P0400' or sqlstate 'P0409' or sqlstate 'P0429' then return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
create or replace function public.pl_sync_delete(p_gid text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.sync_delete(p_gid);
exception when sqlstate 'P0400' or sqlstate 'P0429' then return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
create or replace function public.pl_sync_link_create(p_gid text, p_token text, p_wrapped text, p_ttl integer default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.sync_link_create(p_gid, p_token, p_wrapped, p_ttl);
exception when sqlstate 'P0400' or sqlstate 'P0429' then return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
create or replace function public.pl_sync_link_join(p_token text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.sync_link_join(p_token);
exception when sqlstate 'P0400' or sqlstate 'P0429' then return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
revoke all on function public.pl_sync_create(text, text), public.pl_sync_get(text), public.pl_sync_put(text, integer, text),
  public.pl_sync_rotate(text, integer, text, text, jsonb), public.pl_sync_delete(text), public.pl_sync_link_create(text, text, text, integer),
  public.pl_sync_link_join(text) from public;
grant execute on function public.pl_sync_create(text, text), public.pl_sync_get(text), public.pl_sync_put(text, integer, text),
  public.pl_sync_rotate(text, integer, text, text, jsonb), public.pl_sync_delete(text), public.pl_sync_link_create(text, text, text, integer),
  public.pl_sync_link_join(text) to anon, authenticated;

-- ---------- housekeeping: previous body (014) + sync groups unused for 120 days and spent links
create or replace function pl_private.housekeeping() returns void
language plpgsql security definer set search_path = '' as $$
begin
  delete from pl_private.deleted_sessions where deleted_at < now() - interval '48 hours';
  delete from pl_private.delete_audit where deleted_at < now() - interval '48 hours';
  update pl_private.session_tombstones set name = null where name is not null and deleted_at < now() - interval '48 hours';
  insert into pl_private.session_tombstones (id, name, deleted_at, reason)
    select id, null, now(), 'expired' from pl_private.sessions where updated_at < now() - interval '120 days'
    on conflict (id) do nothing;
  delete from pl_private.sessions where updated_at < now() - interval '120 days';
  delete from pl_private.deleted_leagues where deleted_at < now() - interval '48 hours';
  insert into pl_private.league_tombstones (id, deleted_at, reason)
    select id, now(), 'expired' from pl_private.leagues where updated_at < now() - interval '120 days'
    on conflict (id) do nothing;
  delete from pl_private.leagues where updated_at < now() - interval '120 days';
  delete from pl_private.deleted_polls where deleted_at < now() - interval '48 hours';
  insert into pl_private.poll_tombstones (id, deleted_at, reason)
    select id, now(), 'expired' from pl_private.polls where updated_at < now() - interval '120 days'
    on conflict (id) do nothing;
  delete from pl_private.polls where updated_at < now() - interval '120 days';
  delete from pl_private.sync_links where expires_at < now() - interval '1 day';
  delete from pl_private.sync_groups where last_used_at < now() - interval '120 days';
  delete from pl_private.rate_limits where window_start < now() - interval '1 day';
end $$;
revoke all on function pl_private.housekeeping() from public, anon, authenticated;
