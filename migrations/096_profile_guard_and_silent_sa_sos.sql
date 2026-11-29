-- ============================================================================
--  096 · Restore profile field guard trigger & silence SOS alerts for Super Admin
-- ============================================================================
--  1. Re-installs and explicitly enables the BEFORE UPDATE trigger
--     `profiles_guard_fields` on `public.profiles` (protecting role,
--     is_super_admin, barangay_id, disabled, dispatch_unit_id, unit_role,
--     removed_at, and sessions_revoked_at) so no non-Super-Admin account can
--     ever self-escalate via REST.
--  2. Excludes Super Admin (`not coalesce(p.is_super_admin, false)`) from:
--       · in-app SOS notification fan-out in `submit_sos(...)`
--       · urgent SOS push/SMS queueing in `queue_emergency_delivery()`
--     Super Admin continues to view every SOS quietly in the SOS Log,
--     Overview counters, and Activity Log (migration 092).
--  Additive and idempotent.
-- ============================================================================

begin;

-- 1. Profile privilege-escalation guard (re-assert function + enabled trigger)
create or replace function public.guard_profile_fields()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  -- the flag can only ride on an LGU account
  if new.role is distinct from 'lgu_ldrrmc' then
    new.is_super_admin := false;
  end if;

  -- never leave the system without an active Super Admin. This applies to
  -- every caller, including the service role and the SQL editor.
  if old.is_super_admin and old.role = 'lgu_ldrrmc' and not old.disabled and old.removed_at is null
     and not (new.is_super_admin and new.role = 'lgu_ldrrmc' and not new.disabled and new.removed_at is null) then
    if not exists (
      select 1 from public.profiles p
       where p.id <> old.id and p.role = 'lgu_ldrrmc' and p.is_super_admin
         and not p.disabled and p.removed_at is null
    ) then
      raise exception 'This is the last active Super Admin. Grant Super Admin to another account first.';
    end if;
  end if;

  -- no signed-in user means a trusted backend call (service role / Edge
  -- Function / SQL editor). Normal clients always carry a uid.
  if auth.uid() is null then
    return new;
  end if;

  if not public.is_super_admin() then
    if new.role is distinct from old.role then
      raise exception 'Roles are managed by the Super Admin';
    end if;
    if new.is_super_admin is distinct from old.is_super_admin then
      raise exception 'Super Admin access is managed by the Super Admin';
    end if;
    if new.barangay_id is distinct from old.barangay_id then
      raise exception 'Barangay assignment is managed by the Super Admin';
    end if;
    if new.disabled is distinct from old.disabled then
      raise exception 'Account status is managed by the Super Admin';
    end if;
    if new.dispatch_unit_id is distinct from old.dispatch_unit_id then
      raise exception 'Unit assignment is managed by the Super Admin';
    end if;
    if new.unit_role is distinct from old.unit_role then
      raise exception 'Unit role is managed by the Super Admin';
    end if;
    if new.removed_at is distinct from old.removed_at then
      raise exception 'Account removal is managed by the Super Admin';
    end if;
    if new.sessions_revoked_at is distinct from old.sessions_revoked_at then
      raise exception 'Session revocation is managed by the Super Admin';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists profiles_guard_fields on public.profiles;
create trigger profiles_guard_fields
  before update on public.profiles
  for each row execute function public.guard_profile_fields();
alter table public.profiles enable trigger profiles_guard_fields;

-- 2. Exclude Super Admin from urgent SOS push/SMS delivery queue
create or replace function public.queue_emergency_delivery()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_table_name = 'sos_log' then
    if new.status = 'sent' then
      insert into public.emergency_delivery(kind,event_id,user_id)
      select 'sos', new.id, p.id from public.profiles p
       where not p.disabled and p.removed_at is null and p.id is distinct from new.user_id
       and ((p.role = 'lgu_ldrrmc' and not coalesce(p.is_super_admin, false))
         or (p.role = 'barangay_official' and
           (p.barangay_id = new.barangay_id or (new.barangay_id is null and nullif(new.barangay,'') = p.barangay))))
      on conflict do nothing;
    end if;
  elsif new.dispatch_status = 'sent' then
    insert into public.emergency_delivery(kind,event_id,user_id)
    select 'dispatch', new.id, p.id from public.profiles p where not p.disabled and p.removed_at is null and
      ((new.unit_id is not null and p.role = 'dispatch_team' and p.dispatch_unit_id = new.unit_id)
       or (new.unit_id is null and p.role = 'barangay_official' and p.barangay_id = new.target_barangay_id))
    on conflict do nothing;
  end if;
  return new;
end $$;

-- 3. Exclude Super Admin from in-app SOS notification fan-out (duty staff only)
create or replace function public.submit_sos(
  p_lat      double precision,
  p_lng      double precision,
  p_accuracy double precision default null,
  p_note     text default '',
  p_kind     text default 'other'
)
returns jsonb
language plpgsql
security definer set search_path = public
as $$
declare
  v_id      uuid;
  v_row     public.sos_log;
  v_prof    record;
  v_reach   int := 0;
  v_brgy_id uuid;
  v_brgy    text;
  v_kind    text := lower(coalesce(nullif(trim(p_kind), ''), 'other'));
  v_label   text;
  v_teams   text[];
  v_rep     uuid;
  v_sent    int := 0;
  v_err     text := '';
  v_names   text;
  v_lat     double precision := p_lat;
  v_lng     double precision := p_lng;
  v_source  text := 'gps';
  v_home    text;
  v_note    text := '';
begin
  if not public.is_active_user() or public.account_is_removed() or public.account_session_blocked() then
    raise insufficient_privilege using message='Sign in with an active account to send an SOS';
  end if;
  if v_kind not in ('medical', 'fire', 'crime', 'rescue', 'other') then
    raise exception 'Unknown SOS type: %', p_kind;
  end if;

  perform public.check_rate_limit('sos', 5, interval '10 minutes');

  select full_name, phone, barangay, barangay_id, home_address, home_landmark, home_lat, home_lng
    into v_prof from public.profiles where id = auth.uid();
  v_home := public.sos_home_text(v_prof.home_address, v_prof.home_landmark);

  if p_lat is null or p_lng is null then
    v_lat := null; v_lng := null;
    if v_prof.home_lat is not null and v_prof.home_lng is not null then
      v_lat := v_prof.home_lat; v_lng := v_prof.home_lng; v_source := 'home';
    elsif v_home is not null then
      v_source := 'home';
    else
      v_source := 'barangay';
    end if;
  end if;

  if v_lat is not null and v_lng is not null then
    begin
      perform public.validate_report_coords(v_lat, v_lng);
      v_brgy_id := public.resolve_barangay(v_lat, v_lng);
    exception when others then
      v_brgy_id := null;
    end;
  end if;
  if v_brgy_id is null then
    v_brgy_id := v_prof.barangay_id;
    if v_brgy_id is null and coalesce(v_prof.barangay, '') <> '' then
      select id into v_brgy_id from public.barangays where name = v_prof.barangay limit 1;
    end if;
  end if;
  select name into v_brgy from public.barangays where id = v_brgy_id;
  v_brgy := coalesce(v_brgy, v_prof.barangay, '');

  v_label := case v_kind when 'medical' then 'Medical emergency' when 'fire' then 'Fire'
                         when 'crime' then 'Crime / violence' when 'rescue' then 'Rescue needed'
                         else 'Other / not sure' end;
  v_teams := case v_kind when 'medical' then array['Ambulance', 'Barangay Response Team']
                         when 'fire'    then array['BFP', 'Barangay Response Team']
                         when 'crime'   then array['PNP', 'Barangay Response Team']
                         when 'rescue'  then array['Rescue Unit', 'Barangay Response Team']
                         else array['Barangay Response Team'] end;

  v_note := case v_source
    when 'gps' then ''
    when 'home' then 'No live location. Go to the registered home: ' || coalesce(v_home, 'pin on the map') ||
                     '. Confirm the incident address with the sender.'
    else 'Exact location unavailable. Registered barangay is a routing hint. Confirm the incident address with the duty officer.'
  end;

  insert into public.sos_log (user_id, profile_name, profile_phone, barangay, barangay_id, lat, lng, accuracy, note, kind,
                              landmark, location_source, location_updated_at)
  values (auth.uid(),
          coalesce(v_prof.full_name, ''),
          coalesce(v_prof.phone, ''),
          v_brgy,
          v_brgy_id,
          v_lat, v_lng, case when v_source = 'gps' then p_accuracy end, coalesce(p_note, ''), v_kind,
          case when v_source = 'home' then coalesce(v_home, '') else '' end, v_source, now())
  returning * into v_row;
  v_id := v_row.id;

  -- duty officers (non-Super-Admin LGU staff) + officials of the emergency's barangay
  with targets as (
    select p.id from public.profiles p
     where not p.disabled and p.removed_at is null
       and ((p.role = 'lgu_ldrrmc' and not coalesce(p.is_super_admin, false))
            or (v_brgy_id is not null and p.role = 'barangay_official' and p.barangay_id = v_brgy_id))
  ), ins as (
    insert into public.notifications (user_id, title, body, tone, icon, type, sos_id)
    select id,
           'SOS · ' || v_label || ' · ' || coalesce(v_prof.full_name, 'a resident'),
           coalesce(v_prof.phone, '') || ' · ' || v_brgy || ' · ' ||
           case v_source when 'gps' then coalesce(round(p_accuracy::numeric)::text || ' m', 'GPS')
                         when 'home' then 'no GPS · registered home: ' || coalesce(v_home, 'pin')
                         else 'no GPS fix' end,
           'emergency', 'alert', 'sos', v_id
      from targets
    returning 1
  )
  select count(*) into v_reach from ins;

  if v_brgy_id is not null then
    begin
      perform set_config('uniguard.sos_report_id', v_id::text, true);
      insert into public.reports (hazard_type, hazard_other_text, barangay, description, severity, urgency, lat, lng, location_note)
      values (case when v_kind = 'fire' then 'Fire' else 'Others' end,
              case when v_kind = 'fire' then null else 'SOS: ' || v_label end,
              v_brgy,
              'SOS (' || v_label || ')' ||
                case when v_source = 'home' then ' · No live location: go to the registered home, ' || coalesce(v_home, 'pinned on the map') || '.' else '' end,
              'emergency', 'emergency', v_lat, v_lng, v_note)
      returning id into v_rep;
      perform set_config('uniguard.sos_report_id', '', true);

      perform set_config('uniguard.reason', 'sos', true);
      update public.reports
         set status = 'verified', verified_at = now(), verified_by_name = 'SOS', verified_by_role = ''
       where id = v_rep and status = 'reported';

      v_sent := public.ug_auto_dispatch(v_rep, v_teams, 'sos');
      update public.sos_log set report_id = v_rep where id = v_id;
    exception when others then
      v_err := sqlerrm;
      v_rep := null;
      v_sent := 0;
    end;
  end if;

  if v_rep is not null then
    select string_agg(d.team, ', ' order by d.dispatched_at) into v_names
      from public.report_dispatches d
     where d.report_id = v_rep and d.dispatch_status not in ('done', 'declined');
  end if;

  perform public.write_audit('sos.received', 'sos_log', v_id,
    jsonb_build_object('lat', p_lat, 'lng', p_lng, 'accuracy', p_accuracy, 'reach', v_reach,
                       'kind', v_kind, 'barangay_id', v_brgy_id, 'report_id', v_rep,
                       'dispatched', v_sent, 'report_error', nullif(v_err, ''), 'location_source', v_source));

  return jsonb_build_object('id', v_id, 'reach', v_reach, 'kind', v_kind,
                            'report_id', v_rep, 'dispatched', v_sent, 'team', v_names,
                            'location_source', v_source);
end;
$$;
revoke all on function public.submit_sos(double precision, double precision, double precision, text, text) from public, anon;
grant execute on function public.submit_sos(double precision, double precision, double precision, text, text) to authenticated;

commit;
