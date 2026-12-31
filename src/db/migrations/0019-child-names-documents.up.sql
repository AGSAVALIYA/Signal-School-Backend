-- The name of a child in other languages, { "mr": "…", "hi": "…", "gu": "…", "en": "…" }; where one is missing, `name` is shown.
ALTER TABLE students ADD COLUMN name_translations JSONB NOT NULL DEFAULT '{}';

-- Papers of a child: Aadhaar card, birth certificate, … Photos or PDFs in the storage of the app.
CREATE TABLE student_documents (
  id SERIAL PRIMARY KEY,
  school_id INT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  student_id INT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  title TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('photo', 'pdf')),
  name TEXT NOT NULL,
  key TEXT NOT NULL UNIQUE,
  created_by INT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX student_documents_student ON student_documents (student_id);
