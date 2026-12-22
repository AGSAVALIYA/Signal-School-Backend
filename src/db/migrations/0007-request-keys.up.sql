-- One row per "save" of the web app that must happen only once, however often it is sent: on a bad network the answer gets
-- lost and the office presses the button again, which used to add the same children a second time. Rows live for a week.
CREATE TABLE request_keys (
  school_id INT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (school_id, key)
);
CREATE INDEX ON request_keys (created_at);
