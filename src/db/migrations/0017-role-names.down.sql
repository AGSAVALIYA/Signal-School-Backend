-- Who had such a role stays an owner, which it was by its rights.
UPDATE user_schools SET staff_role_id = NULL WHERE staff_role_id IN (SELECT id FROM staff_roles WHERE scope = 'trust');
DELETE FROM staff_roles WHERE scope = 'trust';
ALTER TABLE staff_roles DROP CONSTRAINT staff_roles_scope_check;
ALTER TABLE staff_roles ADD CONSTRAINT staff_roles_scope_check CHECK (scope IN ('classes', 'school'));
ALTER TABLE staff_roles DROP COLUMN name_translations;
