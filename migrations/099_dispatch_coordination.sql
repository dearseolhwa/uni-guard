begin;

create schema if not exists uniguard_internal;

-- Active participants may see a team's assignment status, but their access to
-- operational notes, locations, and event history stays scoped to their unit.
create or replace function public.dispatch_coordination(p_report_id uuid)
returns table (team text, unit_name text, status text, completed_at timestamptz)
language sql stable security definer set search_path = ''
as $$
  select d.team, coalesce(u.name, d.team), d.dispatch_status, d.done_at
  from public.report_dispatches d
  join public.reports r on r.id = d.report_id
  left join public.dispatch_units u on u.id = d.unit_id
  where d.report_id = p_report_id
    and exists (
      select 1 from public.profiles p
      where p.id = auth.uid() and not p.disabled and p.removed_at is null
        and not public.account_session_blocked()
        and (
          p.role = 'lgu_ldrrmc'
          or (p.role = 'barangay_official' and p.barangay_id = r.barangay_id)
          or (p.role = 'dispatch_team' and exists (
            select 1 from public.report_dispatches own
            join public.dispatch_units assigned on assigned.id = own.unit_id and assigned.active
            where own.report_id = r.id and own.unit_id = p.dispatch_unit_id
              and own.dispatch_status <> 'declined'
          ))
          or p.id = r.reporter_id
          or public.owns_linked_sos(r.id)
        )
    )
  order by d.dispatched_at, d.id;
$$;
revoke all on function public.dispatch_coordination(uuid) from public, anon;
grant execute on function public.dispatch_coordination(uuid) to authenticated;

create or replace function uniguard_internal.notify_dispatch_coordination()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
  incident public.reports;
  unit_label text;
  roster text;
  notice_title text;
  notice_body text;
  notice_type text;
  notice_tone text;
begin
  select * into incident from public.reports where id = new.report_id;
  -- Closing the whole incident automatically closes its outstanding assignments.
  if incident.id is null or incident.status in ('resolved', 'rejected') then return new; end if;

  select coalesce((select u.name from public.dispatch_units u where u.id = new.unit_id), new.team)
    into unit_label;

  select string_agg(distinct coalesce(u.name, d.team), ', ' order by coalesce(u.name, d.team))
    into roster
    from public.report_dispatches d left join public.dispatch_units u on u.id = d.unit_id
    where d.report_id = new.report_id and d.dispatch_status <> 'declined';
  if tg_op = 'INSERT' then
    notice_title := unit_label || ' assigned';
    notice_body := 'Teams assigned: ' || coalesce(roster, unit_label) || '.';
    notice_type := 'response_team_assigned';
    notice_tone := 'advisory';
  else
    notice_title := unit_label || case when new.dispatch_status = 'done' then ' marked Done' else ' declined' end;
    notice_body := coalesce('Teams assigned: ' || roster || '. ', '') || 'Open the incident for their latest status.';
    notice_type := case when new.dispatch_status = 'done' then 'response_team_completed' else 'response_team_declined' end;
    notice_tone := case when new.dispatch_status = 'done' then 'prepared' else 'warning' end;
  end if;

  insert into public.notifications (user_id, title, body, tone, icon, type, report_id)
  select p.id, notice_title, left(concat_ws(' · ', nullif(incident.code, ''), notice_body), 500),
    notice_tone, 'truck', notice_type, incident.id
  from public.profiles p
  where not p.disabled and p.removed_at is null
    and (
      p.role = 'lgu_ldrrmc'
      or (p.role = 'barangay_official' and p.barangay_id = incident.barangay_id)
      or p.id = incident.reporter_id
      or exists (select 1 from public.sos_log s where s.report_id = incident.id and s.user_id = p.id)
      or (p.role = 'dispatch_team' and exists (
        select 1 from public.report_dispatches own
        join public.dispatch_units assigned on assigned.id = own.unit_id and assigned.active
        where own.report_id = incident.id and own.unit_id = p.dispatch_unit_id
          and own.dispatch_status <> 'declined'
      ))
    );
  return new;
end;
$$;
revoke all on function uniguard_internal.notify_dispatch_coordination() from public, anon, authenticated;

drop trigger if exists report_dispatch_coordination_assigned on public.report_dispatches;
create trigger report_dispatch_coordination_assigned after insert on public.report_dispatches
for each row when (new.dispatch_status = 'sent')
execute function uniguard_internal.notify_dispatch_coordination();

drop trigger if exists report_dispatch_coordination_closed on public.report_dispatches;
create trigger report_dispatch_coordination_closed after update of dispatch_status on public.report_dispatches
for each row when (old.dispatch_status is distinct from new.dispatch_status and new.dispatch_status in ('done', 'declined'))
execute function uniguard_internal.notify_dispatch_coordination();

-- dispatch_respond still emits this older, incident-level title for Done.
-- The assignment trigger above supplies the precise completed-team notice.
create or replace function uniguard_internal.skip_legacy_dispatch_done()
returns trigger language plpgsql set search_path = '' as $$
begin
  return null;
end;
$$;
revoke all on function uniguard_internal.skip_legacy_dispatch_done() from public, anon, authenticated;

drop trigger if exists notifications_skip_legacy_dispatch_done on public.notifications;
create trigger notifications_skip_legacy_dispatch_done before insert on public.notifications
for each row when (new.type = 'dispatch_status' and new.title = 'Dispatch complete')
execute function uniguard_internal.skip_legacy_dispatch_done();

commit;
