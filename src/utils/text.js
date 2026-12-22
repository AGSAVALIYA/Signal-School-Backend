// Postgres refuses a NUL character and half an emoji (a phone keyboard or a length limit can cut one in two), and one such
// character would refuse a whole class's attendance. Both are dropped from everything that comes in.
const cleanText = (s) => s.replaceAll('\u0000', '').toWellFormed();

const cleanDeep = (v) => {
  if (typeof v === 'string') return cleanText(v);
  if (Array.isArray(v)) return v.map(cleanDeep);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cleanDeep(x)]));
  return v;
};

module.exports = { cleanText, cleanDeep };
