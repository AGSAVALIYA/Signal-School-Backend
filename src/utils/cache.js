// Response cache, in this process: the few answers that everybody asks for all morning (dashboard, class list, …) as ready
// JSON. Entries are keyed by a per-school version that every successful write in that school increments, so a saved
// attendance sheet or new child shows up on the next read. CACHE_TTL (seconds) bounds anything else that can go stale (the
// date changing, a teacher renaming themself in another school). One process serves the whole API, so nothing is shared.
const env = require('../config/env');
const { todayIn } = require('./dates');
const { language } = require('./language');

const MOST = 500; // answers; the oldest are dropped first
const answers = new Map();
const versions = new Map();
const known = (key) => {
  const hit = answers.get(key);
  if (hit && hit.exp >= Date.now()) return hit.text;
  answers.delete(key);
  return null;
};

// Called after every successful write in a school: makes all its cached responses obsolete.
const bump = (schoolId) => versions.set(schoolId, (versions.get(schoolId) || 0) + 1);

// Route middleware (after yearScope): answers from the cache for this school, year, school-local date, language and route, or
// lets the handler run and stores its JSON. `perUser` for answers that depend on who asks.
const cacheResponse =
  (name, { perUser = false } = {}) =>
  (req, res, next) => {
    if (!env.CACHE_TTL) return next();
    const { id, timezone } = req.school;
    const key = [id, versions.get(id) || 0, req.year?.id ?? '-', todayIn(timezone), name, language(), req.originalUrl, perUser ? req.user.id : '-'].join(':');
    const hit = known(key);
    if (hit) return res.set('X-Cache', 'HIT').type('json').send(hit);
    const json = res.json.bind(res);
    res.json = (body) => {
      if (res.statusCode === 200) {
        if (answers.size >= MOST) answers.delete(answers.keys().next().value);
        answers.set(key, { text: JSON.stringify(body), exp: Date.now() + env.CACHE_TTL * 1000 });
      }
      res.set('X-Cache', 'MISS');
      return json(body);
    };
    next();
  };

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

// Middleware (after schoolScope): a successful write invalidates the school's cache before the response leaves, so the
// client's refetch right after a save can never see the old answer.
function invalidateOnWrite(req, res, next) {
  if (SAFE.has(req.method)) return next();
  const end = res.end.bind(res);
  res.end = (...args) => {
    if (res.statusCode < 400) bump(req.school.id);
    return end(...args);
  };
  next();
}

// Drops every cached response (tests).
function clear() {
  answers.clear();
  versions.clear();
}

module.exports = { cacheResponse, invalidateOnWrite, bump, clear };
