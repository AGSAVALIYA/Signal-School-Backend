ALTER TABLE users DROP COLUMN look;
ALTER TABLE schools ADD COLUMN theme TEXT NOT NULL DEFAULT 'signal';
UPDATE schools SET theme = CASE
  WHEN (look ->> 'strong')::boolean THEN 'clear'
  WHEN look ->> 'color' = '#22684D' THEN 'chalkboard'
  WHEN look ->> 'color' = '#1D4ED8' THEN 'notebook'
  WHEN look ->> 'color' = '#B23A0B' THEN 'marigold'
  WHEN look ->> 'color' = '#0B5F72' THEN 'classic'
  ELSE 'signal' END;
ALTER TABLE schools DROP COLUMN look;
