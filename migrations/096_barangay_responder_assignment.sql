begin;

drop policy if exists responders_read on public.responders;
create policy responders_read on public.responders for select to authenticated
  using (public.is_lgu() or (public.is_official() and barangay_id = public.my_barangay_id()));

drop policy if exists responders_write on public.responders;
create policy responders_write on public.responders for all to authenticated
  using (public.is_lgu() or (public.is_official() and barangay_id = public.my_barangay_id()))
  with check (public.is_lgu() or (public.is_official() and barangay_id = public.my_barangay_id()));

create or replace function public.assign_responder(p_report_id uuid, p_responder_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_barangay uuid;
  v_report public.reports;
  v_responder public.responders;
  v_assignment uuid;
begin
  if not (public.is_official() or public.is_mdrrmo_duty_staff()) or not public.is_active_user()
     or public.account_is_removed() or public.account_session_blocked() then
    raise insufficient_privilege using message = 'Only barangay officials and LDRRMO duty staff can assign responders';
  end if;

  select * into v_report from public.reports where id = p_report_id for update;
  if not found then raise exception 'That report does not exist'; end if;
  v_barangay := public.my_barangay_id();
  if public.is_official() and (v_barangay is null or v_report.barangay_id is distinct from v_barangay) then
    raise insufficient_privilege using message = 'That report is outside your barangay';
  end if;
  if v_report.status in ('resolved', 'rejected') then
    raise exception 'This incident is closed';
  end if;

  select * into v_responder from public.responders where id = p_responder_id for update;
  if not found or (v_responder.barangay_id is distinct from v_report.barangay_id
                   and (public.is_official() or v_responder.barangay_id is not null)) then
    raise exception 'Choose a responder from the incident barangay';
  end if;

  select id into v_assignment from public.report_assignments
    where report_id = p_report_id and responder_id = p_responder_id and released_at is null;
  if v_assignment is null then
    if not v_responder.active or v_responder.status <> 'available' or exists (
      select 1 from public.report_assignments where responder_id = p_responder_id and released_at is null
    ) then
      raise exception 'That responder is no longer available';
    end if;

    insert into public.report_assignments (report_id, responder_id, assigned_by)
    values (p_report_id, p_responder_id, auth.uid()) returning id into v_assignment;

    perform public.write_audit('report.responder_assigned', 'reports', p_report_id,
      jsonb_build_object('responder_id', p_responder_id));
  end if;

  return jsonb_build_object('assignment_id', v_assignment,
    'units', (select count(*) from public.report_assignments where report_id = p_report_id and released_at is null));
end;
$$;

revoke all on function public.assign_responder(uuid, uuid) from public, anon;
grant execute on function public.assign_responder(uuid, uuid) to authenticated;

commit;
