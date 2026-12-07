-- 018: owner admin for sync groups, plus a device count the owner can see.
-- The blob stays encrypted; the owner only sees a short hash id, a client-reported device count, size and dates.
-- Owner delete keeps a 48-hour backup (restorable) or deletes permanently. While a group is deleted, its devices
-- keep their sync secret and just report "sync is off"; a restore brings syncing back.
-- Additive: one column, one table (RLS deny-all), owner functions; the public sync calls gain an optional p_devices.

alter table pl_private.sync_groups add column if not exists devices smallint check (devices is null or devices between 0 and 50);

create table if not exists pl_private.deleted_sync_groups (
  gid_hash text primary key check (gid_hash ~ '^[a-f0-9]{64}$'),
  version integer not null,
  blob text,
  moved boolean not null default false,
  rekey jsonb,
  devices smallint,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  last_used_at timestamptz not null,
  moved_at timestamptz,
  deleted_at timestamptz not null default now()
);
alter table pl_private.deleted_sync_groups enable row level security;
revoke all on table pl_private.deleted_sync_groups from public, anon, authenticated;
drop policy if exists deny_api_roles on pl_private.deleted_sync_groups;
create policy deny_api_roles on pl_private.deleted_sync_groups as restrictive for all to anon, authenticated using (false) with check (false);

-- ---------- public sync calls: same as 017, plus an optional device count (0..50) stored next to the blob
create or replace function pl_private.sync_set_devices(p_gid text, p_devices integer) returns void
language sql security definer set search_path = '' as $$
  update pl_private.sync_groups set devices = p_devices
   where p_devices is not null and p_devices between 0 and 50 and gid_hash = pl_private.key_hash(p_gid);
$$;
revoke all on function pl_private.sync_set_devices(text, integer) from public, anon, authenticated;

drop function if exists public.pl_sync_create(text, text);
drop function if exists public.pl_sync_put(text, integer, text);
drop function if exists public.pl_sync_rotate(text, integer, text, text, jsonb);
create or replace function public.pl_sync_create(p_gid text, p_blob text, p_devices integer default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r jsonb;
begin r := pl_private.sync_create(p_gid, p_blob);
  if (r ->> 'ok')::boolean then perform pl_private.sync_set_devices(p_gid, p_devices); end if;
  return r;
exception when sqlstate 'P0400' or sqlstate 'P0409' or sqlstate 'P0429' then return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
create or replace function public.pl_sync_put(p_gid text, p_version integer, p_blob text, p_devices integer default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r jsonb;
begin r := pl_private.sync_put(p_gid, p_version, p_blob);
  if (r ->> 'ok')::boolean then perform pl_private.sync_set_devices(p_gid, p_devices); end if;
  return r;
exception when sqlstate 'P0400' or sqlstate 'P0429' then return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
create or replace function public.pl_sync_rotate(p_gid text, p_version integer, p_new_gid text, p_new_blob text, p_rekey jsonb, p_devices integer default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r jsonb;
begin r := pl_private.sync_rotate(p_gid, p_version, p_new_gid, p_new_blob, p_rekey);
  if (r ->> 'ok')::boolean then perform pl_private.sync_set_devices(p_new_gid, p_devices); end if;
  return r;
exception when sqlstate 'P0400' or sqlstate 'P0409' or sqlstate 'P0429' then return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
revoke all on function public.pl_sync_create(text, text, integer), public.pl_sync_put(text, integer, text, integer),
  public.pl_sync_rotate(text, integer, text, text, jsonb, integer) from public;
grant execute on function public.pl_sync_create(text, text, integer), public.pl_sync_put(text, integer, text, integer),
  public.pl_sync_rotate(text, integer, text, text, jsonb, integer) to anon, authenticated;

-- ---------- owner admin
create or replace function public.pl_owner_list_sync_groups(p_key text, p_limit integer default 50, p_offset integer default 0) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c integer; v_limit integer; v_off integer; v_total integer; v_rows jsonb;
begin
  c := pl_private.owner_ok(p_key);
  if c <> 0 then return pl_private.owner_denied(c); end if;
  v_limit := least(greatest(coalesce(p_limit, 50), 1), 100);
  v_off := greatest(coalesce(p_offset, 0), 0);
  select count(*) into v_total from pl_private.sync_groups;
  select coalesce(jsonb_agg(r order by (r ->> 'lastUsed')::bigint desc), '[]'::jsonb) into v_rows from (
    select jsonb_build_object('id', g.gid_hash, 'devices', g.devices, 'version', g.version, 'bytes', coalesce(char_length(g.blob), 0),
             'moved', g.moved, 'links', (select count(*) from pl_private.sync_links l where l.gid_hash = g.gid_hash and l.used_at is null and l.expires_at > now()),
             'created', (extract(epoch from g.created_at) * 1000)::bigint,
             'updated', (extract(epoch from g.updated_at) * 1000)::bigint,
             'lastUsed', (extract(epoch from g.last_used_at) * 1000)::bigint) r
      from pl_private.sync_groups g order by g.last_used_at desc limit v_limit offset v_off) q;
  return jsonb_build_object('rows', v_rows, 'total', v_total);
end $$;

create or replace function public.pl_owner_delete_sync_group(p_key text, p_id text, p_permanent boolean default false) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c integer; g pl_private.sync_groups; n integer; m integer;
begin
  c := pl_private.owner_ok(p_key);
  if c <> 0 then return pl_private.owner_denied(c); end if;
  if p_id is null or p_id !~ '^[a-f0-9]{64}$' then return jsonb_build_object('error', 'Bad sync group id.', 'status', 400); end if;
  delete from pl_private.sync_links where gid_hash = p_id;
  if coalesce(p_permanent, false) then
    delete from pl_private.sync_groups where gid_hash = p_id; get diagnostics n = row_count;
    delete from pl_private.deleted_sync_groups where gid_hash = p_id; get diagnostics m = row_count;
    if n + m = 0 then return jsonb_build_object('error', 'Sync group not found', 'status', 404); end if;
    return jsonb_build_object('ok', true, 'deleted', true, 'permanent', true);
  end if;
  delete from pl_private.sync_groups where gid_hash = p_id returning * into g;
  if not found then return jsonb_build_object('error', 'Sync group not found', 'status', 404); end if;
  insert into pl_private.deleted_sync_groups (gid_hash, version, blob, moved, rekey, devices, created_at, updated_at, last_used_at, moved_at)
    values (g.gid_hash, g.version, g.blob, g.moved, g.rekey, g.devices, g.created_at, g.updated_at, g.last_used_at, g.moved_at)
    on conflict (gid_hash) do update set version = excluded.version, blob = excluded.blob, moved = excluded.moved, rekey = excluded.rekey,
      devices = excluded.devices, updated_at = excluded.updated_at, last_used_at = excluded.last_used_at, moved_at = excluded.moved_at, deleted_at = now();
  return jsonb_build_object('ok', true, 'deleted', true, 'permanent', false,
    'restorableUntil', (extract(epoch from now() + interval '48 hours') * 1000)::bigint);
end $$;

create or replace function public.pl_owner_restore_sync_group(p_key text, p_id text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c integer; b pl_private.deleted_sync_groups;
begin
  c := pl_private.owner_ok(p_key);
  if c <> 0 then return pl_private.owner_denied(c); end if;
  if p_id is null or p_id !~ '^[a-f0-9]{64}$' then return jsonb_build_object('error', 'Bad sync group id.', 'status', 400); end if;
  select * into b from pl_private.deleted_sync_groups where gid_hash = p_id for update;
  if not found or b.deleted_at < now() - interval '48 hours' then
    return jsonb_build_object('error', 'No backup to restore. Backups are kept for 48 hours.', 'status', 404);
  end if;
  if exists (select 1 from pl_private.sync_groups where gid_hash = p_id) then
    return jsonb_build_object('error', 'That sync group already exists.', 'status', 409);
  end if;
  insert into pl_private.sync_groups (gid_hash, version, blob, moved, rekey, devices, created_at, updated_at, last_used_at, moved_at)
    values (b.gid_hash, b.version + 1, b.blob, b.moved, b.rekey, b.devices, b.created_at, now(), now(), b.moved_at);
  delete from pl_private.deleted_sync_groups where gid_hash = p_id;
  return jsonb_build_object('ok', true, 'restored', true);
end $$;

create or replace function public.pl_owner_list_deleted_sync_groups(p_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c integer; v_rows jsonb;
begin
  c := pl_private.owner_ok(p_key);
  if c <> 0 then return pl_private.owner_denied(c); end if;
  perform pl_private.housekeeping();
  select coalesce(jsonb_agg(jsonb_build_object('id', d.gid_hash, 'devices', d.devices, 'moved', d.moved,
      'bytes', coalesce(char_length(d.blob), 0),
      'lastUsed', (extract(epoch from d.last_used_at) * 1000)::bigint,
      'deleted', (extract(epoch from d.deleted_at) * 1000)::bigint,
      'msLeft', greatest(0, (extract(epoch from (d.deleted_at + interval '48 hours' - now())) * 1000)::bigint))
      order by d.deleted_at desc), '[]'::jsonb) into v_rows
    from pl_private.deleted_sync_groups d;
  return jsonb_build_object('rows', v_rows);
end $$;

revoke all on function public.pl_owner_list_sync_groups(text, integer, integer), public.pl_owner_delete_sync_group(text, text, boolean),
  public.pl_owner_restore_sync_group(text, text), public.pl_owner_list_deleted_sync_groups(text) from public;
grant execute on function public.pl_owner_list_sync_groups(text, integer, integer), public.pl_owner_delete_sync_group(text, text, boolean),
  public.pl_owner_restore_sync_group(text, text), public.pl_owner_list_deleted_sync_groups(text) to anon, authenticated;

-- ---------- housekeeping: previous body (017) + deleted sync group backups after 48 hours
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
  delete from pl_private.rate_limits where window_start < now() - interval '1 day';
end $$;
revoke all on function pl_private.housekeeping() from public, anon, authenticated;
