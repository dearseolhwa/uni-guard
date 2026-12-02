-- ============================================================================
--  095 · Publish remaining operational tables to Supabase Realtime
-- ============================================================================
--  Completes Realtime coverage so dispatch units, support/help requests,
--  damage assessments, situation reports, user roster/account updates,
--  alert acknowledgments, and Super Admin activity logs stream live across
--  every connected portal without needing a browser refresh.
--  Row Level Security continues to scope every streamed row per caller.
--  Additive and idempotent.
-- ============================================================================

begin;

do $$
declare
  v_table text;
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime' and not puballtables) then
    return;
  end if;
  foreach v_table in array array[
    'dispatch_units',
    'unit_requests',
    'dispatch_help_requests',
    'damage_assessments',
    'situation_reports',
    'audit_log',
    'profiles',
    'alert_acknowledgments'
  ] loop
    if to_regclass('public.' || v_table) is not null
       and not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime'
                         and schemaname = 'public' and tablename = v_table) then
      execute format('alter publication supabase_realtime add table public.%I', v_table);
    end if;
  end loop;
end $$;

commit;
