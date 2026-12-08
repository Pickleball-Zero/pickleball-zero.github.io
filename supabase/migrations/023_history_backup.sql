-- 023: Play History online copy, behind a backup code (end-to-end encrypted).
-- The device makes a random backup code. HKDF over the code gives two things: an AES-GCM key and a lookup id. The history
-- is encrypted on the device; the server stores only the ciphertext under sha256(lookup id). The code itself never
-- reaches the server, so neither the server nor the owner can read anyone's history.
-- Unknown lookup ids count toward the existing bad-link lockout (10 wrong codes per 10 minutes per network, plus the
-- shared 30-per-10-minutes limit). Ciphertext is capped at 350,000 characters (about 256 KB of history).
-- Housekeeping removes backups nobody has opened or updated for 1 year; owner-deleted copies are kept 48 hours.
-- Owner admin: list (short hash id, size, dates only), delete with a 48-hour backup or permanently, restore.
-- Additive: two new tables (RLS deny-all, no grants), new functions; housekeeping gains two deletes.

create table if not exists pl_private.history_backups (
  bid_hash text primary key check (bid_hash ~ '^[a-f0-9]{64}$'),
  version integer not null default 1,
  blob text not null check (char_length(blob) <= 350000 and blob ~ '^[A-Za-z0-9_-]+$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_used_at timestamptz not null default now()
);
create index if not exists history_backups_last_used_idx on pl_private.history_backups (last_used_at);
create table if not exists pl_private.deleted_history_backups (
  bid_hash text primary key check (bid_hash ~ '^[a-f0-9]{64}$'),
  version integer not null,
  blob text not null,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  last_used_at timestamptz not null,
  deleted_at timestamptz not null default now()
);
do $$
declare t text;
begin
  foreach t in array array['history_backups', 'deleted_history_backups'] loop
    execute format('alter table pl_private.%I enable row level security', t);
    execute format('revoke all on table pl_private.%I from public, anon, authenticated', t);
    execute format('drop policy if exists deny_api_roles on pl_private.%I', t);
    execute format('create policy deny_api_roles on pl_private.%I as restrictive for all to anon, authenticated using (false) with check (false)', t);
  end loop;
end $$;

-- 10-minute bad-code lockout, shared with the other bad-key buckets. Returns null when allowed, else the error.
create or replace function pl_private.hist_locked() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare w timestamptz := to_timestamp(floor(extract(epoch from now()) / 600) * 600); ip text := pl_private.client_ip(); n integer; n2 integer;
begin
  select hits into n from pl_private.rate_limits where bucket = 'badkey:' || ip and window_start = w;
  select hits into n2 from pl_private.rate_limits where bucket = 'badkey:hist:' || ip and window_start = w;
  if coalesce(n, 0) >= 30 or coalesce(n2, 0) >= 10 then
    return jsonb_build_object('error', 'Too many wrong backup codes from this network. Wait 10 minutes and try again.', 'status', 429, 'locked', true);
  end if;
  return null;
end $$;
create or replace function pl_private.hist_miss() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare w timestamptz := to_timestamp(floor(extract(epoch from now()) / 600) * 600); ip text := pl_private.client_ip();
begin
  insert into pl_private.rate_limits as r (bucket, window_start, hits) values ('badkey:' || ip, w, 1)
    on conflict (bucket, window_start) do update set hits = r.hits + 1;
  insert into pl_private.rate_limits as r (bucket, window_start, hits) values ('badkey:hist:' || ip, w, 1)
    on conflict (bucket, window_start) do update set hits = r.hits + 1;
  return jsonb_build_object('error', 'No online copy matches that backup code.', 'status', 404, 'gone', true);
end $$;

create or replace function pl_private.hist_create(p_id text, p_blob text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform pl_private.rate('hcreate:' || pl_private.client_ip(), 20, 3600);
  perform pl_private.rate('hcreate:all', 500, 3600);
  if not pl_private.sync_tok_ok(p_id) or not pl_private.sync_blob_ok(p_blob, 350000) then
    raise exception 'Your history is too big for the online copy, or the data is not valid.' using errcode = 'P0400';
  end if;
  insert into pl_private.history_backups (bid_hash, blob) values (pl_private.key_hash(p_id), p_blob) on conflict (bid_hash) do nothing;
  if not found then raise exception 'That backup already exists.' using errcode = 'P0409'; end if;
  if random() < 0.05 then perform pl_private.housekeeping(); end if;
  return jsonb_build_object('ok', true, 'version', 1);
end $$;

create or replace function pl_private.hist_get(p_id text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare b pl_private.history_backups; l jsonb;
begin
  perform pl_private.rate('hget:' || pl_private.client_ip(), 300, 600);
  l := pl_private.hist_locked(); if l is not null then return l; end if;
  if pl_private.sync_tok_ok(p_id) then select * into b from pl_private.history_backups where bid_hash = pl_private.key_hash(p_id); end if;
  if b.bid_hash is null then return pl_private.hist_miss(); end if;
  if b.last_used_at < now() - interval '1 hour' then update pl_private.history_backups set last_used_at = now() where bid_hash = b.bid_hash; end if;
  return jsonb_build_object('ok', true, 'version', b.version, 'blob', b.blob);
end $$;

create or replace function pl_private.hist_put(p_id text, p_version integer, p_blob text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare b pl_private.history_backups; l jsonb;
begin
  perform pl_private.rate('hput:' || pl_private.client_ip(), 200, 600);
  l := pl_private.hist_locked(); if l is not null then return l; end if;
  if not pl_private.sync_blob_ok(p_blob, 350000) then
    raise exception 'Your history is too big for the online copy, or the data is not valid.' using errcode = 'P0400';
  end if;
  if pl_private.sync_tok_ok(p_id) then select * into b from pl_private.history_backups where bid_hash = pl_private.key_hash(p_id) for update; end if;
  if b.bid_hash is null then return pl_private.hist_miss(); end if;
  if p_version is distinct from b.version then return jsonb_build_object('conflict', true, 'version', b.version); end if;
  update pl_private.history_backups set blob = p_blob, version = b.version + 1, updated_at = now(), last_used_at = now() where bid_hash = b.bid_hash;
  return jsonb_build_object('ok', true, 'version', b.version + 1);
end $$;

create or replace function pl_private.hist_delete(p_id text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare n integer := 0; l jsonb;
begin
  perform pl_private.rate('hdelete:' || pl_private.client_ip(), 30, 3600);
  l := pl_private.hist_locked(); if l is not null then return l; end if;
  if pl_private.sync_tok_ok(p_id) then delete from pl_private.history_backups where bid_hash = pl_private.key_hash(p_id); get diagnostics n = row_count; end if;
  if n = 0 then return pl_private.hist_miss(); end if;
  return jsonb_build_object('ok', true, 'deleted', true);
end $$;

revoke all on function pl_private.hist_locked(), pl_private.hist_miss(), pl_private.hist_create(text, text), pl_private.hist_get(text),
  pl_private.hist_put(text, integer, text), pl_private.hist_delete(text) from public, anon, authenticated;

create or replace function public.pl_hist_create(p_id text, p_blob text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.hist_create(p_id, p_blob);
exception when sqlstate 'P0400' or sqlstate 'P0409' or sqlstate 'P0429' then return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
create or replace function public.pl_hist_get(p_id text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.hist_get(p_id);
exception when sqlstate 'P0400' or sqlstate 'P0429' then return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
create or replace function public.pl_hist_put(p_id text, p_version integer, p_blob text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.hist_put(p_id, p_version, p_blob);
exception when sqlstate 'P0400' or sqlstate 'P0429' then return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
create or replace function public.pl_hist_delete(p_id text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin return pl_private.hist_delete(p_id);
exception when sqlstate 'P0400' or sqlstate 'P0429' then return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
revoke all on function public.pl_hist_create(text, text), public.pl_hist_get(text), public.pl_hist_put(text, integer, text), public.pl_hist_delete(text) from public;
grant execute on function public.pl_hist_create(text, text), public.pl_hist_get(text), public.pl_hist_put(text, integer, text), public.pl_hist_delete(text) to anon, authenticated;

-- ---------- owner admin (sizes and dates only; the history stays encrypted)
create or replace function public.pl_owner_list_history_backups(p_key text, p_limit integer default 50, p_offset integer default 0) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c integer; v_limit integer; v_off integer; v_total integer; v_rows jsonb;
begin
  c := pl_private.owner_ok(p_key);
  if c <> 0 then return pl_private.owner_denied(c); end if;
  v_limit := least(greatest(coalesce(p_limit, 50), 1), 100);
  v_off := greatest(coalesce(p_offset, 0), 0);
  select count(*) into v_total from pl_private.history_backups;
  select coalesce(jsonb_agg(r order by (r ->> 'lastUsed')::bigint desc), '[]'::jsonb) into v_rows from (
    select jsonb_build_object('id', b.bid_hash, 'version', b.version, 'bytes', char_length(b.blob),
             'created', (extract(epoch from b.created_at) * 1000)::bigint,
             'updated', (extract(epoch from b.updated_at) * 1000)::bigint,
             'lastUsed', (extract(epoch from b.last_used_at) * 1000)::bigint) r
      from pl_private.history_backups b order by b.last_used_at desc limit v_limit offset v_off) q;
  return jsonb_build_object('rows', v_rows, 'total', v_total);
end $$;

create or replace function public.pl_owner_delete_history_backup(p_key text, p_id text, p_permanent boolean default false) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c integer; b pl_private.history_backups; n integer; m integer;
begin
  c := pl_private.owner_ok(p_key);
  if c <> 0 then return pl_private.owner_denied(c); end if;
  if p_id is null or p_id !~ '^[a-f0-9]{64}$' then return jsonb_build_object('error', 'Bad backup id.', 'status', 400); end if;
  if coalesce(p_permanent, false) then
    delete from pl_private.history_backups where bid_hash = p_id; get diagnostics n = row_count;
    delete from pl_private.deleted_history_backups where bid_hash = p_id; get diagnostics m = row_count;
    if n + m = 0 then return jsonb_build_object('error', 'Backup not found', 'status', 404); end if;
    return jsonb_build_object('ok', true, 'deleted', true, 'permanent', true);
  end if;
  delete from pl_private.history_backups where bid_hash = p_id returning * into b;
  if not found then return jsonb_build_object('error', 'Backup not found', 'status', 404); end if;
  insert into pl_private.deleted_history_backups (bid_hash, version, blob, created_at, updated_at, last_used_at)
    values (b.bid_hash, b.version, b.blob, b.created_at, b.updated_at, b.last_used_at)
    on conflict (bid_hash) do update set version = excluded.version, blob = excluded.blob, updated_at = excluded.updated_at,
      last_used_at = excluded.last_used_at, deleted_at = now();
  return jsonb_build_object('ok', true, 'deleted', true, 'permanent', false,
    'restorableUntil', (extract(epoch from now() + interval '48 hours') * 1000)::bigint);
end $$;

create or replace function public.pl_owner_restore_history_backup(p_key text, p_id text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c integer; b pl_private.deleted_history_backups;
begin
  c := pl_private.owner_ok(p_key);
  if c <> 0 then return pl_private.owner_denied(c); end if;
  if p_id is null or p_id !~ '^[a-f0-9]{64}$' then return jsonb_build_object('error', 'Bad backup id.', 'status', 400); end if;
  select * into b from pl_private.deleted_history_backups where bid_hash = p_id for update;
  if not found or b.deleted_at < now() - interval '48 hours' then
    return jsonb_build_object('error', 'No backup to restore. Backups are kept for 48 hours.', 'status', 404);
  end if;
  if exists (select 1 from pl_private.history_backups where bid_hash = p_id) then
    return jsonb_build_object('error', 'That online copy already exists.', 'status', 409);
  end if;
  insert into pl_private.history_backups (bid_hash, version, blob, created_at, updated_at, last_used_at)
    values (b.bid_hash, b.version + 1, b.blob, b.created_at, now(), now());
  delete from pl_private.deleted_history_backups where bid_hash = p_id;
  return jsonb_build_object('ok', true, 'restored', true);
end $$;

create or replace function public.pl_owner_list_deleted_history_backups(p_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c integer; v_rows jsonb;
begin
  c := pl_private.owner_ok(p_key);
  if c <> 0 then return pl_private.owner_denied(c); end if;
  perform pl_private.housekeeping();
  select coalesce(jsonb_agg(jsonb_build_object('id', d.bid_hash, 'bytes', char_length(d.blob),
      'lastUsed', (extract(epoch from d.last_used_at) * 1000)::bigint,
      'deleted', (extract(epoch from d.deleted_at) * 1000)::bigint,
      'msLeft', greatest(0, (extract(epoch from (d.deleted_at + interval '48 hours' - now())) * 1000)::bigint))
      order by d.deleted_at desc), '[]'::jsonb) into v_rows
    from pl_private.deleted_history_backups d;
  return jsonb_build_object('rows', v_rows);
end $$;

revoke all on function public.pl_owner_list_history_backups(text, integer, integer), public.pl_owner_delete_history_backup(text, text, boolean),
  public.pl_owner_restore_history_backup(text, text), public.pl_owner_list_deleted_history_backups(text) from public;
grant execute on function public.pl_owner_list_history_backups(text, integer, integer), public.pl_owner_delete_history_backup(text, text, boolean),
  public.pl_owner_restore_history_backup(text, text), public.pl_owner_list_deleted_history_backups(text) to anon, authenticated;

-- ---------- housekeeping: previous body (018) + history backups unused for 1 year, owner-deleted copies after 48 hours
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
  delete from pl_private.deleted_sync_groups where deleted_at < now() - interval '48 hours';
  delete from pl_private.history_backups where last_used_at < now() - interval '1 year';
  delete from pl_private.deleted_history_backups where deleted_at < now() - interval '48 hours';
  delete from pl_private.rate_limits where window_start < now() - interval '1 day';
end $$;
revoke all on function pl_private.housekeeping() from public, anon, authenticated;
