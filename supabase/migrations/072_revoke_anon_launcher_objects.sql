-- Migration 072: take the anon and authenticated roles off every launcher
-- table and function (security review 2026-12-28).
--
-- Belt and braces. The launcher and every app reach these only through the
-- service-role key. Until now most launcher tables relied on row level
-- security alone to keep the public anon key out, and the early ones
-- (migrations 004-007) carry "TO authenticated USING (true)" policies that
-- would hand apps, roles, the access grid, links and sections to anyone who
-- holds a Supabase Auth login on this project. get_launcher_analytics
-- (migration 025) was created without the explicit revoke that Supabase
-- needs: revoking from PUBLIC does not close an RPC, anon and authenticated
-- hold EXECUTE directly.
--
-- Revoking the grants closes all of that whatever the policies say.
-- service_role is untouched. profiles is not in the list: it belongs to ASC.
--
-- Shared DB xockuiyvxijuzlwlsfbu. Rerun-safe. Apply in the SQL Editor.

BEGIN;

DO $$
DECLARE
  t TEXT;
BEGIN
  FOR t IN
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public'
      AND (
        tablename LIKE 'launcher\_%'
        OR tablename LIKE 'offboarding\_%'
        OR tablename LIKE 'onboarding\_%'
        OR tablename LIKE 'office\_memo%'
        OR tablename LIKE 'incident\_report%'
        OR tablename LIKE 'retired\_mail\_%'
        OR tablename IN (
          'audit_log', 'company_holidays', 'mail_monitor_mailboxes',
          'notifications', 'sso_consumed_jti', 'time_extensions',
          'time_off_requests', 'time_punches', 'work_schedules'
        )
      )
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', t);
  END LOOP;
END $$;

-- Every overload of each launcher function, by name.
DO $$
DECLARE
  f RECORD;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure AS sig
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN (
        'audit_capture', 'audit_log_facets',
        'get_launcher_analytics', 'get_launcher_destination_analytics',
        'get_launcher_user_analytics', 'get_scoped_time_off',
        'get_scoped_time_punches', 'get_user_role',
        'launcher_app_members', 'launcher_builtin_roles',
        'launcher_can_open_app', 'launcher_can_view_as',
        'launcher_check_access_office', 'launcher_check_app_offices',
        'launcher_my_click_counts', 'launcher_offices_in_use_guard',
        'launcher_permission_role', 'launcher_presence_ping',
        'launcher_roles_acts_as_guard', 'launcher_usage_report',
        'launcher_view_as_targets', 'pm_record_usage'
      )
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f.sig);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f.sig);
  END LOOP;
END $$;

COMMIT;

-- Check: both should return no rows.
SELECT table_name, grantee, privilege_type
FROM information_schema.role_table_grants
WHERE table_schema = 'public'
  AND grantee IN ('anon', 'authenticated')
  AND (table_name LIKE 'launcher\_%' OR table_name LIKE 'offboarding\_%'
       OR table_name LIKE 'onboarding\_%' OR table_name LIKE 'office\_memo%'
       OR table_name LIKE 'incident\_report%' OR table_name LIKE 'retired\_mail\_%'
       OR table_name IN ('audit_log', 'company_holidays', 'mail_monitor_mailboxes',
                         'notifications', 'sso_consumed_jti', 'time_extensions',
                         'time_off_requests', 'time_punches', 'work_schedules'))
ORDER BY 1, 2, 3;

SELECT routine_name, grantee
FROM information_schema.routine_privileges
WHERE routine_schema = 'public'
  AND grantee IN ('anon', 'authenticated', 'PUBLIC')
  AND (routine_name LIKE 'launcher\_%' OR routine_name LIKE 'get\_launcher\_%'
       OR routine_name LIKE 'get\_scoped\_%'
       OR routine_name IN ('audit_capture', 'audit_log_facets', 'get_user_role', 'pm_record_usage'))
ORDER BY 1, 2;
