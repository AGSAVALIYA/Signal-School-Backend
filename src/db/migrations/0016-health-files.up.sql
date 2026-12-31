-- Photos and PDFs that belong to a health check-up: a prescription, a report of a laboratory, an eye test.
CREATE TABLE health_files (
  id SERIAL PRIMARY KEY,
  school_id INT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  health_check_id INT NOT NULL REFERENCES health_checks(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('photo', 'pdf')),
  name TEXT NOT NULL,
  key TEXT NOT NULL UNIQUE,
  created_by INT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX health_files_check ON health_files (health_check_id);
