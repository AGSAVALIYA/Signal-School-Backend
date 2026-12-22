-- The app no longer writes messages to families, so the language of these messages is not needed.
ALTER TABLE students DROP COLUMN guardian_language;
