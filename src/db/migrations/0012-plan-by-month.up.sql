-- Topics are planned for a month of the school year, as the teachers' own plan is, and no longer belong to a chapter.
-- Chapters that exist are spread over the months of their year; their names stay, in front of their topics.
ALTER TABLE topics
  ADD COLUMN subject_id INT REFERENCES subjects(id) ON DELETE CASCADE,
  ADD COLUMN month SMALLINT CHECK (month BETWEEN 1 AND 12);
UPDATE topics t
SET subject_id = v.subject_id,
    month = (v.first - 1 + v.place * v.months / v.chapters) % 12 + 1,
    content = concat_ws(': ', nullif(v.name, ''), t.content),
    sort_order = v.place * 1000 + t.sort_order
FROM (
  SELECT c.id, c.subject_id, c.name,
         (row_number() OVER (PARTITION BY c.subject_id ORDER BY c.sort_order, c.id) - 1)::int AS place,
         (count(*) OVER (PARTITION BY c.subject_id))::int AS chapters,
         extract(month FROM y.start_date)::int AS first,
         least(12, (extract(year FROM age(y.end_date, y.start_date)) * 12 + extract(month FROM age(y.end_date, y.start_date)))::int + 1) AS months
  FROM chapters c JOIN subjects s ON s.id = c.subject_id JOIN academic_years y ON y.id = s.academic_year_id
) v
WHERE v.id = t.chapter_id;
ALTER TABLE topics ALTER COLUMN subject_id SET NOT NULL, ALTER COLUMN month SET NOT NULL, DROP COLUMN chapter_id;
CREATE INDEX topics_plan ON topics (subject_id, month, sort_order);
DROP TABLE chapters;
