const { z } = require('zod');

// What the web app makes its colours from (its src/theme/look.js): one colour, how strong it shows, and whether letters and
// lines are darker for weak eyes. The app works out every other colour, so any colour stays readable.
const DEFAULT_LOOK = { color: '#0B4A8F', tone: 'clear', strong: false };
const lookSchema = z.strictObject({
  color: z
    .string()
    .regex(/^#[0-9a-f]{6}$/i)
    .transform((c) => c.toUpperCase()),
  tone: z.enum(['soft', 'clear', 'bright']),
  strong: z.boolean(),
});

module.exports = { DEFAULT_LOOK, lookSchema };
