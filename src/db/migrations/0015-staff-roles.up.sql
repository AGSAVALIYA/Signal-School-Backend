-- Roles that a trust defines itself, and what it changed about the ones that are built in. user_schools.role stays one of the
-- built-in ones everywhere (what kind of work somebody does); an own role stands on 'teacher' (only the own classes) or 'clerk'
-- (all classes of the school) and says in `permissions`, { "marks.write": true, … }, what it may do. For a built-in role
-- `permissions` holds only what differs from the standard in src/config/permissions.js.
CREATE TABLE staff_roles (
  id SERIAL PRIMARY KEY,
  organization_id INT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  builtin TEXT CHECK (builtin IN ('admin', 'clerk', 'teacher')),
  name TEXT,
  scope TEXT CHECK (scope IN ('classes', 'school')),
  permissions JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((builtin IS NULL) = (name IS NOT NULL) AND (builtin IS NULL) = (scope IS NOT NULL))
);
CREATE UNIQUE INDEX staff_roles_builtin ON staff_roles (organization_id, builtin);
CREATE UNIQUE INDEX staff_roles_name ON staff_roles (organization_id, lower(name));
ALTER TABLE user_schools ADD COLUMN staff_role_id INT REFERENCES staff_roles(id) ON DELETE RESTRICT;
CREATE INDEX user_schools_staff_role ON user_schools (staff_role_id) WHERE staff_role_id IS NOT NULL;
