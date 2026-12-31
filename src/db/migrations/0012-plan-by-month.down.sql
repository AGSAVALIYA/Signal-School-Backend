CREATE TABLE chapters (
  id SERIAL PRIMARY KEY,
  school_id INT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  subject_id INT NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  copied_from_id INT REFERENCES chapters(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ON chapters (subject_id, sort_order);
CREATE INDEX chapters_copied_from ON chapters (copied_from_id);
INSERT INTO chapters (school_id, subject_id, name, sort_order)
SELECT t.school_id, t.subject_id, to_char(make_date(2000, t.month, 1), 'FMMonth'), (t.month - extract(month FROM y.start_date)::int + 12) % 12
FROM topics t JOIN subjects s ON s.id = t.subject_id JOIN academic_years y ON y.id = s.academic_year_id
GROUP BY t.school_id, t.subject_id, t.month, y.start_date;
ALTER TABLE topics ADD COLUMN chapter_id INT REFERENCES chapters(id) ON DELETE CASCADE;
UPDATE topics t SET chapter_id = c.id FROM chapters c WHERE c.subject_id = t.subject_id AND c.name = to_char(make_date(2000, t.month, 1), 'FMMonth');
ALTER TABLE topics ALTER COLUMN chapter_id SET NOT NULL, DROP COLUMN subject_id, DROP COLUMN month;
CREATE INDEX ON topics (chapter_id, sort_order);
