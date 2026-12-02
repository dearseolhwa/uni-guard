-- UniGuard 102: preserve complete Super Admin oversight and documents while
-- keeping operational responder edits, duty reminders and emergency declarations
-- with the authorized operational roles. Apply after 101.
begin;

-- The Super Admin continues to read ALL responder records through
-- responders_read (is_lgu); only LDRRMO duty staff and scoped barangay
-- officials may change the operational roster.
drop policy if exists responders_write on public.responders;
create policy responders_write on public.responders for all to authenticated
  using (
    public.is_active_user() and not public.account_is_removed()
    and not public.account_session_blocked()
    and (public.is_mdrrmo_duty_staff()
      or (public.is_official() and barangay_id = public.my_barangay_id()))
  )
  with check (
    public.is_active_user() and not public.account_is_removed()
    and not public.account_session_blocked()
    and (public.is_mdrrmo_duty_staff()
      or (public.is_official() and barangay_id = public.my_barangay_id()))
  );

-- Keep the existing full-coverage read policies for SOS, incidents,
-- response histories, damage assessments, situation reports, audit trails,
-- relief records and exported documents. Super Admin is an LGU account for
-- reading, but is not a duty officer for response actions.

-- Preserve 5- and 15-minute SOS reminders for duty staff only. A one-hour
-- overdue incident also appears to Super Admin as INFORMATION for oversight,
-- while the actionable verification request goes to eligible duty staff.
create or replace function public.ug_unanswered_sweep()
returns jsonb
language plpgsql
security definer set search_path = public
as $$
declare
  x        record;
  v_label  text;
  v_who    text;
  v_phone  text;
  n_rem    int := 0;
  n_esc    int := 0;
  n_over   int := 0;
  n_rexp   int := 0;
  v_hot    constant text := '(075) 632-2222';
begin
  -- ------------------------------------------------------------ SOS · 5 min
  for x in
    select * from public.sos_log
     where status = 'sent' and expired_at is null and reminded_at is null
       and created_at <= now() - interval '5 minutes'
     for update skip locked
  loop
    v_label := case x.kind when 'medical' then 'Medical' when 'fire' then 'Fire'
                           when 'crime' then 'Crime / violence' when 'rescue' then 'Rescue' else 'Emergency' end;
    v_who   := coalesce(nullif(x.profile_name, ''), 'a resident');
    v_phone := coalesce(nullif(x.profile_phone, ''), 'the sender');
    insert into public.notifications (user_id, title, body, tone, icon, type, sos_id)
    select p.id,
           left('Still waiting — SOS · ' || v_label || ' · ' || v_who, 120),
           left('No one has acknowledged this SOS for 5 minutes. Open the SOS Log, acknowledge it, then call ' || v_phone || '.', 240),
           'warning', 'alert', 'sos', x.id
      from public.profiles p
     where p.disabled = false and p.removed_at is null
       and ((p.role = 'lgu_ldrrmc' and not coalesce(p.is_super_admin, false))
            or (x.barangay_id is not null and p.role = 'barangay_official' and p.barangay_id = x.barangay_id));
    update public.sos_log set reminded_at = now() where id = x.id;
    n_rem := n_rem + 1;
  end loop;

  -- ----------------------------------------------------------- SOS · 15 min
  for x in
    select * from public.sos_log
     where status = 'sent' and expired_at is null and escalated_at is null
       and created_at <= now() - interval '15 minutes'
     for update skip locked
  loop
    v_label := case x.kind when 'medical' then 'Medical' when 'fire' then 'Fire'
                           when 'crime' then 'Crime / violence' when 'rescue' then 'Rescue' else 'Emergency' end;
    v_who   := coalesce(nullif(x.profile_name, ''), 'a resident');
    v_phone := coalesce(nullif(x.profile_phone, ''), 'the sender');
    insert into public.notifications (user_id, title, body, tone, icon, type, sos_id)
    select p.id,
           left('UNANSWERED 15 MIN — SOS · ' || v_label || ' · ' || v_who, 120),
           left('This SOS' || coalesce(' from Barangay ' || nullif(x.barangay, ''), '') ||
                ' has had no answer for 15 minutes. Acknowledge it now and call ' || v_phone || '.', 240),
           'emergency', 'alert', 'sos', x.id
      from public.profiles p
     where p.disabled = false and p.removed_at is null
       and p.role = 'lgu_ldrrmc' and not coalesce(p.is_super_admin, false);
    update public.sos_log set escalated_at = now() where id = x.id;
    perform public.write_audit('sos.unanswered_escalated', 'sos_log', x.id, jsonb_build_object('minutes', 15));
    n_esc := n_esc + 1;
  end loop;

  -- ------------------------------------------------- reports · overdue (1 h)
  for x in
    select * from public.reports
     where status = 'reported' and expired_at is null and overdue_notified_at is null
       and created_at <= now() - interval '1 hour'
       and created_at >  now() - interval '3 days'
     for update skip locked
  loop
    insert into public.notifications (user_id, title, body, tone, icon, type, report_id)
    select p.id,
           left('Overdue: ' || coalesce(x.code, 'a report') || ' not verified for 1 hour', 120),
           left(coalesce(nullif(x.hazard_type, ''), 'A report') || coalesce(' in Barangay ' || nullif(x.barangay, ''), '') ||
                ' is still waiting for verification. Verify or reject it from the Incident Queue.', 240),
           'warning', 'alert', 'report_status', x.id
      from public.profiles p
     where p.disabled = false and p.removed_at is null
       and ((p.role = 'lgu_ldrrmc' and not coalesce(p.is_super_admin,false))
            or (x.barangay_id is not null and p.role = 'barangay_official' and p.barangay_id = x.barangay_id));
    -- Super Admin receives an oversight copy, not an instruction to verify.
    insert into public.notifications (user_id, title, body, tone, icon, type, report_id)
    select p.id,
           left('Overdue incident for oversight: ' || coalesce(x.code, 'a report'), 120),
           left('Oversight only: ' || coalesce(nullif(x.hazard_type, ''), 'A report') ||
             coalesce(' in Barangay ' || nullif(x.barangay, ''), '') ||
             ' remains unverified. LDRRMO duty staff and local officials are responsible for action.', 240),
           'advisory', 'file', 'report_status', x.id
      from public.profiles p
     where p.role = 'lgu_ldrrmc' and coalesce(p.is_super_admin,false)
       and not p.disabled and p.removed_at is null;
    update public.reports set overdue_notified_at = now() where id = x.id;
    n_over := n_over + 1;
  end loop;

  -- -------------------------------------------------- reports · expire (3 d)
  for x in
    select * from public.reports
     where status = 'reported' and expired_at is null
       and created_at <= now() - interval '3 days'
     for update skip locked
  loop
    perform set_config('uniguard.reason', 'expired', true);
    update public.reports
       set status = 'rejected', expired_at = now(), escalation_status = 'cancelled'
     where id = x.id;
    if x.reporter_id is not null then
      insert into public.notifications (user_id, title, body, tone, icon, type, report_id)
      values (x.reporter_id, 'Your report expired: ' || coalesce(x.code, ''),
              'It was not verified within 3 days, so it was closed. If the hazard is still there, please report it again.',
              'advisory', 'info', 'report_status', x.id);
    end if;
    perform public.write_audit('report.expired_unverified', 'reports', x.id, jsonb_build_object('days', 3));
    n_rexp := n_rexp + 1;
  end loop;

  return jsonb_build_object('sos_reminded', n_rem, 'sos_escalated', n_esc, 'sos_expired', 0,
                            'reports_overdue_notified', n_over, 'reports_expired', n_rexp);
end;
$$;

-- Both existing declaration endpoints must enforce the same duty boundary.
-- Super Admin can still supervise advisories and all delivery/audit records.
create or replace function public.declare_emergency_once(p_request_id uuid, p_title text, p_body text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_devices integer;
  v_audit jsonb;
  v_advisory jsonb;
begin
  if not public.is_mdrrmo_duty_staff() or not public.is_active_user()
     or public.account_is_removed() or public.account_session_blocked() then
    raise insufficient_privilege using message = 'Only LDRRMO duty staff may declare emergencies';
  end if;
  v_devices := public.emergency_push_device_count();
  if p_request_id is null then
    raise invalid_parameter_value using message = 'The emergency declaration is missing its request ID';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('declare-emergency:' || p_request_id::text, 0));
  select meta into v_audit from public.audit_log
   where actor_id = auth.uid() and entity = 'advisories' and entity_id = p_request_id and action = 'emergency.declared'
   limit 1;
  if found then
    return jsonb_build_object('advisory_id', p_request_id, 'devices', v_audit->'subscribed_devices', 'notified', v_audit->'notified');
  end if;
  if exists (select 1 from public.advisories where id = p_request_id) then
    raise unique_violation using message = 'This declaration reference is already in use';
  end if;

  perform public.check_rate_limit('declare', 3, interval '30 minutes');
  v_advisory := public.publish_advisory(p_request_id, jsonb_build_object(
    'title', p_title, 'body', p_body, 'citywide', true, 'severity', 'emergency', 'kind', 'emergency'
  ));
  perform public.write_audit('emergency.declared', 'advisories', p_request_id,
    jsonb_build_object('title', p_title, 'area', 'Municipality-wide', 'subscribed_devices', v_devices, 'notified', v_advisory->'reached'));
  return jsonb_build_object('advisory_id', p_request_id, 'devices', v_devices, 'notified', v_advisory->'reached');
end;
$$;

create or replace function public.declare_emergency(
  p_title text,
  p_body text default '',
  p_area text default 'Municipality-wide'
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_id uuid;
  v_devices integer;
  v_reached integer;
begin
  if not public.is_mdrrmo_duty_staff() or not public.is_active_user()
     or public.account_is_removed() or public.account_session_blocked() then
    raise insufficient_privilege using message = 'Only LDRRMO duty staff may declare emergencies';
  end if;
  v_devices := public.emergency_push_device_count();
  perform public.check_rate_limit('declare', 3, interval '30 minutes');
  insert into public.advisories (author_id, title, body, severity, kind, affected_area, citywide, published_at)
  values (auth.uid(), p_title, coalesce(p_body, ''), 'emergency', 'emergency', coalesce(p_area, 'Municipality-wide'), true, now())
  returning id into v_id;
  v_reached := public.fanout_advisory(v_id);
  perform public.write_audit('emergency.declared', 'advisories', v_id,
    jsonb_build_object('title', p_title, 'area', p_area, 'subscribed_devices', v_devices, 'notified', v_reached));
  return jsonb_build_object('advisory_id', v_id, 'devices', v_devices, 'notified', v_reached);
end;
$$;

commit;
