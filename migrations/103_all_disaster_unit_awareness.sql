-- UniGuard 103: all active, staffed units responsible for an SOS disaster type
-- receive an immediate awareness alert, without being double-dispatched.
-- The chosen primary unit still receives its actionable dispatch separately.
-- Run after migration 102; deploy emergency-delivery Edge Function after this.
begin;

alter table public.emergency_delivery drop constraint if exists emergency_delivery_kind_check;
alter table public.emergency_delivery add constraint emergency_delivery_kind_check
  check (kind in ('sos', 'dispatch', 'report_review', 'dispatch_gap',
                 'hazard_confirmed', 'relief_low_stock', 'sos_unit_awareness'));

-- A deferred trigger sees the final SOS report link and its primary assignments
-- before the transaction commits; a nonprimary unit is made AWARE, not dispatched.
create or replace function public.queue_sos_unit_awareness()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_sos public.sos_log;
  v_unit_type text;
  v_label text;
begin
  select * into v_sos from public.sos_log where id = new.id;
  if not found or v_sos.status = 'resolved' or v_sos.expired_at is not null then return null; end if;

  v_unit_type := case v_sos.kind
    when 'fire' then 'BFP'
    when 'crime' then 'PNP'
    when 'rescue' then 'Rescue'
    when 'medical' then 'Hospital'
    else null
  end;
  if v_unit_type is null then return null; end if;
  v_label := case v_sos.kind
    when 'fire' then 'Fire'
    when 'crime' then 'Crime'
    when 'rescue' then 'Rescue'
    when 'medical' then 'Medical'
  end;

  -- Only active accounts of operational units with on-duty status receive
  -- a notification. Exclude units already assigned to this SOS-linked report:
  -- they receive the actionable unit_dispatch notification instead.
  insert into public.notifications
    (user_id, title, body, tone, icon, type, sos_id)
  select p.id,
         left(v_label || ' SOS: unit awareness only', 120),
         left(v_label || ' SOS' ||
           coalesce(' in Barangay ' || nullif(v_sos.barangay, ''), '') ||
           '. Your unit has been informed but is NOT dispatched. Await an LDRRMO assignment or coordinate by duty radio.', 240),
         'emergency', 'alert', 'sos_unit_awareness', v_sos.id
    from public.dispatch_units u
    join public.profiles p on p.dispatch_unit_id = u.id
   where u.active and u.status <> 'off_duty' and u.unit_type = v_unit_type
     and p.role = 'dispatch_team' and not p.disabled and p.removed_at is null
     and not exists (
       select 1 from public.report_dispatches d
        where d.report_id = v_sos.report_id and d.unit_id = u.id
          and d.dispatch_status not in ('done', 'declined')
     )
     and not exists (
       select 1 from public.notifications n
        where n.user_id = p.id and n.sos_id = v_sos.id and n.type = 'sos_unit_awareness'
     );

  -- Same transaction, same recipient scope, phone push/SMS. The worker
  -- independently checks unit type and membership again before delivery.
  insert into public.emergency_delivery (kind, event_id, user_id, unit_id, urgent)
  select 'sos_unit_awareness', v_sos.id, p.id, u.id, true
    from public.dispatch_units u
    join public.profiles p on p.dispatch_unit_id = u.id
   where u.active and u.status <> 'off_duty' and u.unit_type = v_unit_type
     and p.role = 'dispatch_team' and not p.disabled and p.removed_at is null
     and not exists (
       select 1 from public.report_dispatches d
        where d.report_id = v_sos.report_id and d.unit_id = u.id
          and d.dispatch_status not in ('done', 'declined')
     )
  on conflict (kind, event_id, user_id) do nothing;
  return null;
end;
$$;
revoke all on function public.queue_sos_unit_awareness() from public, anon, authenticated;

drop trigger if exists sos_unit_awareness_queue on public.sos_log;
create constraint trigger sos_unit_awareness_queue
  after insert on public.sos_log
  deferrable initially deferred
  for each row execute function public.queue_sos_unit_awareness();

-- Once a SOS is resolved, no stale awareness alert may be sent from the queue.
create or replace function public.close_sos_unit_awareness()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'resolved' and old.status is distinct from new.status then
    update public.emergency_delivery
       set status = 'cancelled', lease_id = null, reason = 'SOS resolved'
     where kind = 'sos_unit_awareness' and event_id = new.id
       and status in ('pending', 'processing');
    update public.notifications
       set read_at = now()
     where type = 'sos_unit_awareness' and sos_id = new.id and read_at is null;
  end if;
  return new;
end;
$$;
revoke all on function public.close_sos_unit_awareness() from public, anon, authenticated;
drop trigger if exists sos_unit_awareness_close on public.sos_log;
create trigger sos_unit_awareness_close after update of status on public.sos_log
  for each row when (new.status = 'resolved' and old.status is distinct from new.status)
  execute function public.close_sos_unit_awareness();

-- Preserve the existing worker failure alert and audit coverage. Awareness
-- delivery failures are linked to the actual SOS so LDRRMO can follow up.
create or replace function public.finish_emergency_delivery(
  p_id uuid, p_lease uuid, p_outcome text, p_channel text, p_reason text
)
returns void language plpgsql security definer set search_path = public as $$
declare j public.emergency_delivery;
begin
  if p_outcome is null or p_outcome not in ('sent','failed','retry','cancelled') then
    raise exception 'Invalid delivery outcome';
  end if;
  update public.emergency_delivery set
    status = case when p_outcome='retry' then case when attempts < 3 then 'pending' else 'failed' end else p_outcome end,
    channel=p_channel, reason=left(p_reason,160), next_attempt_at=now()+interval '30 seconds'
  where id=p_id and lease_id=p_lease and status='processing' returning * into j;
  if j.status='failed' and j.kind <> 'relief_low_stock' then
    insert into public.notifications(user_id,title,body,tone,icon,type,sos_id,report_id)
    select p.id, 'Emergency alert delivery failed',
      'A staff member could not be reached by push or SMS. Open the incident and confirm receipt by duty phone or radio.',
      'emergency','alert','emergency_delivery_failure',
      case when j.kind in ('sos','sos_unit_awareness') then j.event_id end,
      case when j.kind='dispatch' then (select report_id from public.report_dispatches where id=j.event_id)
           when j.kind in ('report_review','dispatch_gap','hazard_confirmed') then j.event_id end
    from public.profiles p where p.role='lgu_ldrrmc' and not p.is_super_admin and not p.disabled and p.removed_at is null;
    perform public.write_audit('emergency_delivery.failed','emergency_delivery',j.id,
      jsonb_build_object('event_id',j.event_id,'kind',j.kind,'recipient_id',j.user_id,'reason',j.reason));
  end if;
end $$;

commit;
