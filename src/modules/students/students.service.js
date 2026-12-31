const { Op, QueryTypes } = require('sequelize');
const m = require('../../db/models');
const storage = require('../../utils/storage');
const { conflict } = require('../../utils/errors');
const { daysInMonth, weekday, addDays } = require('../../utils/dates');
const { countedDay } = require('../../utils/enrollment');
const { columnsOf, lookupOf } = require('../../utils/aadhaar');
const { likeSafe, searchTerms } = require('../../utils/http');
const { childNames, childNameAttribute } = require('../../utils/language');

// Everybody who takes a register number, typed or automatic, holds the school's row first. Two admissions at the same
// moment then never want the same number, and never wait for each other in a circle. NO KEY: children, marks and
// attendance that only point to the school are not held up.
const LOCK_GR = `SELECT next_gr_number AS first, gr_prefix AS prefix FROM schools WHERE id = :id FOR NO KEY UPDATE`;
const lockGr = (schoolId, transaction) => m.sequelize.query(LOCK_GR, { replacements: { id: schoolId }, transaction, type: QueryTypes.SELECT });

// Reserves the next `count` free GR numbers of a school. The school row is locked, so concurrent admissions wait for each
// other; numbers the office already typed by hand (or uses in the same file: `reserved`) are skipped.
async function allocateGr(school, count, transaction, reserved = []) {
  if (!count) return [];
  const q = (sql, replacements) => m.sequelize.query(sql, { replacements: { id: school.id, ...replacements }, transaction, type: QueryTypes.SELECT });
  const [{ first, prefix }] = await lockGr(school.id, transaction);
  const rows = await q(
    `SELECT n FROM generate_series(:first::int, :first::int + :count + :reservedCount + (SELECT count(*)::int FROM students WHERE school_id = :id)) n
     WHERE NOT EXISTS (SELECT 1 FROM students s WHERE s.school_id = :id AND s.gr_number = :prefix || n)
       AND :prefix || n <> ALL (ARRAY[:reserved]::text[])
     ORDER BY n LIMIT :count`,
    { first, prefix, count, reserved: reserved.length ? reserved : [''], reservedCount: reserved.length },
  );
  const numbers = rows.map((r) => r.n);
  await m.School.update({ nextGrNumber: numbers.at(-1) + 1 }, { where: { id: school.id }, transaction });
  return numbers.map((n) => `${prefix}${n}`);
}

async function assertGrFree(schoolId, grNumber, transaction, exceptId) {
  await lockGr(schoolId, transaction);
  // "ss-12" is the same number as "SS-12".
  const same = m.sequelize.where(m.sequelize.fn('lower', m.sequelize.col('gr_number')), grNumber.toLowerCase());
  const existing = await m.Student.findOne({
    where: { [Op.and]: [{ schoolId, id: { [Op.ne]: exceptId ?? 0 } }, same] },
    attributes: [childNameAttribute(), 'grNumber'],
    transaction,
  });
  if (existing) throw conflict('GR_DUPLICATE', { params: { gr: existing.grNumber, name: existing.name }, fields: { grNumber: 'DUPLICATE' } });
}

const ageOf = (s, today = new Date()) => {
  if (s.dob) {
    const d = new Date(`${s.dob}T00:00:00Z`);
    let age = today.getUTCFullYear() - d.getUTCFullYear();
    if (today.getUTCMonth() < d.getUTCMonth() || (today.getUTCMonth() === d.getUTCMonth() && today.getUTCDate() < d.getUTCDate())) age -= 1;
    return age;
  }
  return s.estimatedBirthYear ? today.getUTCFullYear() - s.estimatedBirthYear : null;
};

// `aadhaar` as it was typed becomes what is stored. Yesterday's web app sends the last 4 digits only: when they are others than
// those of the whole number, that one is wrong.
function sealAadhaar(schoolId, { aadhaar, ...fields }, student) {
  if (aadhaar !== undefined) return { ...fields, ...columnsOf(schoolId, aadhaar) };
  if (fields.aadhaarLast4 === undefined || fields.aadhaarLast4 === (student?.aadhaarLast4 ?? null)) return fields;
  return { ...fields, aadhaarEncrypted: null, aadhaarLookup: null };
}

// Two children with one number are one child who was added twice.
async function assertAadhaarFree(schoolId, numbers, transaction, exceptId = 0) {
  const owner =
    numbers.length &&
    (await m.Student.findOne({
      where: { schoolId, aadhaarLookup: numbers.map((n) => lookupOf(schoolId, n)), id: { [Op.ne]: exceptId } },
      attributes: [childNameAttribute(), 'grNumber'],
      transaction,
    }));
  if (owner) throw conflict('AADHAAR_TAKEN', { params: { name: owner.name, gr: owner.grNumber }, fields: { aadhaar: 'DUPLICATE' } });
}

async function studentDto(student, enrollment) {
  const s = student.toJSON ? student.toJSON() : student;
  delete s.Enrollments;
  return {
    ...s,
    age: ageOf(s),
    photoUrl: await storage.urlFor(s.photoKey),
    thumbUrl: await storage.thumbUrlFor(s.photoKey),
    enrollment: enrollment
      ? {
          id: enrollment.id,
          academicYearId: enrollment.academicYearId,
          classSectionId: enrollment.classSectionId,
          sectionName: enrollment.ClassSection?.name,
          rollNumber: enrollment.rollNumber,
          status: enrollment.status,
        }
      : null,
  };
}

// Per-year summary for the student history tab.
function history(schoolId, studentId) {
  return m.sequelize.query(
    `SELECT e.id AS "enrollmentId", e.status, e.roll_number AS "rollNumber", e.enrolled_on AS "enrolledOn", e.exited_on AS "exitedOn",
       y.id AS "academicYearId", y.name AS "yearName", y.status AS "yearStatus", y.start_date AS "yearStart", s.id AS "sectionId", s.name AS "sectionName",
       coalesce(a.present, 0) AS present, coalesce(a.absent, 0) AS absent, coalesce(a.leave, 0) AS leave,
       (SELECT json_agg(json_build_object('subject', sb.name, 'term', r.term, 'grade', r.grade, 'marks', r.marks, 'maxMarks', r.max_marks) ORDER BY sb.sort_order, r.term)
          FROM report_entries r JOIN subjects sb ON sb.id = r.subject_id WHERE r.enrollment_id = e.id) AS reports
     FROM enrollments e
     JOIN academic_years y ON y.id = e.academic_year_id
     JOIN class_sections s ON s.id = e.class_section_id
     LEFT JOIN LATERAL (
       SELECT count(*) FILTER (WHERE status IN ('P','LATE'))::int AS present, count(*) FILTER (WHERE status = 'A')::int AS absent,
              count(*) FILTER (WHERE status = 'L')::int AS leave
       FROM attendance d WHERE d.enrollment_id = e.id AND ${countedDay('d')}) a ON true
     WHERE e.student_id = :studentId
     ORDER BY y.start_date DESC`,
    { replacements: { studentId, s: schoolId }, type: QueryTypes.SELECT },
  );
}

// Every day of a month with the child's mark; holidays and weekly offs are excluded from the percentage (as in the register).
async function monthAttendance(school, student, month) {
  const days = daysInMonth(month);
  const [from, to] = [days[0], days[days.length - 1]];
  const [marks, holidays] = await Promise.all([
    m.Attendance.findAll({
      where: { studentId: student.id, date: { [Op.between]: [from, to] } },
      attributes: ['date', 'status', 'remark', 'classSectionId'],
      raw: true,
    }),
    m.Holiday.findAll({ where: { schoolId: school.id, date: { [Op.between]: [from, to] } }, attributes: ['date', 'name', 'type'] }),
  ]);
  const mark = Object.fromEntries(marks.map((a) => [a.date, a]));
  const holiday = Object.fromEntries(holidays.map((h) => [h.date, h]));
  const list = days.map((date) => ({
    date,
    status: mark[date]?.status ?? null,
    remark: mark[date]?.remark ?? null,
    sectionId: mark[date]?.classSectionId ?? null,
    holiday: holiday[date]?.name ?? null,
    off: holiday[date]?.type === 'holiday' || school.weeklyOffs.includes(weekday(date)),
  }));
  const counted = list.filter((d) => !d.off && d.status);
  const present = counted.filter((d) => ['P', 'LATE'].includes(d.status)).length;
  const absent = counted.filter((d) => d.status === 'A').length;
  const leave = counted.filter((d) => d.status === 'L').length;
  return {
    month,
    days: list,
    totals: {
      present,
      late: counted.filter((d) => d.status === 'LATE').length,
      absent,
      leave,
      percent: counted.length ? Math.round((100 * present) / counted.length) : null,
    },
  };
}

// What cannot be right about a child's dates, as { field: code }. No school child is older than 30.
const OLDEST = 30;
function dateErrors({ dob, admissionDate }, today) {
  const errors = {};
  if (dob && dob > today) errors.dob = 'DATE_IN_FUTURE';
  else if (dob && Number(dob.slice(0, 4)) < Number(today.slice(0, 4)) - OLDEST) errors.dob = 'INVALID';
  if (admissionDate && (admissionDate > addDays(today, 366) || admissionDate < addDays(today, -OLDEST * 366))) errors.admissionDate = 'INVALID';
  else if (admissionDate && dob && !errors.dob && admissionDate < dob) errors.admissionDate = 'INVALID';
  return errors;
}

// What somebody typed about a child, as SQL for a query over students s: words of the name in any language and order, the start of the
// register number, or a part of a guardian's phone.
const searchSql = (q) => {
  const { words, digits } = searchTerms(q);
  const name = words.map((_, i) => `${childNames('s')} ILIKE :w${i}`).join(' AND ');
  const digitsOf = (column) => `regexp_replace(${column}, '\\D', '', 'g') LIKE :digits`;
  return {
    sql: `((${name}) OR s.gr_number ILIKE :prefix${digits ? ` OR ${digitsOf('s.guardian_phone')} OR ${digitsOf('s.guardian_phone_2')}` : ''})`,
    values: { ...Object.fromEntries(words.map((w, i) => [`w${i}`, w])), prefix: `${likeSafe(q)}%`, digits: `%${digits}%` },
  };
};

module.exports = {
  searchSql,
  dateErrors,
  lockGr,
  allocateGr,
  assertGrFree,
  sealAadhaar,
  assertAadhaarFree,
  studentDto,
  history,
  ageOf,
  monthAttendance,
};
