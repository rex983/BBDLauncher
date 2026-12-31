-- Migration 73: the "owner" role.
-- Idempotent, one transaction. Apply in the Supabase SQL Editor for
-- xockuiyvxijuzlwlsfbu.
--
-- Owners may do everything an admin may, in the launcher and every app, and
-- open every app without a row in the access grid. Like admin, the role is
-- built in: managers can't assign, edit or view as an owner, no custom role
-- can act as it, and it can't be apps only.
--
-- Also: only admins and owners open the Pay app.
--
-- Run it after the launcher and the apps that know the role are deployed, and
-- before giving anyone the role.

BEGIN;

CREATE OR REPLACE FUNCTION public.launcher_builtin_roles()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT ARRAY['admin', 'owner', 'senior_manager', 'junior_manager', 'team_lead', 'sales_rep',
               'bst', 'rnd', 'cancellations_dept', 'revisions_dept']::text[];
$$;

CREATE OR REPLACE FUNCTION public.launcher_roles_acts_as_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.acts_as IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.is_admin THEN
    RAISE EXCEPTION 'An admin role cannot act as another role' USING ERRCODE = '23514';
  END IF;
  IF NEW.name = ANY (launcher_builtin_roles()) THEN
    RAISE EXCEPTION 'Built-in role "%" cannot act as another role', NEW.name USING ERRCODE = '23514';
  END IF;
  IF NOT (NEW.acts_as = ANY (launcher_builtin_roles())) OR NEW.acts_as IN ('admin', 'owner') THEN
    RAISE EXCEPTION 'acts_as must be a built-in role other than admin or owner (got "%")', NEW.acts_as
      USING ERRCODE = '23514';
  END IF;
  -- One level: the target must not itself act as something (built-ins never
  -- do, but check the row rather than trust the list).
  IF EXISTS (SELECT 1 FROM launcher_roles r WHERE r.name = NEW.acts_as AND r.acts_as IS NOT NULL) THEN
    RAISE EXCEPTION 'Role "%" acts as another role; acts_as is one level only', NEW.acts_as
      USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM launcher_roles r WHERE r.acts_as = NEW.name) THEN
    RAISE EXCEPTION 'Other roles act as "%"; acts_as is one level only', NEW.name
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

INSERT INTO launcher_roles (name, display_name, description, is_admin)
VALUES ('owner', 'Owner', 'Company owner: sees and does everything', TRUE)
ON CONFLICT (name) DO UPDATE SET is_admin = TRUE, acts_as = NULL, apps_only = FALSE;

ALTER TABLE launcher_roles DROP CONSTRAINT IF EXISTS launcher_roles_acts_as_check;
ALTER TABLE launcher_roles ADD CONSTRAINT launcher_roles_acts_as_check
  CHECK (acts_as IS NULL OR (acts_as NOT IN ('admin', 'owner') AND acts_as <> name));

ALTER TABLE launcher_roles DROP CONSTRAINT IF EXISTS launcher_roles_apps_only_check;
ALTER TABLE launcher_roles ADD CONSTRAINT launcher_roles_apps_only_check
  CHECK (NOT (apps_only AND (is_admin OR name IN ('admin', 'owner'))));

CREATE OR REPLACE FUNCTION public.launcher_permission_role(p_role text)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT CASE WHEN r.name = 'owner' THEN 'admin' ELSE COALESCE(r.acts_as, r.name) END FROM launcher_roles r WHERE r.name = p_role;
$$;

CREATE OR REPLACE FUNCTION public.launcher_can_open_app(p_profile_id uuid, p_audience text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH app AS (
    SELECT a.id, COALESCE(a.offices, '{}') AS offices
    FROM launcher_apps a
    JOIN launcher_sso_configs c ON c.app_id = a.id
    WHERE c.jwt_audience = p_audience AND a.status = 'active'
    LIMIT 1
  ),
  person AS (
    SELECT p.id, p.role, p.office,
           CASE WHEN EXISTS (SELECT 1 FROM launcher_offices o WHERE o.name = p.office)
                THEN p.office ELSE 'none' END AS office_row
    FROM profiles p
    WHERE p.id = p_profile_id AND COALESCE(p.is_active, true)
  )
  SELECT CASE
    WHEN NOT EXISTS (SELECT 1 FROM app) THEN NULL
    WHEN NOT EXISTS (SELECT 1 FROM person) THEN false
    ELSE (
      SELECT
        person.role = 'owner'
        OR EXISTS (
          SELECT 1 FROM launcher_user_access u
          WHERE u.profile_id = person.id AND u.app_id = app.id
        )
        OR (
          EXISTS (
            SELECT 1 FROM launcher_role_app_access r
            WHERE r.app_id = app.id
              AND r.role_name = person.role
              AND (person.role = 'admin' OR r.office IS NULL OR r.office = person.office_row)
          )
          AND (
            person.role = 'admin'
            OR cardinality(app.offices) = 0
            OR person.office = ANY (app.offices)
          )
        )
      FROM app, person
    )
  END;
$$;

CREATE OR REPLACE FUNCTION public.launcher_app_members(p_audience text)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH app AS (
    SELECT a.id, COALESCE(a.offices, '{}') AS offices
    FROM launcher_apps a
    JOIN launcher_sso_configs c ON c.app_id = a.id
    WHERE c.jwt_audience = p_audience AND a.status = 'active'
    LIMIT 1
  ),
  person AS (
    SELECT p.id, p.role, p.office, COALESCE(o.name, 'none') AS office_row
    FROM profiles p
    LEFT JOIN launcher_offices o ON o.name = p.office
    WHERE COALESCE(p.is_active, true)
  )
  SELECT person.id
  FROM app CROSS JOIN person
  WHERE person.role = 'owner'
     OR EXISTS (
          SELECT 1 FROM launcher_user_access u
          WHERE u.profile_id = person.id AND u.app_id = app.id
        )
     OR (
          EXISTS (
            SELECT 1 FROM launcher_role_app_access r
            WHERE r.app_id = app.id
              AND r.role_name = person.role
              AND (person.role = 'admin' OR r.office IS NULL OR r.office = person.office_row)
          )
          AND (
            person.role = 'admin'
            OR cardinality(app.offices) = 0
            OR person.office = ANY (app.offices)
          )
        );
$$;

CREATE OR REPLACE FUNCTION public.launcher_view_as_targets(p_viewer uuid)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH viewer AS (
    SELECT p.id, p.role, p.office,
           COALESCE(r.acts_as, p.role) AS perm
    FROM profiles p
    LEFT JOIN launcher_roles r ON r.name = p.role
    WHERE p.id = p_viewer AND COALESCE(p.is_active, true)
  )
  SELECT t.id
  FROM viewer v
  JOIN profiles t ON t.id <> v.id AND COALESCE(t.is_active, true)
  LEFT JOIN launcher_roles tr ON tr.name = t.role
  WHERE v.role IN ('admin', 'owner')
     OR (
          v.perm IN ('senior_manager', 'junior_manager')
          AND t.role NOT IN ('admin', 'owner')
          AND COALESCE(tr.acts_as, t.role) NOT IN ('admin', 'senior_manager', 'junior_manager')
          AND v.office IS NOT NULL
          AND (v.office = 'BST' OR t.office = v.office)
        );
$$;

-- The Pay app: drop every grid row except admin's (owners need none).
DELETE FROM launcher_role_app_access r
USING launcher_sso_configs c
WHERE c.app_id = r.app_id AND c.jwt_audience = 'bbd-pay' AND r.role_name <> 'admin';

COMMIT;

-- Check (expect: admin | true for the owner role, and "admin" as Pay's only grid role).
SELECT
  launcher_permission_role('owner') AS owner_acts_as,
  (SELECT is_admin FROM launcher_roles WHERE name = 'owner') AS owner_is_admin,
  (SELECT string_agg(DISTINCT r.role_name, ', ') FROM launcher_role_app_access r
     JOIN launcher_sso_configs c ON c.app_id = r.app_id WHERE c.jwt_audience = 'bbd-pay') AS pay_roles;
