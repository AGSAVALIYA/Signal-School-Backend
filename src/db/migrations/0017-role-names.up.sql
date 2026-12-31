-- Names of a trust's own roles in other languages, { "mr": "…", "hi": "…" }, and a third kind of role, 'trust': everything in all
-- schools, like the owner, under a name of its own. user_schools.role is then 'owner'. Trusts that are there already get one: the
-- head of the project, who is not the owner. Nobody has it until an owner gives it.
ALTER TABLE staff_roles ADD COLUMN name_translations JSONB NOT NULL DEFAULT '{}';
ALTER TABLE staff_roles DROP CONSTRAINT staff_roles_scope_check;
ALTER TABLE staff_roles ADD CONSTRAINT staff_roles_scope_check CHECK (scope IN ('classes', 'school', 'trust'));
INSERT INTO staff_roles (organization_id, name, scope, name_translations)
SELECT id, 'Project Head', 'trust', '{"mr": "प्रकल्प प्रमुख", "hi": "परियोजना प्रमुख", "gu": "પ્રોજેક્ટ વડા"}' FROM organizations
ON CONFLICT DO NOTHING;
