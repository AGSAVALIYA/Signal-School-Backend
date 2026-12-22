const { z } = require('zod');

const ISO = /^\d{4}-\d{2}-\d{2}$/;

// A date that exists: 2026-02-31 matches the pattern but Postgres refuses it.
const isDate = (iso) => {
  const d = new Date(`${iso}T00:00:00Z`);
  return ISO.test(iso) && !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso;
};
// zod schemas for every date (YYYY-MM-DD) and month (YYYY-MM) the API accepts.
const zDate = z.string().refine(isDate, 'INVALID_DATE');
const zMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'INVALID_DATE');

// Calendar date (YYYY-MM-DD) "today" in the school's timezone, independent of server TZ.
// Formatters are costly to create, so one is kept per timezone (this runs on most requests).
const formatters = new Map();
const todayIn = (timeZone = 'Asia/Kolkata', now = new Date()) => {
  if (!formatters.has(timeZone)) formatters.set(timeZone, new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }));
  return formatters.get(timeZone).format(now);
};

const addDays = (iso, days) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

const daysInMonth = (month) => {
  const [y, m] = month.split('-').map(Number);
  const n = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return Array.from({ length: n }, (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`);
};

const weekday = (iso) => new Date(`${iso}T00:00:00Z`).getUTCDay();

module.exports = { isDate, zDate, zMonth, todayIn, addDays, daysInMonth, weekday };
