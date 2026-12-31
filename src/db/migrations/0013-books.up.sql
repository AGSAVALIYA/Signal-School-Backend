-- Books: textbooks as pictures of their pages, for one school or for all schools of the organization (no school_id).
-- `pages` holds what is stored, { "<page>": [bytes small, medium, large] }: how far the upload is and how much a phone downloads.
-- `contents` is the list of contents by page, [{ page, title, month?, subjects?, topics? }]. `topics` are topics of the plan, by
-- their text, that the page explains (for these `subjects`): from them the app finds the page for what is taught today, in every
-- class and every year. `front_pages` come before the page on which the book itself prints number 1; `page` counts them too.
CREATE TABLE books (
  id SERIAL PRIMARY KEY,
  organization_id INT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  school_id INT REFERENCES schools(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  levels TEXT[] NOT NULL DEFAULT '{}',
  page_count INT NOT NULL CHECK (page_count BETWEEN 1 AND 500),
  ratio REAL,
  folder TEXT NOT NULL UNIQUE,
  pages JSONB NOT NULL DEFAULT '{}',
  bytes JSONB NOT NULL DEFAULT '{"s": 0, "m": 0, "l": 0}',
  contents JSONB NOT NULL DEFAULT '[]',
  front_pages INT NOT NULL DEFAULT 0 CHECK (front_pages >= 0 AND front_pages < page_count),
  ready BOOLEAN NOT NULL DEFAULT false,
  sort_order INT NOT NULL DEFAULT 0,
  created_by INT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX books_organization ON books (organization_id, sort_order);
CREATE INDEX books_school ON books (school_id) WHERE school_id IS NOT NULL;

-- A login name, for staff without a phone number or email of their own. It has a letter, so it is never somebody's number.
ALTER TABLE users ADD COLUMN username CITEXT UNIQUE CHECK (username::text ~ '^[a-z0-9._-]{3,40}$' AND username::text ~ '[a-z]');

-- Staff who do not teach stand in the list of staff and never log in, so they need no phone, email or login name. That everybody
-- else has one of them is a rule of the API.
ALTER TABLE users DROP CONSTRAINT users_check;
ALTER TABLE user_schools DROP CONSTRAINT user_schools_role_check;
ALTER TABLE user_schools ADD CONSTRAINT user_schools_role_check CHECK (role IN ('owner', 'admin', 'clerk', 'teacher', 'support'));
