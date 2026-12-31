// What load-school.js and add-to-school.js have in common: files that somebody wrote by hand or with a program, checked
// completely, with every mistake explained in plain words.
const { z } = require('zod');
const { cleanDeep } = require('../../src/utils/text');

const SHOWN = 30; // so many mistakes are listed at once

const list = (x) => (Array.isArray(x) ? x : []);
const key = (name) => String(name).trim().replace(/\s+/g, ' ').toLowerCase();
const quote = (x) => JSON.stringify(x);

const text = (max) => z.string().trim().min(1).max(max);
const whole = (from, to) =>
  z.unknown().refine((v) => Number.isInteger(v) && v >= from && v <= to, {
    error: ({ input }) => (input === undefined ? 'is missing' : `must be a whole number from ${from} to ${to}, not ${quote(input)}`),
  });
const oneOf = (names, what) =>
  text(100).refine((v) => names.includes(v), { error: (i) => `is ${quote(i.input)}, which is not one of the ${what}: ${names.join(', ')}` });
const formatIs = (format) => z.literal(format, { error: `must be "${format}": is this the right file?` });
// A list of things with names, in which no name is there twice.
const named = (item, least = 0, field = 'name') =>
  z
    .array(item)
    .min(least)
    .refine((all) => new Set(all.map((x) => key(x[field]))).size === all.length, {
      error: ({ input }) => {
        const twice = input.find((x, i) => input.findIndex((y) => key(y[field]) === key(x[field])) !== i);
        return `has ${quote(twice[field])} more than once`;
      },
    });

// What is wrong with a value, when the schema has no words of its own for it.
function explain({ code, input, origin, maximum, keys, values }) {
  if (code === 'unrecognized_keys') return `has ${keys.map(quote).join(', ')}, which this script does not know`;
  if (input === undefined || input === null) return 'is missing';
  if (code === 'too_small') return 'is empty';
  if (code === 'too_big' && origin === 'string') return `is longer than ${maximum} characters (${input.length})`;
  if (code === 'invalid_value') return `must be one of ${values.join(', ')}, not ${quote(input)}`;
  return 'is not written the right way';
}

// Where it is, in words: School "Signal Shala", child "Asha" (no. 3): "age"
const THINGS = {
  schools: 'school',
  children: 'child',
  levels: 'level',
  months: 'month',
  topics: 'topic',
  staff: 'person',
  books: 'book',
  contents: 'contents line',
};
function placeOf(raw, path) {
  const words = [];
  let at = raw;
  let thing;
  let field;
  for (const [i, k] of path.entries()) {
    at = at?.[k];
    field = undefined;
    if (typeof k === 'number') {
      const name = at?.name ?? at?.title;
      if (thing === 'month') words.push(`month ${at?.month ?? '?'}`);
      else if (!name?.trim?.()) words.push(`${thing} no. ${k + 1}`);
      else words.push(`${thing} ${quote(name)}${thing === 'child' ? ` (no. ${k + 1})` : ''}`);
    } else if (i === 1 && path[0] === 'plans') {
      words.push(`plan ${quote(k)}`);
      thing = 'subject';
    } else {
      field = k;
      thing = THINGS[k] ?? 'line';
    }
  }
  const place = words.join(', ');
  return [place && place[0].toUpperCase() + place.slice(1), field && quote(field)].filter(Boolean).join(': ') || 'The file';
}

function refuse(mistakes) {
  const rest = mistakes.length - SHOWN;
  throw new Error(
    [`The file cannot be loaded (${mistakes.length} ${mistakes.length === 1 ? 'mistake' : 'mistakes'}). Nothing was changed.`]
      .concat(
        mistakes.slice(0, SHOWN).map((x) => `  - ${x}`),
        rest > 0 ? `  … and ${rest} more` : [],
      )
      .join('\n'),
  );
}

// The checked data of a file, or an error with every mistake in it. `schemaFor(raw)` gives the schema.
function readFile(content, schemaFor, { empty }) {
  let raw;
  try {
    raw = cleanDeep(JSON.parse(content.replace(/^\uFEFF/, '')));
  } catch (e) {
    throw new Error(content.trim() ? `This is not a data file: ${e.message}` : empty, { cause: e });
  }
  const { data, error } = schemaFor(raw).safeParse(raw, { error: explain });
  // The first thing that is wrong with a value is enough.
  if (error) refuse([...new Map(error.issues.map((i) => [i.path.join('.'), `${placeOf(raw, i.path)} ${i.message}`]).reverse()).values()].reverse());
  return data;
}

module.exports = { list, key, quote, text, whole, oneOf, named, formatIs, refuse, readFile };
