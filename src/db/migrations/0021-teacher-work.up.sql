-- What a teacher did: one row for every time topics are marked as taught (one topic, in one or several classes), with photos of it, and what
-- the school thinks of it. `rating` and `remark` are never shown to the teacher (docs/security.md).
CREATE TABLE taught_works (
  id SERIAL PRIMARY KEY,
  school_id INT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  academic_year_id INT NOT NULL REFERENCES academic_years(id) ON DELETE CASCADE,
  user_id INT REFERENCES users(id) ON DELETE SET NULL,
  taught_on DATE NOT NULL,
  subject_name TEXT NOT NULL,              -- as it was called on that day, like the two below
  content TEXT NOT NULL,
  class_names TEXT[] NOT NULL DEFAULT '{}',
  note TEXT,                               -- from the teacher
  rating SMALLINT CHECK (rating BETWEEN 1 AND 5),
  remark TEXT,
  reviewed_by INT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  withdrawn_at TIMESTAMPTZ,                -- the tick was taken back after somebody had written what they think of it
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX taught_works_teacher ON taught_works (school_id, user_id, taught_on);
CREATE INDEX taught_works_day ON taught_works (school_id, taught_on);

-- Up to three photos of a work. Without a work: just uploaded, by somebody who has not pressed Save yet.
CREATE TABLE work_photos (
  id SERIAL PRIMARY KEY,
  school_id INT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  work_id INT REFERENCES taught_works(id) ON DELETE CASCADE,
  key TEXT NOT NULL UNIQUE,
  created_by INT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX work_photos_work ON work_photos (work_id);

-- What the school thinks of a teacher's whole month.
CREATE TABLE teacher_reviews (
  id SERIAL PRIMARY KEY,
  school_id INT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  month TEXT NOT NULL,                     -- 2026-12
  rating SMALLINT CHECK (rating BETWEEN 1 AND 5),
  remark TEXT,
  reviewed_by INT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (school_id, user_id, month)
);

ALTER TABLE topic_completions ADD COLUMN work_id INT REFERENCES taught_works(id) ON DELETE SET NULL;
CREATE INDEX topic_completions_work ON topic_completions (work_id);

-- What was ticked until now becomes work without photos, so that nothing is missing in the reports.
WITH done AS (
  SELECT tc.id, tc.school_id, sb.academic_year_id, tc.completed_by, tc.completed_on, sb.name AS subject, t.content, cs.name AS class,
         dense_rank() OVER (ORDER BY tc.school_id, sb.academic_year_id, tc.completed_by, tc.completed_on, lower(sb.name), lower(t.content)) AS n
  FROM topic_completions tc JOIN topics t ON t.id = tc.topic_id JOIN subjects sb ON sb.id = t.subject_id JOIN class_sections cs ON cs.id = sb.class_section_id
), numbered AS (
  SELECT n, nextval('taught_works_id_seq')::int AS work_id FROM (SELECT DISTINCT n FROM done) d
), made AS (
  INSERT INTO taught_works (id, school_id, academic_year_id, user_id, taught_on, subject_name, content, class_names)
  SELECT numbered.work_id, min(school_id), min(academic_year_id), min(completed_by), min(completed_on), min(subject), min(content), array_agg(DISTINCT class ORDER BY class)
  FROM done JOIN numbered USING (n) GROUP BY numbered.work_id
  RETURNING id
)
UPDATE topic_completions tc SET work_id = made.id FROM done JOIN numbered USING (n) JOIN made ON made.id = numbered.work_id WHERE tc.id = done.id;
