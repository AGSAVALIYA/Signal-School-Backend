-- Attendance of the staff, from the machine at the door (docs/architecture.md, "Attendance machines"). Kept apart from the children's.
-- A machine that is removed stays here with `removed_at`, so that the attendance that came from it is not lost.
CREATE TABLE staff_machines (
  id SERIAL PRIMARY KEY,
  school_id INT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  serial TEXT NOT NULL,
  stamp TEXT NOT NULL DEFAULT '0',            -- how far it has sent its punches, in its own words
  fetch_all BOOLEAN NOT NULL DEFAULT true,    -- ask for everybody and all old punches the next time it calls
  commands JSONB NOT NULL DEFAULT '[]',       -- what it still has to be asked, one each time it calls
  problem TEXT,                               -- the last thing it said that was not understood
  last_seen_at TIMESTAMPTZ,
  removed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- All it says when it calls is its serial number, so that can belong to one school only.
CREATE UNIQUE INDEX staff_machines_serial ON staff_machines (serial) WHERE removed_at IS NULL;
CREATE INDEX staff_machines_school ON staff_machines (school_id);

-- Everybody the machine knows, by their number there, and who of the staff that is.
CREATE TABLE machine_people (
  id SERIAL PRIMARY KEY,
  school_id INT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  machine_id INT NOT NULL REFERENCES staff_machines(id) ON DELETE CASCADE,
  number TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  user_id INT REFERENCES users(id) ON DELETE SET NULL,
  ignored BOOLEAN NOT NULL DEFAULT false,     -- not one of the staff: a visitor, a card for trying it out
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (machine_id, number)
);
CREATE INDEX machine_people_school ON machine_people (school_id, user_id);

-- `at` is what the clock of the machine showed, without a timezone: it stands in the school. A punch that is sent again is the same one.
CREATE TABLE machine_punches (
  machine_id INT NOT NULL REFERENCES staff_machines(id) ON DELETE CASCADE,
  number TEXT NOT NULL,
  at TIMESTAMP NOT NULL,
  PRIMARY KEY (machine_id, number, at)
);
CREATE INDEX machine_punches_at ON machine_punches (machine_id, at);
