DROP TABLE books;
ALTER TABLE users DROP COLUMN username;
-- NOT VALID: people who came without a phone or email, and staff who do not teach, stay in the table.
ALTER TABLE users ADD CONSTRAINT users_check CHECK (email IS NOT NULL OR phone IS NOT NULL) NOT VALID;
ALTER TABLE user_schools DROP CONSTRAINT user_schools_role_check;
ALTER TABLE user_schools ADD CONSTRAINT user_schools_role_check CHECK (role IN ('owner', 'admin', 'clerk', 'teacher')) NOT VALID;
