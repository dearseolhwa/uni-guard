-- Keep operational SOS reminders with unblocked duty staff.
begin;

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
     where p.disabled = false
       and (p.role = 'lgu_ldrrmc'
            or (x.barangay_id is not null and p.role = 'barangay_official' and p.barangay_id = x.barangay_id));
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

-- Read resolved SOS in stable pages under the caller's existing SOS RLS.
-- The keyset also prevents a newly resolved incident from shifting older pages.
create index if not exists sos_log_resolved_history_idx
  on public.sos_log (created_at desc, id desc) where status = 'resolved';

create or replace function public.list_resolved_sos(
  p_search text default '',
  p_before_at timestamptz default null,
  p_before_id uuid default null
)
returns setof public.sos_log
language sql stable security invoker set search_path = ''
as $$
  select s.*
  from public.sos_log s
  where s.status = 'resolved'
    and (p_before_at is null or (s.created_at, s.id) < (p_before_at, p_before_id))
    and (coalesce(btrim(p_search), '') = '' or strpos(
      lower(concat_ws(' ', s.profile_name, s.profile_phone, s.barangay,
        case s.kind
          when 'fire' then 'Fire'
          when 'medical' then 'Medical emergency'
          when 'crime' then 'Crime / violence'
          when 'rescue' then 'Rescue needed'
          else 'Other / not sure Emergency'
        end)),
      lower(left(btrim(p_search), 120))
    ) > 0)
  order by s.created_at desc, s.id desc
  limit 26
$$;
revoke all on function public.list_resolved_sos(text,timestamptz,uuid) from public, anon;
grant execute on function public.list_resolved_sos(text,timestamptz,uuid) to authenticated;

commit;
