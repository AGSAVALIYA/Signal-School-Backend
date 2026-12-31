-- The points on which a teacher's month is judged, each with stars and a remark of its own: { "syllabus": { "rating": 4, "remark": "…" }, … }.
-- Which points there are stands in src/modules/teacher-work/points.js. Never shown to the teacher.
ALTER TABLE teacher_reviews ADD COLUMN points JSONB NOT NULL DEFAULT '{}';
