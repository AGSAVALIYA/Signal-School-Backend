-- Who the guardian is was typed by hand, in any language. It is now one of a fixed list, so that every teacher reads it in
-- their own language ("Call father"). Known words are kept, everything else becomes "other".
UPDATE students
SET guardian_relation = CASE
  WHEN lower(btrim(guardian_relation)) IN ('father', 'papa', 'dad', 'वडील', 'बाबा', 'पिता', 'पिताजी', 'पापा', 'પિતા', 'પપ્પા') THEN 'father'
  WHEN lower(btrim(guardian_relation)) IN ('mother', 'mummy', 'mom', 'आई', 'माँ', 'मां', 'माता', 'मम्मी', 'માતા', 'મમ્મી') THEN 'mother'
  WHEN lower(btrim(guardian_relation)) IN ('grandfather', 'आजोबा', 'दादा', 'नाना', 'દાદા', 'નાના') THEN 'grandfather'
  WHEN lower(btrim(guardian_relation)) IN ('grandmother', 'आजी', 'दादी', 'नानी', 'દાદી', 'નાની') THEN 'grandmother'
  WHEN lower(btrim(guardian_relation)) IN ('uncle', 'मामा', 'काका', 'चाचा', 'મામા', 'કાકા') THEN 'uncle'
  WHEN lower(btrim(guardian_relation)) IN ('aunt', 'मावशी', 'काकू', 'आत्या', 'मौसी', 'चाची', 'बुआ', 'માસી', 'કાકી', 'ફોઈ') THEN 'aunt'
  WHEN lower(btrim(guardian_relation)) IN ('brother', 'sister', 'sibling', 'भाऊ', 'बहीण', 'भाई', 'बहन', 'ભાઈ', 'બહેન') THEN 'sibling'
  ELSE 'other'
END
WHERE btrim(guardian_relation) <> '';
UPDATE students SET guardian_relation = NULL WHERE btrim(guardian_relation) = '';
ALTER TABLE students ADD CONSTRAINT students_guardian_relation_check
  CHECK (guardian_relation IN ('father', 'mother', 'grandfather', 'grandmother', 'uncle', 'aunt', 'sibling', 'other'));
