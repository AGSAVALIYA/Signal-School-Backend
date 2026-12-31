const { QueryTypes } = require('sequelize');
const m = require('../../db/models');
const xlsx = require('../../utils/xlsx');
const storage = require('../../utils/storage');
const { addDays, todayIn, weekday } = require('../../utils/dates');
const { safeName } = require('../../utils/http');
const { sounds } = require('../../utils/names');
const { rolesOf, withPermissions } = require('../roles/roles.service');

const q = (sql, replacements) => m.sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
// The punches of people who are linked to somebody of the staff, also from machines that were removed since.
const PUNCHES = `machine_people mp JOIN machine_punches p ON p.machine_id = mp.machine_id AND p.number = mp.number`;

const TWICE = 2 * 60; // seconds: a finger that was held on twice
const secondsOf = (time) => time.split(':').reduce((all, part) => all * 60 + Number(part), 0);

// The times of one day, "09:58:11" in order: the first is the way in, the last the way out, the others lie between.
function dayOf(times) {
  const kept = [];
  let last = -Infinity;
  for (const time of times) {
    if (secondsOf(time) - last > TWICE) kept.push(time);
    last = secondsOf(time);
  }
  const [first, ...later] = kept;
  const out = later.pop() ?? null;
  const short = (time) => time && time.slice(0, 5);
  return { in: short(first), out: short(out), between: later.map(short), minutes: out ? Math.round((secondsOf(out) - secondsOf(first)) / 60) : null };
}

// When the staff came and went, from … to. A day without a punch is `absent` only when that can be known: the school was open, the machine
// worked (somebody used it), and the person had used it before.
async function register(req, frame, userId) {
  const { from, to, days } = frame;
  const r = { s: req.school.id, from, end: addDays(to, 1), to, u: userId ?? null };
  const [people, punches, used, holidays, roles] = await Promise.all([
    q(
      `SELECT u.id AS "userId", u.name, u.photo_key AS "photoKey", u.status, us.role, us.staff_role_id AS "staffRoleId", l.linked, l.since
       FROM user_schools us JOIN users u ON u.id = us.user_id
       CROSS JOIN LATERAL (SELECT count(mp.id) > 0 AS linked, to_char(min(f.at), 'YYYY-MM-DD') AS since FROM machine_people mp
         LEFT JOIN LATERAL (SELECT p.at FROM machine_punches p WHERE p.machine_id = mp.machine_id AND p.number = mp.number ORDER BY p.at LIMIT 1) f ON true
         WHERE mp.school_id = :s AND mp.user_id = u.id) l
       WHERE us.school_id = :s ${userId ? 'AND u.id = :u' : ''} ORDER BY u.name, u.id`,
      r,
    ),
    q(
      `SELECT mp.user_id AS "userId", to_char(p.at, 'YYYY-MM-DD') AS date, array_agg(DISTINCT to_char(p.at, 'HH24:MI:SS')) AS times
       FROM ${PUNCHES} WHERE mp.school_id = :s AND mp.user_id ${userId ? '= :u' : 'IS NOT NULL'} AND p.at >= :from AND p.at < :end GROUP BY 1, 2`,
      r,
    ),
    q(
      `SELECT DISTINCT to_char(p.at, 'YYYY-MM-DD') AS date FROM staff_machines sm JOIN machine_punches p ON p.machine_id = sm.id
       WHERE sm.school_id = :s AND p.at >= :from AND p.at < :end`,
      r,
    ),
    q(`SELECT date, name, type FROM holidays WHERE school_id = :s AND date BETWEEN :from AND :to`, r),
    rolesOf(req.school.organizationId),
  ]);
  const holiday = new Map(holidays.map((h) => [h.date, h]));
  const worked = new Set(used.map((d) => d.date));
  const today = todayIn(req.school.timezone);
  const list = days.map((date) => ({
    date,
    off: holiday.get(date)?.type === 'holiday' || req.school.weeklyOffs.includes(weekday(date)),
    holiday: holiday.get(date)?.name ?? null,
    known: worked.has(date),
  }));
  const came = new Map();
  for (const p of punches) came.set(`${p.userId}|${p.date}`, dayOf(p.times.sort()));
  const active = people.filter((p) => p.status === 'active' || days.some((d) => came.has(`${p.userId}|${d}`)));
  const staff = withPermissions(await storage.withThumbs(active), roles).map(({ permissions: _p, staffRoleId: _s, status: _t, ...person }) => {
    const totals = { came: 0, absent: 0, minutes: 0 };
    const row = {};
    for (const { date, off, known } of list) {
      const day = came.get(`${person.userId}|${date}`);
      if (day) {
        row[date] = day;
        totals.came += 1;
        totals.minutes += day.minutes ?? 0;
      } else if (!off && known && date <= today && person.since && date >= person.since) {
        row[date] = { absent: true };
        totals.absent += 1;
      }
    }
    return { ...person, days: row, totals };
  });
  return { month: frame.month, from, to, today, days: list, staff };
}

// The machines, and whether each one works. `since`: the first day of which there is anything; `open`: people nobody has linked yet.
async function machines(req) {
  const s = req.school.id;
  const [rows, [state]] = await Promise.all([
    q(
      `SELECT sm.id, sm.name, sm.serial, sm.last_seen_at AS "lastSeenAt", sm.problem, sm.fetch_all OR jsonb_array_length(sm.commands) > 0 AS fetching,
              sm.last_seen_at IS NOT NULL AND sm.last_seen_at > now() - interval '3 minutes' AS connected,
              (SELECT count(*) FROM machine_people mp WHERE mp.machine_id = sm.id)::int AS people,
              (SELECT count(*) FROM machine_punches p WHERE p.machine_id = sm.id)::int AS punches,
              to_char(l.at, 'YYYY-MM-DD"T"HH24:MI') AS "lastPunchAt", coalesce(l.at > (now() AT TIME ZONE :zone) + interval '5 minutes', false) AS "clockAhead"
       FROM staff_machines sm LEFT JOIN LATERAL (SELECT max(p.at) AS at FROM machine_punches p WHERE p.machine_id = sm.id) l ON true
       WHERE sm.school_id = :s AND sm.removed_at IS NULL ORDER BY sm.name, sm.id`,
      { s, zone: req.school.timezone },
    ),
    q(
      `SELECT (SELECT to_char(min(f.at), 'YYYY-MM-DD') FROM staff_machines sm CROSS JOIN LATERAL (SELECT min(p.at) AS at FROM machine_punches p WHERE p.machine_id = sm.id) f
                WHERE sm.school_id = :s) AS since,
              (SELECT count(*) FROM machine_people mp JOIN staff_machines sm ON sm.id = mp.machine_id
                WHERE mp.school_id = :s AND sm.removed_at IS NULL AND mp.user_id IS NULL AND NOT mp.ignored)::int AS open`,
      { s },
    ),
  ]);
  return { data: rows, meta: state };
}

const SHOW = { open: 'AND mp.user_id IS NULL AND NOT mp.ignored', linked: 'AND mp.user_id IS NOT NULL', ignored: 'AND mp.ignored' };

// Everybody the machines know, with who that probably is: the only one of the staff with the same name, or else whose name sounds like it.
async function people(req, { show, limit, offset }) {
  const r = { s: req.school.id, limit, offset };
  const from = `FROM machine_people mp JOIN staff_machines sm ON sm.id = mp.machine_id LEFT JOIN users u ON u.id = mp.user_id
    WHERE mp.school_id = :s AND sm.removed_at IS NULL ${SHOW[show] ?? ''}`;
  const [rows, [{ total }], staff] = await Promise.all([
    q(
      `SELECT mp.id, mp.number, mp.name, mp.ignored, mp.machine_id AS "machineId", sm.name AS machine, mp.user_id AS "userId", u.name AS "userName",
              (SELECT to_char(max(p.at), 'YYYY-MM-DD"T"HH24:MI') FROM machine_punches p WHERE p.machine_id = mp.machine_id AND p.number = mp.number) AS "lastPunchAt"
       ${from} ORDER BY mp.name = '', lower(mp.name), length(mp.number), mp.number, mp.id LIMIT :limit OFFSET :offset`,
      r,
    ),
    q(`SELECT count(*)::int AS total ${from}`, r),
    q(
      `SELECT u.id, u.name, ARRAY(SELECT machine_id FROM machine_people WHERE user_id = u.id AND school_id = :s) AS machines
       FROM users u JOIN user_schools us ON us.user_id = u.id WHERE us.school_id = :s AND u.status = 'active'`,
      r,
    ),
  ]);
  const suggest = (p) => {
    if (p.userId || p.ignored || !p.name) return null;
    const same = sounds(p.name);
    const alike = staff.filter((u) => !u.machines.includes(p.machineId) && same(u.name));
    const equal = alike.filter((u) => u.name.trim().toLowerCase() === p.name.toLowerCase());
    const found = equal.length ? equal : alike;
    return found.length === 1 ? { id: found[0].id, name: found[0].name } : null;
  };
  const data = rows.map((p) => ({ ...p, suggestion: suggest(p) }));
  // Two people of the machine whose names both sound like the same teacher: somebody has to look.
  const times = new Map();
  for (const { suggestion, machineId } of data)
    if (suggestion) times.set(`${machineId}|${suggestion.id}`, (times.get(`${machineId}|${suggestion.id}`) ?? 0) + 1);
  for (const p of data) if (p.suggestion && times.get(`${p.machineId}|${p.suggestion.id}`) > 1) p.suggestion = null;
  return { data, meta: { total } };
}

// ---- Excel ----
const spent = (minutes) => (minutes === null || minutes === undefined ? null : `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`);

function file(data) {
  const { days, staff, from, to } = data;
  const shown = staff.filter((p) => p.linked);
  const every = shown.flatMap((p) =>
    days
      .filter((d) => p.days[d.date])
      .map(({ date }) => {
        const day = p.days[date];
        return [date, p.name, ...(day.absent ? ['Absent', null, null, null] : [day.in, day.between.join(', '), day.out, spent(day.minutes)])];
      }),
  );
  const all = {
    name: 'All days',
    filter: true,
    red: 'Absent',
    columns: [
      ['Date', 12],
      ['Name', 30],
      ['In', 9],
      ['In between', 30],
      ['Out', 9],
      ['Hours', 9],
    ],
    rows: every,
  };
  const oneMonth = from.slice(0, 7) === to.slice(0, 7);
  const cell = (day, off) => (!day ? (off ? 'H' : '') : day.absent ? 'A' : [day.in, day.out].filter(Boolean).join(' - '));
  const sheet = {
    name: 'Register',
    still: 1,
    red: 'A',
    columns: [['Name', 28], ...days.map((d) => [oneMonth ? Number(d.date.slice(8)) : d.date, 13]), ['Days', 7], ['Absent', 8], ['Hours', 9]],
    rows: shown.map((p) => [p.name, ...days.map((d) => cell(p.days[d.date], d.off)), p.totals.came, p.totals.absent, spent(p.totals.minutes)]),
  };
  const name = data.month ?? (from === to ? from : `${from}-to-${to}`);
  return xlsx(days.length > 1 ? [sheet, all] : [all]).then((body) => ({ name: safeName(`staff-attendance-${name}.xlsx`), body }));
}

module.exports = { register, machines, people, file, dayOf };
