-- ============================================================================
--  094 · Publish emergency_hotlines to Supabase Realtime
-- ============================================================================
--  js/repo.js subscribes to postgres_changes on emergency_hotlines so hotline
--  edits by LGU staff (migration 093) and the Super Admin reach every open
--  portal live, but no earlier migration ever added emergency_hotlines to the
--  supabase_realtime publication. Additive and idempotent.
-- ============================================================================

begin;

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime' and not puballtables)
     and not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime'
                       and schemaname = 'public' and tablename = 'emergency_hotlines') then
    alter publication supabase_realtime add table public.emergency_hotlines;
  end if;
end $$;

commit;
