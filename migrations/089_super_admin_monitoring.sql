begin;

create or replace function public.is_sos_duty_staff(p_barangay uuid, p_barangay_name text)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.profiles p where p.id = auth.uid()
      and not p.disabled and p.removed_at is null and not public.account_session_blocked()
      and ((p.role = 'lgu_ldrrmc' and not p.is_super_admin) or (
        p.role = 'barangay_official' and (
          (p_barangay is not null and p.barangay_id = p_barangay)
          or (p_barangay is null and nullif(p_barangay_name, '') = p.barangay)
        )
      ))
  );
$$;

-- Intake, reminders and dispatch follow-ups still use legacy notification types.
-- Skip administrative recipients before the caller counts delivery reach.
create or replace function public.skip_super_admin_duty_notice()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if exists (
    select 1 from public.profiles p
    where p.id = new.user_id and p.role = 'lgu_ldrrmc' and p.is_super_admin
  ) then return null; end if;
  return new;
end;
$$;
revoke all on function public.skip_super_admin_duty_notice() from public, anon, authenticated;

drop trigger if exists notifications_skip_super_admin_duty on public.notifications;
create trigger notifications_skip_super_admin_duty before insert on public.notifications
for each row when ((new.type = 'sos' and new.sos_id is not null) or (new.type = 'dispatch' and new.report_id is not null))
execute function public.skip_super_admin_duty_notice();

create or replace function public.queue_emergency_delivery()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_table_name = 'sos_log' then
    if new.status = 'sent' then
      insert into public.emergency_delivery(kind,event_id,user_id)
      select 'sos', new.id, p.id from public.profiles p
       where not p.disabled and p.removed_at is null and p.id is distinct from new.user_id
       and ((p.role = 'lgu_ldrrmc' and not p.is_super_admin) or (p.role = 'barangay_official' and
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

update public.emergency_delivery j
set status = 'cancelled', lease_id = null, reason = 'Super Admin monitoring account'
from public.profiles p
where j.user_id = p.id and p.role = 'lgu_ldrrmc' and p.is_super_admin
  and j.kind = 'sos' and j.status in ('pending','processing');

create or replace function public.notify_super_admin_incident_record()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_title text;
  v_type text;
  v_sos uuid;
  v_report uuid;
begin
  if tg_table_name = 'sos_log' then
    v_type := 'sa.sos_record';
    v_title := 'SOS recorded · ' || initcap(coalesce(nullif(new.kind, ''), 'Emergency'));
    v_sos := new.id;
  else
    -- An SOS creates a linked report during the same transaction.
    if (public.pending_sos_report_source(new.lat, new.lng)).id is not null then return new; end if;
    v_type := 'sa.report_record';
    v_title := 'Incident recorded · ' || coalesce(nullif(new.hazard_type, ''), 'Report');
    v_report := new.id;
  end if;
  insert into public.notifications (user_id, title, body, tone, icon, type, audience, sos_id, report_id)
  select p.id, left(v_title,120), coalesce(nullif(new.barangay, ''), 'Barangay unavailable'),
         'advisory', 'doc', v_type, 'super_admin', v_sos, v_report
  from public.profiles p
  where p.role = 'lgu_ldrrmc' and p.is_super_admin and not p.disabled and p.removed_at is null;
  return new;
end;
$$;
revoke all on function public.notify_super_admin_incident_record() from public, anon, authenticated;

drop trigger if exists sos_record_super_admin_notice on public.sos_log;
create trigger sos_record_super_admin_notice after insert on public.sos_log
for each row execute function public.notify_super_admin_incident_record();

drop trigger if exists incident_record_super_admin_notice on public.reports;
create trigger incident_record_super_admin_notice after insert on public.reports
for each row execute function public.notify_super_admin_incident_record();

drop policy if exists notifications_super_admin_audience on public.notifications;
create policy notifications_super_admin_audience on public.notifications as restrictive
for select to authenticated using (audience <> 'super_admin' or public.is_super_admin());

create index if not exists reports_admin_records_idx on public.reports(created_at desc, id desc);
create index if not exists sos_admin_records_idx on public.sos_log(created_at desc, id desc);
create index if not exists audit_admin_records_idx on public.audit_log(created_at desc, id desc);

create or replace function public.admin_incident_records(
  p_kind text, p_query text default '', p_before_at timestamptz default null, p_before_id uuid default null
)
returns table (id uuid, created_at timestamptz, title text, barangay text, status text, code text)
language plpgsql stable security invoker set search_path = public as $$
declare v_query text := lower(left(btrim(coalesce(p_query, '')), 120));
begin
  if not public.is_super_admin() or public.account_session_blocked() then
    raise insufficient_privilege using message = 'Incident records require a Super Admin account';
  end if;
  if p_kind = 'sos' then
    return query select s.id, s.created_at, initcap(coalesce(nullif(s.kind, ''), 'Emergency')) || ' SOS',
      s.barangay, case when s.expired_at is not null then 'unanswered' else s.status end, r.code
    from public.sos_log s left join public.reports r on r.id = s.report_id
    where (p_before_at is null or (s.created_at, s.id) < (p_before_at, p_before_id))
      and (v_query = '' or strpos(lower(concat_ws(' ', s.kind, s.barangay, s.status, r.code, s.profile_name)), v_query) > 0)
    order by s.created_at desc, s.id desc limit 26;
  elsif p_kind = 'reports' then
    return query select r.id, r.created_at, coalesce(nullif(r.hazard_other_text, ''), r.hazard_type),
      r.barangay, r.status, r.code
    from public.reports r
    where (p_before_at is null or (r.created_at, r.id) < (p_before_at, p_before_id))
      and (v_query = '' or strpos(lower(concat_ws(' ', r.code, r.hazard_type, r.hazard_other_text, r.barangay, r.status)), v_query) > 0)
    order by r.created_at desc, r.id desc limit 26;
  else
    raise exception 'Unknown incident record type';
  end if;
end;
$$;
revoke all on function public.admin_incident_records(text,text,timestamptz,uuid) from public, anon;
grant execute on function public.admin_incident_records(text,text,timestamptz,uuid) to authenticated;

commit;
