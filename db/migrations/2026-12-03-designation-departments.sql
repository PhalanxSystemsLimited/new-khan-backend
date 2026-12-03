-- Designations belong to a department (3 December 2026).
--
-- The New Khan team asked: when an employee is registered, the department is chosen first and the designation
-- dropdown shows only that department's designations. The same name may be a designation in two departments
-- (a Clerk in Operational Staff and in Accounts), but not twice in one department.
--
--  1. designations.department_id (required). Every existing designation is put under "Operational Staff" (made if
--     missing); the admin moves or adds the rest on Fleet & people -> Employee lists.
--  2. Designation names are unique per department instead of across all departments.
--  3. Each employee's department becomes their designation's department (they were all Operational Staff).
--
-- Safe to run more than once. Run it in the Supabase SQL Editor BEFORE deploying the code that uses it.
BEGIN;

INSERT INTO departments (name, sort_order) VALUES ('Operational Staff', 1) ON CONFLICT DO NOTHING;

ALTER TABLE designations ADD COLUMN IF NOT EXISTS department_id INT REFERENCES departments(id) ON DELETE RESTRICT;

UPDATE designations
   SET department_id = (SELECT id FROM departments WHERE lower(name) = 'operational staff' ORDER BY id LIMIT 1)
 WHERE department_id IS NULL;

ALTER TABLE designations ALTER COLUMN department_id SET NOT NULL;

DROP INDEX IF EXISTS designations_name_uq;
CREATE UNIQUE INDEX IF NOT EXISTS designations_dept_name_uq ON designations (department_id, lower(name));
CREATE INDEX IF NOT EXISTS designations_department_idx ON designations (department_id, sort_order);

UPDATE employees e
   SET department_id = g.department_id
  FROM designations g
 WHERE g.id = e.designation_id
   AND e.department_id IS DISTINCT FROM g.department_id;

COMMENT ON COLUMN designations.department_id IS
  'The department this designation belongs to: the employee form offers a department''s own designations.';

COMMIT;
