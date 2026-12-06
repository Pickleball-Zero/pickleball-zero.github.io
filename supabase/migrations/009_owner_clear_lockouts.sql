-- Owner-only: clear bad-link lockouts and miss counters (for example if a venue's shared Wi-Fi tripped the lockout).
-- p_all also clears the other per-IP request counters (create, score, delete, wrong organizer key), but never the owner-key counters.
drop function if exists public.pl_owner_clear_lockouts(text);
create or replace function public.pl_owner_clear_lockouts(p_key text, p_all boolean default false) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c integer; n integer;
begin
  c := pl_private.owner_ok(p_key);
  if c <> 0 then return pl_private.owner_denied(c); end if;
  if coalesce(p_all, false) then
    delete from pl_private.rate_limits where bucket not like 'owner:%';
  else
    delete from pl_private.rate_limits where bucket like 'miss:%' or bucket like 'misslock:%';
  end if;
  get diagnostics n = row_count;
  return jsonb_build_object('ok', true, 'cleared', n);
end $$;
revoke all on function public.pl_owner_clear_lockouts(text, boolean) from public;
grant execute on function public.pl_owner_clear_lockouts(text, boolean) to anon, authenticated;
