-- 022: response counts for the home list's Find a time cards.
-- The poll page already shows anyone with the link how many people answered; this returns just that number for the
-- polls saved on a device, so the home card can say "5 responses". Never names or hours.
-- Same gate as pl_poll_status (unknown ids count toward the existing miss lockout), at most 30 polls per call.
-- Additive: one private function and one public wrapper; no table or policy changes.

create or replace function pl_private.poll_counts(p_ids jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare e jsonb; x text; v_out jsonb := '[]'::jsonb;
begin
  if p_ids is null or jsonb_typeof(p_ids) <> 'array' or jsonb_array_length(p_ids) > 30 then
    return jsonb_build_object('error', 'Too many polls to check at once.', 'status', 400);
  end if;
  perform pl_private.rate('pcount:' || pl_private.client_ip(), 60, 600);
  for e in select v from jsonb_array_elements(p_ids) v loop
    if jsonb_typeof(e) <> 'string' then continue; end if;
    x := left(e #>> '{}', 64);
    if pl_private.poll_gate(x) = 'ok' then
      v_out := v_out || jsonb_build_array(jsonb_build_object('id', x,
        'responses', (select count(*) from pl_private.poll_responses r where r.poll_id = x)));
    end if;
  end loop;
  return jsonb_build_object('rows', v_out);
end $$;
revoke all on function pl_private.poll_counts(jsonb) from public, anon, authenticated;

create or replace function public.pl_poll_counts(p_ids jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin return pl_private.poll_counts(p_ids);
exception when sqlstate 'P0400' or sqlstate 'P0429' then return jsonb_build_object('error', sqlerrm, 'status', substr(sqlstate, 3)::int);
end $$;
revoke all on function public.pl_poll_counts(jsonb) from public;
grant execute on function public.pl_poll_counts(jsonb) to anon, authenticated;
