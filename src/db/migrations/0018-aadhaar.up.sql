-- The whole Aadhaar number of a child, encrypted by the API (src/utils/aadhaar.js): the database and its backups hold no readable number.
-- aadhaar_lookup is the same for the same number in the same school, so that two records of one child are noticed. The last 4 digits stay.
ALTER TABLE students ADD COLUMN aadhaar_encrypted TEXT;
ALTER TABLE students ADD COLUMN aadhaar_lookup TEXT;
CREATE UNIQUE INDEX students_aadhaar ON students (school_id, aadhaar_lookup) WHERE aadhaar_lookup IS NOT NULL;
