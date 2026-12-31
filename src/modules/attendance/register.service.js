const { QueryTypes } = require('sequelize');
const m = require('../../db/models');
const xlsx = require('../../utils/xlsx');
const { badRequest } = require('../../utils/errors');
const { addDays, daysInMonth, weekday } = require('../../utils/dates');
const { countedDays } = require('../../utils/enrollment');
const { safeName } = require('../../utils/http');
const { childName } = require('../../utils/language');

const q = (sql, replacements) => m.sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
const PRESENT = ['P', 'LATE'];
const LONGEST = 366; // days of one register: a whole academic year
const GRID = 31; // days beside each other for a whole school; a longer time gets totals only

// The time somebody asks for: a month, or any days from … to.
function frameOf({ month, from, to }) {
  const [first, last] = month ? [daysInMonth(month)[0], daysInMonth(month).at(-1)] : [from, to];
  if (!first || !last) throw badRequest('VALIDATION', { fields: { from: 'REQUIRED' } });
  if (last < first) throw badRequest('VALIDATION', { fields: { to: 'BEFORE_START' } });
  const days = [];
  for (let d = first; d <= last && days.length <= LONGEST; d = addDays(d, 1)) days.push(d);
  if (days.length > LONGEST) throw badRequest('VALIDATION', { fields: { to: 'TOO_LONG' } });
  return { month: month ?? null, from: first, to: last, days };
}

const percentOf = (present, marked) => (marked ? Math.round((100 * present) / marked) : null);

// Children × days with totals for one or several classes; holidays and weekly offs are left out of the totals. The marks come
// as one object per child: a class and month is about 1,000 of them, a large school 35,000, too many to be a row each.
async function registers(req, sections, frame) {
  const { from, to, days } = frame;
  const r = { s: req.school.id, ids: sections.map((s) => s.id), from, to };
  const [children, marks, holidays] = await Promise.all([
    q(
      `SELECT e.class_section_id AS "sectionId", e.student_id AS "studentId", e.roll_number AS "rollNumber", ${childName('s')} AS name, s.gr_number AS "grNumber"
       FROM enrollments e JOIN students s ON s.id = e.student_id
       WHERE e.class_section_id IN (:ids) AND e.school_id = :s
         AND (e.enrolled_on IS NULL OR e.enrolled_on <= :to) AND (e.exited_on IS NULL OR e.exited_on >= :from)
       ORDER BY e.roll_number NULLS LAST, s.name, s.id`,
      r,
    ),
    q(
      `SELECT class_section_id AS "sectionId", student_id AS "studentId", json_object_agg(date, status) AS statuses FROM attendance
       WHERE class_section_id IN (:ids) AND school_id = :s AND date BETWEEN :from AND :to GROUP BY 1, 2`,
      r,
    ),
    q(`SELECT date, name, type FROM holidays WHERE school_id = :s AND date BETWEEN :from AND :to`, r),
  ]);
  const holiday = new Map(holidays.map((h) => [h.date, h]));
  const list = days.map((date) => ({
    date,
    off: holiday.get(date)?.type === 'holiday' || req.school.weeklyOffs.includes(weekday(date)),
    holiday: holiday.get(date)?.name ?? null,
  }));
  const off = new Set(list.filter((d) => d.off).map((d) => d.date));

  const bySection = new Map(
    sections.map((s) => [s.id, { section: { id: s.id, name: s.name }, students: [], dayTotals: Object.fromEntries(days.map((d) => [d, 0])) }]),
  );
  const row = new Map();
  for (const { sectionId, ...child } of children) {
    const line = { ...child, statuses: {}, totals: { present: 0, absent: 0, leave: 0, late: 0 } };
    row.set(`${sectionId}|${child.studentId}`, line);
    bySection.get(sectionId).students.push(line);
  }
  for (const { sectionId, studentId, statuses } of marks) {
    const line = row.get(`${sectionId}|${studentId}`);
    if (!line) continue; // moved to another class: the mark counts there
    line.statuses = statuses;
    const { dayTotals } = bySection.get(sectionId);
    for (const [date, status] of Object.entries(statuses)) {
      const came = PRESENT.includes(status);
      if (came) dayTotals[date] += 1;
      if (off.has(date)) continue;
      if (came) line.totals.present += 1;
      if (status === 'A') line.totals.absent += 1;
      if (status === 'L') line.totals.leave += 1;
      if (status === 'LATE') line.totals.late += 1;
    }
  }
  for (const { totals } of row.values()) totals.percent = percentOf(totals.present, totals.present + totals.absent + totals.leave);
  return sections.map((s) => ({ ...bySection.get(s.id), month: frame.month, from, to, days: list }));
}

// Every class of a year in one line each: how often its children came in that time.
async function overview(req, year, { month, from, to }) {
  const sections = await q(
    `SELECT cs.id, cs.name, count(x.id)::int AS days, coalesce(sum(x.present_count + x.late_count), 0)::int AS present, coalesce(sum(x.late_count), 0)::int AS late,
            coalesce(sum(x.absent_count), 0)::int AS absent, coalesce(sum(x.leave_count), 0)::int AS leave,
            (SELECT count(*) FROM enrollments e WHERE e.class_section_id = cs.id
               AND (e.enrolled_on IS NULL OR e.enrolled_on <= :to) AND (e.exited_on IS NULL OR e.exited_on >= :from))::int AS children
     FROM class_sections cs JOIN grades g ON g.id = cs.grade_id
     LEFT JOIN attendance_sessions x ON x.class_section_id = cs.id AND x.date IN (${countedDays})
     WHERE cs.school_id = :s AND cs.academic_year_id = :y
     GROUP BY cs.id, g.sort_order ORDER BY g.sort_order, cs.sort_order, cs.name`,
    { s: req.school.id, y: year.id, from, to },
  );
  return { month, from, to, sections: sections.map((s) => ({ ...s, percent: percentOf(s.present, s.present + s.absent + s.leave) })) };
}

// The same per child, for the Excel file of the whole school.
const childTotals = (req, year, { from, to }) =>
  q(
    `WITH counts AS (
       SELECT class_section_id, student_id, count(*) FILTER (WHERE status IN ('P', 'LATE'))::int AS present, count(*) FILTER (WHERE status = 'LATE')::int AS late,
              count(*) FILTER (WHERE status = 'A')::int AS absent, count(*) FILTER (WHERE status = 'L')::int AS leave
       FROM attendance WHERE school_id = :s AND academic_year_id = :y AND date = ANY (ARRAY(${countedDays})) GROUP BY 1, 2
     )
     SELECT cs.name AS section, e.roll_number AS "rollNumber", st.gr_number AS "grNumber", ${childName('st')} AS name, coalesce(c.present, 0) AS present, coalesce(c.late, 0) AS late,
            coalesce(c.absent, 0) AS absent, coalesce(c.leave, 0) AS leave
     FROM enrollments e JOIN students st ON st.id = e.student_id JOIN class_sections cs ON cs.id = e.class_section_id JOIN grades g ON g.id = cs.grade_id
     LEFT JOIN counts c ON c.student_id = e.student_id AND c.class_section_id = e.class_section_id
     WHERE e.school_id = :s AND e.academic_year_id = :y AND (e.enrolled_on IS NULL OR e.enrolled_on <= :to) AND (e.exited_on IS NULL OR e.exited_on >= :from)
     ORDER BY g.sort_order, cs.sort_order, cs.name, e.roll_number NULLS LAST, st.name, st.id`,
    { s: req.school.id, y: year.id, from, to },
  );

// ---- Excel ----
const LETTER = { P: 'P', A: 'A', L: 'L', LATE: 'LT' };
const WORD = { P: 'Present', A: 'Absent', L: 'Leave', LATE: 'Late' };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const spoken = (iso) => `${Number(iso.slice(8))} ${MONTHS[Number(iso.slice(5, 7)) - 1]}`;

// The register of one class as a sheet: for one day a word per child, for a longer time a letter per child and day.
function registerSheet({ section, days, students, dayTotals }) {
  const child = (s) => [s.rollNumber, s.grNumber, s.name];
  if (days.length === 1) {
    const [{ date, off }] = days;
    return {
      name: section.name,
      landscape: false,
      columns: [
        ['Roll', 7],
        ['GR', 12],
        ['Name', 32],
        [spoken(date), 14],
      ],
      rows: students.map((s) => [...child(s), off ? 'Holiday' : (WORD[s.statuses[date]] ?? '')]),
      red: 'Absent',
    };
  }
  const oneMonth = days[0].date.slice(0, 7) === days.at(-1).date.slice(0, 7);
  return {
    name: section.name,
    still: 3,
    columns: [
      ['Roll', 6],
      ['GR', 11],
      ['Name', 28],
      ...days.map((d) => [oneMonth ? Number(d.date.slice(8)) : spoken(d.date), oneMonth ? 4 : 7]),
      ...['P', 'A', 'L', '%'].map((x) => [x, 5]),
    ],
    rows: students.map((s) => [
      ...child(s),
      ...days.map((d) => (d.off ? 'H' : (LETTER[s.statuses[d.date]] ?? ''))),
      s.totals.present,
      s.totals.absent,
      s.totals.leave,
      s.totals.percent,
    ]),
    sum: ['', '', 'Present', ...days.map((d) => (d.off ? '' : dayTotals[d.date]))],
    red: 'A',
  };
}

const nameOf = ({ month, from, to }) => month ?? (from === to ? from : `${from}-to-${to}`);

async function sectionFile(req, section, frame) {
  const [data] = await registers(req, [section], frame);
  return { name: safeName(`attendance-${section.name}-${nameOf(frame)}.xlsx`), body: await xlsx([registerSheet(data)]) };
}

// The whole school: a sheet of all classes, one of all children, and (up to a month) the register of every class. One file after
// the other: five people who download it at the same moment wait hardly longer, and nobody else notices.
let last = Promise.resolve();
function schoolFile(...args) {
  const make = () => makeSchoolFile(...args);
  last = last.then(make, make);
  return last;
}

async function makeSchoolFile(req, year, frame) {
  const [{ sections }, children] = await Promise.all([overview(req, year, frame), childTotals(req, year, frame)]);
  const sheets = [
    {
      name: 'Classes',
      columns: [
        ['Class', 16],
        ['Children', 10],
        ['Days taken', 12],
        ['Present', 10],
        ['Late', 8],
        ['Absent', 10],
        ['Leave', 10],
        ['%', 8],
      ],
      rows: sections.map((s) => [s.name, s.children, s.days, s.present, s.late, s.absent, s.leave, s.percent]),
    },
    {
      name: 'Children',
      filter: true,
      columns: [
        ['Class', 14],
        ['Roll', 7],
        ['GR', 12],
        ['Name', 32],
        ['Present', 10],
        ['Late', 8],
        ['Absent', 10],
        ['Leave', 10],
        ['%', 8],
      ],
      rows: children.map((c) => [
        c.section,
        c.rollNumber,
        c.grNumber,
        c.name,
        c.present,
        c.late,
        c.absent,
        c.leave,
        percentOf(c.present, c.present + c.absent + c.leave),
      ]),
    },
  ];
  if (frame.days.length <= GRID && sections.length) sheets.push(...(await registers(req, sections, frame)).map(registerSheet));
  return { name: safeName(`attendance-${nameOf(frame)}.xlsx`), body: await xlsx(sheets) };
}

module.exports = { frameOf, registers, overview, sectionFile, schoolFile };
