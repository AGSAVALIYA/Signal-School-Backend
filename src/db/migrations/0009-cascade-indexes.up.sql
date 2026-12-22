-- Discarding a prepared academic year deletes its enrollments, classes, subjects and topics. For every one of these rows
-- Postgres looks for rows that point to it; without an index it read the whole table each time (2.8 s for 1,200 children,
-- more with every year of diary notes). Most of these links are empty, so the indexes hold only the filled ones.
CREATE INDEX enrollments_previous ON enrollments (previous_enrollment_id) WHERE previous_enrollment_id IS NOT NULL;
CREATE INDEX daily_logs_enrollment ON daily_logs (enrollment_id);
CREATE INDEX activity_members_enrollment ON activity_members (enrollment_id);
CREATE INDEX class_sections_copied_from ON class_sections (copied_from_id) WHERE copied_from_id IS NOT NULL;
CREATE INDEX subjects_copied_from ON subjects (copied_from_id) WHERE copied_from_id IS NOT NULL;
CREATE INDEX chapters_copied_from ON chapters (copied_from_id) WHERE copied_from_id IS NOT NULL;
CREATE INDEX topics_copied_from ON topics (copied_from_id) WHERE copied_from_id IS NOT NULL;
CREATE INDEX teacher_assignments_subject ON teacher_assignments (subject_id) WHERE subject_id IS NOT NULL;
