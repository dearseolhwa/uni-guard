begin;

create unique index if not exists notifications_sos_unit_notice_once
  on public.notifications (sos_id, user_id)
  where type = 'sos_unit_notice';

create or replace function public.notify_sos_dispatch_unit(p_sos_id uuid, p_unit_id uuid)
returns integer language plpgsql security definer set search_path = public as $$
declare
  v_sos public.sos_log;
  v_kind text;
  v_staff integer;
  v_reached integer;
begin
  if not public.is_lgu() or public.is_super_admin() or not public.is_active_user()
     or public.account_is_removed() or public.account_session_blocked() then
    raise insufficient_privilege using message = 'Only LDRRMO duty staff can notify a dispatch unit';
  end if;

  select * into v_sos from public.sos_log where id = p_sos_id for update;
  if not found or v_sos.status = 'resolved' or v_sos.expired_at is not null then
    raise exception 'This SOS is no longer open';
  end if;
  if exists (select 1 from public.report_dispatches d where d.report_id = v_sos.report_id
             and d.dispatch_status not in ('done', 'declined')) then
    raise exception 'This SOS already has an active dispatch';
  end if;
  if not exists (select 1 from public.dispatch_units where id = p_unit_id and active) then
    raise exception 'Choose an active dispatch unit';
  end if;
  v_kind := case v_sos.kind when 'medical' then 'Medical' when 'fire' then 'Fire'
               when 'crime' then 'Crime / Violence' when 'rescue' then 'Rescue' else 'Other' end;
  with staff as (
    select p.id from public.profiles p where p.role = 'dispatch_team'
      and p.dispatch_unit_id = p_unit_id and not p.disabled and p.removed_at is null
  ), notified as (
    insert into public.notifications (user_id, title, body, tone, icon, type, sos_id)
    select id, 'LDRRMO requests coordination for an SOS',
           v_kind || ' SOS · ' || coalesce(nullif(v_sos.barangay, ''), 'Barangay unknown') ||
           '. Contact the LDRRMO duty office to coordinate a response.',
           'warning', 'bell', 'sos_unit_notice', v_sos.id
    from staff
    on conflict (sos_id, user_id) where type = 'sos_unit_notice' do nothing
    returning 1
  )
  select (select count(*) from staff), (select count(*) from notified) into v_staff, v_reached;
  if v_staff = 0 then
    raise exception 'This unit has no active staff accounts. Use its phone number if available';
  end if;

  if v_reached > 0 then
    perform public.write_audit('sos.dispatch_unit_notified', 'sos_log', v_sos.id,
      jsonb_build_object('unit_id', p_unit_id, 'recipients', v_reached));
  end if;
  return v_reached;
end;
$$;

revoke all on function public.notify_sos_dispatch_unit(uuid, uuid) from public, anon;
grant execute on function public.notify_sos_dispatch_unit(uuid, uuid) to authenticated;

commit;
