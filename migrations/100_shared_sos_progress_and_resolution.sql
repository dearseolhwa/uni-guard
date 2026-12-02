begin;

-- Keep the existing responder checks and transitions. Serialize an SOS finish
-- on its incident row before the original function locks the assignment.
do $$
begin
  if to_regprocedure('uniguard_internal.respond_to_dispatch(uuid,text,text)') is null then
    alter function public.dispatch_respond(uuid,text,text) rename to respond_to_dispatch;
    alter function public.respond_to_dispatch(uuid,text,text) set schema uniguard_internal;
  end if;
end $$;
revoke all on function uniguard_internal.respond_to_dispatch(uuid,text,text) from public, anon, authenticated;

create or replace function public.dispatch_respond(p_dispatch_id uuid, p_action text, p_note text default '')
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  sos_assignment boolean := false;
  result jsonb;
begin
  if p_action = 'done' then
    perform 1
    from public.report_dispatches d
    join public.reports r on r.id = d.report_id
    join public.profiles p on p.id = auth.uid()
    where d.id = p_dispatch_id and not p.disabled and p.removed_at is null and not p.is_super_admin
      and not public.account_session_blocked()
      and (p.role = 'lgu_ldrrmc'
        or (p.role = 'dispatch_team' and p.dispatch_unit_id = d.unit_id)
        or (p.role = 'barangay_official' and d.unit_id is null and p.barangay_id = r.barangay_id))
      and exists (select 1 from public.sos_log s where s.report_id = r.id and s.expired_at is null)
    for update of r;
    sos_assignment := found;
    if sos_assignment and exists (
      select 1 from public.report_dispatches d join public.reports r on r.id = d.report_id
      where d.id = p_dispatch_id and d.dispatch_status = 'done' and r.status = 'resolved'
    ) then
      return jsonb_build_object('dispatch_id', p_dispatch_id, 'status', 'done', 'already', true, 'sos_resolved', true);
    end if;
  end if;
  result := uniguard_internal.respond_to_dispatch(p_dispatch_id, p_action, p_note);
  if sos_assignment and exists (
    select 1 from public.report_dispatches d join public.reports r on r.id = d.report_id
    where d.id = p_dispatch_id and r.status = 'resolved'
  ) then
    result := result || jsonb_build_object('sos_resolved', true);
  end if;
  return result;
end;
$$;
revoke all on function public.dispatch_respond(uuid,text,text) from public, anon;
grant execute on function public.dispatch_respond(uuid,text,text) to authenticated;

-- A location update or reroute can already be holding a child row. Abort a
-- contested close before taking locks in the opposite order. All three status
-- changes are in one transaction, so the caller can safely retry.
create or replace function uniguard_internal.prepare_sos_close()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if tg_table_name = 'sos_log' then
    perform 1 from public.reports r where r.id = new.report_id for update nowait;
    new.requires_staff_receipt := false;
    new.resolved_at := coalesce(new.resolved_at, now());
    new.resolved_by := coalesce(new.resolved_by, auth.uid());
    if coalesce(new.resolved_by_name, '') = '' then
      new.resolved_by_name := coalesce(
        (select nullif(p.full_name, '') from public.profiles p where p.id = new.resolved_by),
        'Response team');
    end if;
  elsif exists (select 1 from public.sos_log s where s.report_id = new.id and s.expired_at is null) then
    perform 1 from public.report_dispatches d
      where d.report_id = new.id and d.dispatch_status not in ('done','declined') for update nowait;
    perform 1 from public.sos_log s
      where s.report_id = new.id and s.status <> 'resolved' and s.expired_at is null for update nowait;
  end if;
  return new;
exception when lock_not_available then
  raise lock_not_available using message = 'Another update is in progress for this SOS. Try finishing it again in a moment.';
end;
$$;
revoke all on function uniguard_internal.prepare_sos_close() from public, anon, authenticated;

drop trigger if exists sos_prepare_shared_close on public.sos_log;
create trigger sos_prepare_shared_close before update of status on public.sos_log
for each row when (old.status is distinct from new.status and new.status = 'resolved' and new.expired_at is null)
execute function uniguard_internal.prepare_sos_close();

drop trigger if exists reports_prepare_sos_close on public.reports;
create trigger reports_prepare_sos_close before update of status on public.reports
for each row when (old.status is distinct from new.status and new.status = 'resolved')
execute function uniguard_internal.prepare_sos_close();

create or replace function uniguard_internal.notify_sos_response(
  sos public.sos_log, title text, message text, is_closed boolean
)
returns void language sql security definer set search_path = ''
as $$
  insert into public.notifications(user_id,title,body,tone,icon,type,sos_id,report_id)
  select p.id, title, message, case when is_closed then 'prepared' else 'advisory' end,
    case when is_closed then 'check' else 'truck' end,
    case when is_closed then 'response_team_sos_resolved' else 'response_team_sos_progress' end,
    sos.id, sos.report_id
  from public.profiles p
  where not p.disabled and p.removed_at is null and (
    p.id = sos.user_id or p.role = 'lgu_ldrrmc'
    or (p.role = 'barangay_official' and (
      p.barangay_id = sos.barangay_id or
      (sos.barangay_id is null and nullif(sos.barangay, '') = p.barangay)
    ))
    or exists (select 1 from public.reports r where r.id = sos.report_id and r.reporter_id = p.id)
    or (p.role = 'dispatch_team' and exists (
      select 1 from public.report_dispatches d
      join public.dispatch_units u on u.id = d.unit_id and u.active
      where d.report_id = sos.report_id and p.dispatch_unit_id = d.unit_id and d.dispatch_status <> 'declined'
    ))
  );
$$;
revoke all on function uniguard_internal.notify_sos_response(public.sos_log,text,text,boolean)
  from public, anon, authenticated;

create or replace function uniguard_internal.sync_sos_close()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
  previous_reason text := coalesce(current_setting('uniguard.reason', true), '');
  previous_note text := coalesce(current_setting('uniguard.note', true), '');
  report_code text;
begin
  if tg_table_name = 'reports' then
    update public.sos_log set status = 'resolved'
    where report_id = new.id and status <> 'resolved' and expired_at is null;
    return new;
  end if;

  -- Closing the incident runs the existing assignment and equipment cleanup.
  perform set_config('uniguard.reason', 'sos_closed', true);
  perform set_config('uniguard.note', 'SOS resolved by ' || new.resolved_by_name, true);
  update public.reports set status = 'resolved'
  where id = new.report_id and status in ('reported','verified','dispatched');
  perform set_config('uniguard.reason', previous_reason, true);
  perform set_config('uniguard.note', previous_note, true);

  update public.emergency_delivery j
  set status = 'cancelled', lease_id = null, reason = 'SOS resolved'
  where j.status in ('pending','processing') and (
    (j.kind = 'sos' and j.event_id = new.id)
    or (j.kind in ('report_review','dispatch_gap','hazard_confirmed') and j.event_id = new.report_id)
    or (j.kind = 'dispatch' and exists (
      select 1 from public.report_dispatches d where d.id = j.event_id and d.report_id = new.report_id
    ))
  );

  update public.notifications n set read_at = now()
  where n.read_at is null and ((n.type = 'sos' and n.tone = 'emergency' and n.sos_id = new.id)
    or (n.type = 'unit_dispatch' and n.report_id = new.report_id));

  select r.code into report_code from public.reports r where r.id = new.report_id;
  perform uniguard_internal.notify_sos_response(new, 'SOS resolved',
    concat_ws(' · ', nullif(report_code, ''),
      'Closed by ' || new.resolved_by_name || '. Open the record to review what happened.'), true);
  return new;
end;
$$;
revoke all on function uniguard_internal.sync_sos_close() from public, anon, authenticated;

drop trigger if exists reports_sync_sos_close on public.reports;
create trigger reports_sync_sos_close after update of status on public.reports
for each row when (old.status is distinct from new.status and new.status = 'resolved')
execute function uniguard_internal.sync_sos_close();

drop trigger if exists sos_sync_shared_close on public.sos_log;
create trigger sos_sync_shared_close after update of status on public.sos_log
for each row when (old.status is distinct from new.status and new.status = 'resolved' and new.expired_at is null)
execute function uniguard_internal.sync_sos_close();

create or replace function uniguard_internal.follow_sos_dispatch()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
  incident public.reports;
  sos public.sos_log;
  unit_name text;
  status_text text;
begin
  select * into incident from public.reports where id = new.report_id;
  if incident.status in ('resolved','rejected') then return new; end if;

  if new.dispatch_status = 'done' then
    -- Resolve one SOS. The incident closure then resolves any other SOS records
    -- linked to the same incident, without updating a row twice in one command.
    update public.sos_log set status = 'resolved'
    where id = (select s.id from public.sos_log s where s.report_id = new.report_id
      and s.status <> 'resolved' and s.expired_at is null order by s.created_at, s.id limit 1);
    return new;
  end if;

  if not exists (select 1 from public.sos_log s where s.report_id = new.report_id
    and s.status <> 'resolved' and s.expired_at is null) then return new; end if;

  unit_name := coalesce((select u.name from public.dispatch_units u where u.id = new.unit_id), new.team);
  status_text := case new.dispatch_status
    when 'acknowledged' then 'acknowledged the SOS'
    when 'en_route' then 'is en route'
    when 'on_scene' then 'is on scene'
    when 'under_control' then 'reported the fire under control'
    when 'fire_out' then 'reported the fire out'
    when 'on_hold' then 'put its response on hold'
    when 'transporting' then 'is transporting'
    when 'arrived_hospital' then 'arrived at the hospital'
  end;

  if new.dispatch_status = 'acknowledged' then
    update public.sos_log set status = 'acknowledged', acknowledged_at = now(),
      acknowledged_by = auth.uid(), acknowledged_by_office = unit_name,
      acknowledged_by_name = coalesce((select nullif(p.full_name,'') from public.profiles p where p.id = auth.uid()), unit_name)
    where report_id = new.report_id and status = 'sent' and expired_at is null;
  end if;
  for sos in select s.* from public.sos_log s
    where s.report_id = new.report_id and s.status <> 'resolved' and s.expired_at is null
  loop
    perform uniguard_internal.notify_sos_response(sos, unit_name || ' ' || status_text,
      concat_ws(' · ', nullif(incident.code,''), 'The SOS remains open.'), false);
  end loop;
  return new;
end;
$$;
revoke all on function uniguard_internal.follow_sos_dispatch() from public, anon, authenticated;

drop trigger if exists report_dispatch_advance_sos on public.report_dispatches;
create trigger report_dispatch_advance_sos after update of dispatch_status on public.report_dispatches
for each row when (old.dispatch_status is distinct from new.dispatch_status and
  new.dispatch_status in ('acknowledged','en_route','on_scene','under_control','fire_out','on_hold','transporting','arrived_hospital','done'))
execute function uniguard_internal.follow_sos_dispatch();

-- These older notifications lack the team or the shared closure link. Keep
-- the original producers for the ordinary report workflow and SOS duty receipt.
create or replace function uniguard_internal.skip_legacy_sos_response_notice()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if new.type = 'sos' and new.title = 'Your SOS is resolved' and new.sos_id is not null then
    return null;
  end if;
  if new.type = 'dispatch_status' and exists (
    select 1 from public.sos_log s where s.report_id = new.report_id and s.expired_at is null
  ) then return null; end if;
  return new;
end;
$$;
revoke all on function uniguard_internal.skip_legacy_sos_response_notice() from public, anon, authenticated;
drop trigger if exists notifications_skip_legacy_sos_response on public.notifications;
create trigger notifications_skip_legacy_sos_response before insert on public.notifications
for each row when (new.type = 'dispatch_status' or (new.type = 'sos' and new.title = 'Your SOS is resolved'))
execute function uniguard_internal.skip_legacy_sos_response_notice();

-- A duty officer can close an SOS even when no assignment was available.
create or replace function public.guard_report_status()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_ok boolean;
begin
  if new.status is distinct from old.status then
    v_ok := case
      when old.status = 'reported'   and new.status = 'verified'   then true
      when old.status = 'verified'   and new.status = 'dispatched' then true
      when old.status = 'dispatched' and new.status = 'resolved'   then true
      when old.status in ('reported','verified') and new.status = 'resolved'
           and current_setting('uniguard.reason', true) = 'sos_closed'
           and exists (select 1 from public.sos_log s where s.report_id = old.id
                       and s.status = 'resolved' and s.expired_at is null) then true
      when old.status in ('reported','verified','dispatched') and new.status = 'rejected' then true
      -- every dispatch on the report was declined (decline_dispatch only)
      when old.status = 'dispatched' and new.status = 'verified'
           and coalesce(current_setting('uniguard.reason', true), '') = 'all_declined' then true
      else false
    end;

    if not v_ok then
      raise exception 'Illegal status change from % to %. The flow is reported -> verified -> dispatched -> resolved, one step at a time; rejected is allowed from any open state; resolved and rejected are final.',
        old.status, new.status;
    end if;
  end if;

  if new.status = 'resolved' and new.resolved_at is null then
    new.resolved_at := now();
  end if;
  -- reopening guard: resolved/rejected rows must keep their resolved_at
  if new.resolved_at is distinct from old.resolved_at and new.status <> 'resolved' then
    raise exception 'resolved_at can only be set when the status becomes resolved';
  end if;
  return new;
end;
$$;

create or replace function public.guard_report_edit()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_role   text;
  v_reason text := coalesce(current_setting('uniguard.reason', true), '');
  v_free   text[] := array['status','verified_at','verified_by','verified_by_name','verified_by_role',
                           'updated_at','escalation_status'];
  v_place  text[] := array['lat','lng','location_note','barangay','barangay_id','updated_at'];
begin
  if auth.uid() is null then
    return new;
  end if;

  if v_reason in ('auto_corroboration', 'all_declined', 'sos', 'auto_dispatch')
     and (to_jsonb(new) - v_free) = (to_jsonb(old) - v_free) then
    return new;
  end if;

  if v_reason = 'sos_closed' and new.status = 'resolved'
     and (to_jsonb(new) - array['status','updated_at','resolved_at']) =
         (to_jsonb(old) - array['status','updated_at','resolved_at'])
     and exists (select 1 from public.sos_log s where s.report_id = old.id
                 and s.status = 'resolved' and s.expired_at is null) then
    return new;
  end if;

  if v_reason = 'sos_location' and (to_jsonb(new) - v_place) = (to_jsonb(old) - v_place) then
    return new;
  end if;

  select coalesce(role, 'citizen') into v_role from public.profiles where id = auth.uid();

  if v_role in ('barangay_official', 'lgu_ldrrmc') then
    if new.reporter_id is distinct from old.reporter_id then
      raise exception 'reporter_id cannot be reassigned';
    end if;
    if new.code is distinct from old.code then
      raise exception 'The report code cannot be changed';
    end if;
    return new;
  end if;

  if new.reporter_id is distinct from auth.uid() or old.reporter_id is distinct from auth.uid() then
    raise exception 'You can only edit your own report';
  end if;
  if old.created_at <= now() - interval '15 minutes' then
    raise exception 'The 15-minute edit window for this report has closed';
  end if;

  if new.status is distinct from old.status then
    raise exception 'Status changes go through the official workflow, not the edit form';
  end if;
  if new.barangay_id is distinct from old.barangay_id
     or new.barangay is distinct from old.barangay then
    raise exception 'The barangay is assigned from the report coordinates and cannot be edited';
  end if;
  if new.reporter_id is distinct from old.reporter_id then
    raise exception 'reporter_id cannot be reassigned';
  end if;
  if new.code is distinct from old.code then
    raise exception 'The report code cannot be changed';
  end if;
  if new.resolved_at is distinct from old.resolved_at then
    raise exception 'resolved_at is managed by the workflow';
  end if;
  if new.created_at is distinct from old.created_at then
    raise exception 'created_at cannot be edited';
  end if;

  return new;
end;
$$;

-- Only expose the SOS flag on assignments the caller can already see.
create or replace function public.dispatch_coordination_details(p_report_id uuid)
returns table (team text, unit_name text, status text, completed_at timestamptz, is_sos boolean)
language sql stable security definer set search_path = ''
as $$
  select d.team, d.unit_name, d.status, d.completed_at,
    exists (select 1 from public.sos_log s where s.report_id = p_report_id and s.expired_at is null)
  from public.dispatch_coordination(p_report_id) d;
$$;
revoke all on function public.dispatch_coordination_details(uuid) from public, anon;
grant execute on function public.dispatch_coordination_details(uuid) to authenticated;

create or replace function uniguard_internal.reject_closed_sos_location()
returns trigger language plpgsql set search_path = ''
as $$
begin
  raise check_violation using message = 'This SOS is resolved. Its last saved location is available in the record.';
end;
$$;
revoke all on function uniguard_internal.reject_closed_sos_location() from public, anon, authenticated;

drop trigger if exists sos_no_location_updates_after_close on public.sos_log;
create trigger sos_no_location_updates_after_close before update of location_updated_at on public.sos_log
for each row when (old.status = 'resolved' and new.location_updated_at is distinct from old.location_updated_at)
execute function uniguard_internal.reject_closed_sos_location();

create or replace function uniguard_internal.skip_closed_sos_receipt()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if exists (select 1 from public.sos_log s where s.id = new.sos_id and (s.status = 'resolved' or s.expired_at is not null))
    then return null; end if;
  return new;
end;
$$;
revoke all on function uniguard_internal.skip_closed_sos_receipt() from public, anon, authenticated;

drop trigger if exists sos_receipts_ignore_closed on public.sos_staff_receipts;
create trigger sos_receipts_ignore_closed before insert on public.sos_staff_receipts
for each row execute function uniguard_internal.skip_closed_sos_receipt();

-- Hold the report while linking an SOS so an incident that just closed
-- cannot acquire a new open SOS link.
create or replace function public.link_sos_response_report(p_sos_id uuid, p_report_id uuid)
returns void language plpgsql security definer set search_path = ''
as $$
begin
  if not public.is_mdrrmo_duty_staff() then
    raise exception 'Only active LDRRMO staff may link an SOS response';
  end if;
  perform 1 from public.reports where id = p_report_id
    and status in ('reported','verified','dispatched') for update;
  if not found then raise exception 'Choose an open incident report'; end if;
  update public.sos_log set report_id = p_report_id
  where id = p_sos_id and report_id is null and status <> 'resolved';
  if not found then raise exception 'This SOS no longer needs a report link'; end if;
  perform public.write_audit('sos.report_linked', 'sos_log', p_sos_id, jsonb_build_object('report_id', p_report_id));
end;
$$;
revoke all on function public.link_sos_response_report(uuid,uuid) from public, anon;
grant execute on function public.link_sos_response_report(uuid,uuid) to authenticated;

commit;
