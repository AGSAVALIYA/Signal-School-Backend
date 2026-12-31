-- What teachers fill in on the printed card of the school (गुणपत्रिका) for a child in a year. The two cards are in the web app
-- (features/cards); `answers` holds { "<place on the card>": value }, see src/modules/marks/forms.js. Attendance, weight and height
-- on the card come from their own tables.
CREATE TABLE report_forms (
  id SERIAL PRIMARY KEY,
  school_id INT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  academic_year_id INT NOT NULL REFERENCES academic_years(id) ON DELETE CASCADE,
  enrollment_id INT NOT NULL UNIQUE REFERENCES enrollments(id) ON DELETE CASCADE,
  answers JSONB NOT NULL DEFAULT '{}',
  updated_by INT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX report_forms_year ON report_forms (school_id, academic_year_id);
