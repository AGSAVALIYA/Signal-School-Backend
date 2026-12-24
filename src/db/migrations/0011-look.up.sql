-- The six ready-made looks become a colour that the school chooses itself (src/modules/schools/look.js). Everyone may also
-- have an own look; without one (NULL) the school's look applies.
ALTER TABLE schools ADD COLUMN look JSONB NOT NULL DEFAULT '{"color": "#0B4A8F", "tone": "clear", "strong": false}';
UPDATE schools SET look = look || (CASE theme
  WHEN 'chalkboard' THEN '{"color": "#22684D"}'
  WHEN 'notebook' THEN '{"color": "#1D4ED8", "tone": "bright"}'
  WHEN 'marigold' THEN '{"color": "#B23A0B"}'
  WHEN 'classic' THEN '{"color": "#0B5F72"}'
  WHEN 'clear' THEN '{"strong": true}'
  ELSE '{}' END)::jsonb;
ALTER TABLE schools DROP COLUMN theme;
ALTER TABLE users ADD COLUMN look JSONB;
