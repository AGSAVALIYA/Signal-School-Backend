// Which academic year is the current one is decided by the dates, never by hand: a prepared year starts on its first day
// and the year before it closes. Called every few minutes (jobs.js) and after every change to a school's years.
const { QueryTypes } = require('sequelize');
const m = require('../../db/models');
const cache = require('../../utils/cache');
const { todayIn } = require('../../utils/dates');
const { conflict } = require('../../utils/errors');
const { giveRolls } = require('../../utils/rollNumbers');
const { applyPromotions, lockSchool, mapTarget } = require('./rollover.service');
const { childName } = require('../../utils/language');

// So long the results and the last attendance of a year that has just ended can still be entered.
const AFTER_WORK_DAYS = 30;

const select = (sql, replacements, transaction) => m.sequelize.query(sql, { replacements, transaction, type: QueryTypes.SELECT });
const run = (sql, replacements, transaction) => m.sequelize.query(sql, { replacements, transaction });

// The latest year that has begun. One without classes does not count while people work in another year, so a year entered
// by hand and not ready yet never empties everybody's screens. Before the first day of the very first year: that one.
function currentOf(years, today) {
  const begun = years.filter((y) => y.startDate <= today);
  const ready = (y, i) => y.classes || y.status === 'active' || !begun.slice(0, i).some((e) => e.classes);
  return begun.filter(ready).at(-1) ?? years[0];
}

async function settle(schoolId, transaction) {
  const school = await lockSchool(schoolId, transaction);
  const years = await select(
    `SELECT y.id, y.name, y.school_id AS "schoolId", y.start_date AS "startDate", y.end_date AS "endDate", y.status,
            EXISTS (SELECT 1 FROM class_sections c WHERE c.academic_year_id = y.id) AS classes
     FROM academic_years y WHERE y.school_id = :schoolId ORDER BY y.start_date`,
    { schoolId },
    transaction,
  );
  const current = currentOf(years, todayIn(school.timezone));
  if (!current) return { current: null };
  const before = years.filter((y) => y.startDate < current.startDate && y.status !== 'closed').map((y) => y.id);
  const after = years.filter((y) => y.startDate > current.startDate && y.status !== 'planned').map((y) => y.id);
  if (current.status === 'active' && !before.length && !after.length) return { current };

  const was = years.find((y) => y.status === 'active');
  const set = (values, id) => m.AcademicYear.update(values, { where: { id }, transaction });
  // The old one first: a school never has two active years, not even for a moment (unique index).
  if (before.length) {
    await set({ status: 'closed', closedAt: new Date(), unlockedUntil: null }, before);
    if (was && before.includes(was.id)) await set({ unlockedUntil: new Date(Date.now() + AFTER_WORK_DAYS * 86400000) }, was.id);
  }
  if (after.length) await set({ status: 'planned', closedAt: null, unlockedUntil: null }, after);
  if (current.status !== 'active') await set({ status: 'active', closedAt: null, unlockedUntil: null }, current.id);

  const placed = was && was.startDate < current.startDate ? await placeRest(was, current, transaction) : 0;
  const started = current.status !== 'active';
  if (started) await numberClasses(current, transaction);
  return { current, was, started, placed };
}

// The register of a new year needs roll numbers. Numbers that somebody has given already stay.
async function numberClasses(year, transaction) {
  const classes = await m.ClassSection.findAll({ where: { academicYearId: year.id }, attributes: ['id'], raw: true, transaction });
  await giveRolls(
    classes.map((c) => c.id),
    { transaction },
  );
}

// Applies it for one school and says which year is current now.
async function settleYears(schoolId) {
  const { current, was, started, placed } = await m.sequelize.transaction((transaction) => settle(schoolId, transaction));
  if (started) {
    cache.bump(schoolId);
    const after = { closed: was?.name, count: placed };
    await m.AuditLog.create({ schoolId, action: 'year.start', entityType: 'year', entityId: current.id, summary: current.name, after });
  }
  return current;
}

// Every school whose next year has begun and has classes.
async function settleDueYears() {
  const due = await select(
    `SELECT DISTINCT y.school_id AS id FROM academic_years y JOIN schools s ON s.id = y.school_id
     WHERE y.status = 'planned' AND y.start_date <= (now() AT TIME ZONE s.timezone)::date
       AND EXISTS (SELECT 1 FROM class_sections c WHERE c.academic_year_id = y.id)`,
  );
  for (const { id } of due) await settleYears(id);
}

// Classes of a year as targets for moving children, named like the class they were copied from ("Std 1 A" stays the
// partner of "Std 1 A", even if it was renamed).
async function classesOf(year, transaction) {
  return select(
    `SELECT c.id, CAST(c.id AS text) AS key, c.grade_id AS "gradeId", c.name, coalesce(o.name, c.name) AS "oldName", c.copied_from_id AS "copiedFromId"
     FROM class_sections c JOIN grades g ON g.id = c.grade_id LEFT JOIN class_sections o ON o.id = c.copied_from_id
     WHERE c.academic_year_id = :year ORDER BY g.sort_order, c.sort_order, c.name`,
    { year: year.id },
    transaction,
  );
}

// Children who are at the school but have no class in `year`, with the class each would normally go to (`targetKey`) and the
// one for staying another year (`stayKey`).
async function unplaced(year, transaction) {
  const sections = await classesOf(year, transaction);
  const grades = await m.Grade.findAll({ where: { schoolId: year.schoolId }, transaction });
  const children = await select(
    `SELECT last.id AS "enrollmentId", s.id AS "studentId", ${childName('s')} AS "studentName", s.gr_number AS "grNumber",
              c.id AS "fromSectionId", c.name AS "fromSectionName", c.grade_id AS "gradeId",
              last.enrolled_on > last.year_end AS "forNextYear"
       FROM students s
       JOIN LATERAL (
         SELECT e.id, e.class_section_id, e.enrolled_on, y.end_date AS year_end FROM enrollments e JOIN academic_years y ON y.id = e.academic_year_id
         WHERE e.student_id = s.id AND y.start_date < :start ORDER BY y.start_date DESC LIMIT 1) last ON true
       JOIN class_sections c ON c.id = last.class_section_id JOIN grades g ON g.id = c.grade_id
       WHERE s.school_id = :school AND s.status = 'active' AND NOT EXISTS (SELECT 1 FROM enrollments n WHERE n.student_id = s.id AND n.academic_year_id = :year)
       ORDER BY g.sort_order, c.sort_order, c.name, s.name`,
    { school: year.schoolId, year: year.id, start: year.startDate },
    transaction,
  );
  const gradeById = new Map(grades.map((g) => [g.id, g]));
  const targets = sections.map((s) => ({ ...s, name: s.oldName }));
  const promotions = children.map(({ gradeId, forNextYear, ...child }) => {
    const from = { id: child.fromSectionId, gradeId, name: child.fromSectionName };
    const same = targets.filter((t) => t.gradeId === gradeId);
    const stayKey = (same.find((t) => t.copiedFromId === from.id || t.name === from.name) ?? (same.length === 1 ? same[0] : null))?.key ?? null;
    if (forNextYear) return { ...child, action: 'detain', targetKey: stayKey, stayKey, forNextYear };
    const grade = gradeById.get(gradeId);
    const last = grade.isFinal || !grade.nextGradeId;
    return { ...child, action: last ? 'graduate' : 'promote', targetKey: last ? null : mapTarget(from, gradeById, targets), stayKey };
  });
  return { sections: sections.map(({ key, gradeId, name }) => ({ key, gradeId, name })), promotions };
}

// Children who came (or came back) after the new year was prepared. They move up with their class; a child admitted when
// the old year was over goes into the class it was admitted to. Whose next class is not clear stays for the principal.
async function placeRest(source, target, transaction) {
  const { promotions } = await unplaced(target, transaction);
  const clear = promotions.filter((p) => p.targetKey);
  const moving = clear.filter((p) => !p.forNextYear).map((p) => ({ enrollmentId: p.enrollmentId, action: 'promote', targetSectionId: Number(p.targetKey) }));
  await applyPromotions(moving, { targetYear: target, transaction });
  const staying = clear.filter((p) => p.forNextYear);
  if (staying.length) {
    const ids = staying.map((p) => p.enrollmentId);
    await run(`DELETE FROM activity_members WHERE enrollment_id IN (:ids)`, { ids }, transaction);
    await run(
      `UPDATE enrollments e SET academic_year_id = :year, class_section_id = v.section_id, roll_number = NULL, enrolled_on = :start, updated_at = now()
       FROM unnest(ARRAY[:ids]::int[], ARRAY[:sections]::int[]) AS v(id, section_id) WHERE e.id = v.id`,
      { year: target.id, start: target.startDate, ids, sections: staying.map((p) => Number(p.targetKey)) },
      transaction,
    );
  }
  // Re-admitted children got their place in the new year back; with that the old year is finished for them as well.
  await run(
    `UPDATE enrollments e SET status = CASE WHEN ng.sort_order > og.sort_order THEN 'promoted' ELSE 'detained' END, exited_on = :end, updated_at = now()
     FROM enrollments n JOIN class_sections nc ON nc.id = n.class_section_id JOIN grades ng ON ng.id = nc.grade_id, class_sections oc JOIN grades og ON og.id = oc.grade_id
     WHERE e.academic_year_id = :source AND e.status = 'active' AND oc.id = e.class_section_id
       AND n.student_id = e.student_id AND n.academic_year_id = :target AND n.status = 'active'`,
    { source: source.id, target: target.id, end: source.endDate },
    transaction,
  );
  return clear.length;
}

// New dates for a year. Whoever is in it from its first day, or leaves at its end, moves with them.
async function changeYear(year, body, transaction) {
  const { startDate, endDate } = year;
  const [taken] = await select(
    `SELECT min(date) AS "from", max(date) AS "to" FROM attendance_sessions WHERE academic_year_id = :id`,
    { id: year.id },
    transaction,
  );
  if (taken.from && (taken.from < body.startDate || taken.to > body.endDate)) throw conflict('YEAR_DATES_IN_USE', { params: taken });
  await year.update(body, { transaction });
  if (body.startDate !== startDate)
    await run(
      `UPDATE enrollments SET enrolled_on = :now, updated_at = now() WHERE academic_year_id = :id AND enrolled_on = :before`,
      { id: year.id, before: startDate, now: body.startDate },
      transaction,
    );
  if (body.endDate !== endDate) {
    // Only what the new-year wizard set: see EXIT_STATUS in rollover.service.js.
    const r = { id: year.id, before: endDate, now: body.endDate };
    await run(
      `UPDATE students s SET left_on = :now, updated_at = now() FROM enrollments e
       WHERE e.student_id = s.id AND e.academic_year_id = :id AND s.left_on = :before
         AND (e.status = 'graduated' OR (e.status = 'left' AND e.exited_on = CAST(:before AS date) + 1))`,
      r,
      transaction,
    );
    await run(
      `UPDATE enrollments SET exited_on = CAST(:now AS date) + (exited_on - CAST(:before AS date)), updated_at = now()
       WHERE academic_year_id = :id AND ((status IN ('promoted', 'detained', 'graduated') AND exited_on = :before)
         OR (status = 'left' AND exited_on = CAST(:before AS date) + 1))`,
      r,
      transaction,
    );
  }
}

// SQL condition: attendance was taken in this year, or a child was admitted straight into it.
const inUse = (id) => `(EXISTS (SELECT 1 FROM attendance a JOIN class_sections cs ON cs.id = a.class_section_id WHERE cs.academic_year_id = ${id})
         OR EXISTS (SELECT 1 FROM enrollments WHERE academic_year_id = ${id} AND previous_enrollment_id IS NULL))`;

// Takes a prepared year back: every decision of the wizard is undone, so that it can run again. Not once children were
// admitted straight into it (they would be left without any class) or it has begun.
async function discardYear(year, transaction) {
  await lockSchool(year.schoolId, transaction);
  await year.reload({ transaction });
  const [{ used }] = await select(`SELECT ${inUse(':id')} AS used`, { id: year.id }, transaction);
  if (year.status !== 'planned' || used) throw conflict('YEAR_HAS_DATA');
  const [source] = await select(
    `SELECT id, end_date AS "endDate" FROM academic_years WHERE school_id = :school AND start_date < :start AND status <> 'closed' ORDER BY start_date DESC LIMIT 1`,
    { school: year.schoolId, start: year.startDate },
    transaction,
  );
  await year.destroy({ transaction });
  if (!source) return;
  // The wizard's own marks: a child who leaves by its plan has the day after the last one, one who really left another day.
  const planned = `(e.status IN ('promoted', 'detained', 'graduated') OR (e.status = 'left' AND e.exited_on = CAST(:end AS date) + 1))`;
  await run(
    `UPDATE students s SET status = 'active', left_on = NULL, left_reason = NULL, updated_at = now() FROM enrollments e
     WHERE e.student_id = s.id AND e.academic_year_id = :source AND s.status <> 'active' AND e.status IN ('left', 'graduated') AND ${planned}`,
    { source: source.id, end: source.endDate },
    transaction,
  );
  await run(
    `UPDATE enrollments e SET status = 'active', exited_on = NULL, updated_at = now() WHERE e.academic_year_id = :source AND ${planned}`,
    { source: source.id, end: source.endDate },
    transaction,
  );
}

// The day from which a child is in the register: their first day at school, also when the office writes it down later,
// but never before the year begins or in the future.
const firstDay = (year, admissionDate, today) => {
  const day = admissionDate && admissionDate < today ? admissionDate : today;
  return day < year.startDate ? year.startDate : day;
};

module.exports = { numberClasses, settleYears, settleDueYears, unplaced, changeYear, discardYear, inUse, firstDay };
