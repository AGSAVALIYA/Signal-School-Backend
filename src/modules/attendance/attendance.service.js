const { Op, QueryTypes } = require('sequelize');
const m = require('../../db/models');
const { AppError, badRequest } = require('../../utils/errors');
const { todayIn, addDays, daysInMonth, weekday } = require('../../utils/dates');
const { isStaff, assertYearWritable } = require('../../utils/scope');
const { can } = require('../../config/permissions');
const storage = require('../../utils/storage');
const { IN_CLASS, inClass, countedDays } = require('../../utils/enrollment');

const PRESENT = ['P', 'LATE'];

// Children who belong to the class on a given date (joined on/before it, not left before it).
const activeOn = (classSectionId, date) => ({
  classSectionId,
  [Op.and]: [{ [Op.or]: [{ enrolledOn: null }, { enrolledOn: { [Op.lte]: date } }] }, { [Op.or]: [IN_CLASS, { exitedOn: { [Op.gt]: date } }] }],
});

// Why a date cannot be edited by this user, or null if it can.
function lockReason(req, year, date) {
  const today = todayIn(req.school.timezone);
  if (date > today) return 'DATE_IN_FUTURE';
  if (date < year.startDate || date > year.endDate) return 'DATE_OUTSIDE_YEAR';
  const unlocked = year.unlockedUntil && new Date(year.unlockedUntil) > new Date();
  if (year.status === 'closed' && !unlocked) return 'YEAR_CLOSED';
  if (!isStaff(req) && date < addDays(today, -req.school.attendanceEditDays)) return 'ATTENDANCE_LOCKED';
  return null;
}

async function holidayOn(school, date) {
  const h = await m.Holiday.findOne({ where: { schoolId: school.id, date } });
  if (h) return { name: h.name, type: h.type };
  return school.weeklyOffs.includes(weekday(date)) ? { name: null, type: 'weekly_off' } : null;
}

// The section's year, read once per request.
const yearOf = async (section) => (section.AcademicYear ??= await section.getAcademicYear());

// Plain rows (raw): building model objects for 50 children costs more than the queries themselves.
async function getSheet(req, section, date) {
  const [year, enrollments, marks, session, holiday, own] = await Promise.all([
    yearOf(section),
    m.Enrollment.findAll({
      where: activeOn(section.id, date),
      include: [{ model: m.Student, attributes: ['name', 'grNumber', 'photoKey'] }],
      order: [
        ['rollNumber', 'ASC NULLS LAST'],
        [m.Student, 'name', 'ASC'],
      ],
      attributes: ['id', 'studentId', 'rollNumber'],
      raw: true,
      nest: true,
    }),
    m.Attendance.findAll({ where: { classSectionId: section.id, date }, attributes: ['studentId', 'status', 'remark'], raw: true }),
    m.AttendanceSession.findOne({ where: { classSectionId: section.id, date }, raw: true }),
    holidayOn(req.school, date),
    isStaff(req) || m.TeacherAssignment.count({ where: { userId: req.user.id, classSectionId: section.id } }),
  ]);
  const byStudent = Object.fromEntries(marks.map((a) => [a.studentId, a]));
  // The office can look at attendance but not take it, and a teacher takes it only for their own classes.
  const noRight = can(req.role, 'attendance.write') ? !own && 'OTHER_CLASS' : 'VIEW_ONLY';
  const reason = noRight || lockReason(req, year, date);
  return {
    section: { id: section.id, name: section.name },
    date,
    holiday,
    session,
    editable: !reason,
    lockReason: reason,
    rows: await Promise.all(
      enrollments.map(async (e) => ({
        enrollmentId: e.id,
        studentId: e.studentId,
        name: e.Student.name,
        grNumber: e.Student.grNumber,
        rollNumber: e.rollNumber,
        thumbUrl: await storage.thumbUrlFor(e.Student.photoKey),
        status: byStudent[e.studentId]?.status ?? null,
        remark: byStudent[e.studentId]?.remark ?? null,
      })),
    ),
  };
}

// Saves the whole class in one transaction. Idempotent; a stale offline save never overwrites a newer one.
async function saveSheet(req, section, date, input, clientMarkedAt) {
  const year = await yearOf(section);
  const reason = lockReason(req, year, date);
  if (reason) throw new AppError(reason === 'DATE_IN_FUTURE' || reason === 'DATE_OUTSIDE_YEAR' ? 400 : 423, reason);
  assertYearWritable(year);

  const enrollments = await m.Enrollment.findAll({ where: activeOn(section.id, date), attributes: ['id', 'studentId'], raw: true });
  const byStudent = new Map(enrollments.map((e) => [e.studentId, e.id]));
  const marks = new Map(input.map((r) => [r.studentId, r])); // the last mark of a child listed twice wins
  // A sheet marked offline may arrive after a child left or moved to another class: that mark is dropped, the rest saved.
  const gone = [...marks.keys()].filter((id) => !byStudent.has(id));
  if (gone.length && (await m.Student.count({ where: { id: gone, schoolId: req.school.id } })) !== gone.length)
    throw badRequest('VALIDATION', { fields: { rows: 'UNKNOWN_STUDENT' } });
  const rows = [...marks.values()].filter((r) => byStudent.has(r.studentId));

  const markedAt = clientMarkedAt && new Date(clientMarkedAt) < new Date() ? new Date(clientMarkedAt) : new Date();
  const replacements = { school: req.school.id, year: year.id, section: section.id, date, user: req.user.id, markedAt };
  await m.sequelize.transaction(async (transaction) => {
    if (rows.length)
      await m.sequelize.query(
        // Always in the same order, so two phones saving one class wait for each other instead of deadlocking.
        `INSERT INTO attendance (school_id, academic_year_id, enrollment_id, student_id, class_section_id, date, status, remark, marked_by, marked_at, created_at, updated_at)
         SELECT :school, :year, x.enrollment, x.student, :section, :date, x.status, x.remark, :user, :markedAt, now(), now()
         FROM jsonb_to_recordset(CAST(:rows AS jsonb)) AS x(enrollment int, student int, status text, remark text) ORDER BY x.student
         ON CONFLICT (student_id, date) DO UPDATE SET status = EXCLUDED.status, remark = EXCLUDED.remark, marked_by = EXCLUDED.marked_by,
           marked_at = EXCLUDED.marked_at, class_section_id = EXCLUDED.class_section_id, enrollment_id = EXCLUDED.enrollment_id, updated_at = now()
         WHERE attendance.marked_at <= EXCLUDED.marked_at`,
        {
          replacements: {
            ...replacements,
            rows: JSON.stringify(
              rows.map((r) => ({ enrollment: byStudent.get(r.studentId), student: r.studentId, status: r.status, remark: r.remark ?? null })),
            ),
          },
          transaction,
        },
      );
    await m.sequelize.query(
      `INSERT INTO attendance_sessions (school_id, academic_year_id, class_section_id, date, submitted_by, submitted_at,
                                        present_count, absent_count, leave_count, late_count)
       SELECT :school, :year, :section, :date, :user, now(), count(*) FILTER (WHERE status = 'P'), count(*) FILTER (WHERE status = 'A'),
              count(*) FILTER (WHERE status = 'L'), count(*) FILTER (WHERE status = 'LATE')
       FROM attendance WHERE class_section_id = :section AND date = :date
       ON CONFLICT (class_section_id, date) DO UPDATE SET submitted_by = EXCLUDED.submitted_by, submitted_at = EXCLUDED.submitted_at,
         present_count = EXCLUDED.present_count, absent_count = EXCLUDED.absent_count, leave_count = EXCLUDED.leave_count,
         late_count = EXCLUDED.late_count, updated_at = now()`,
      { replacements, transaction },
    );
  });
  return rows;
}

// Monthly register: students × days with totals; holidays and weekly offs are excluded from percentages.
async function register(req, section, month) {
  const days = daysInMonth(month);
  const [from, to] = [days[0], days[days.length - 1]];
  // Independent reads in parallel; marks as plain rows (a class-month is ~1,000 of them).
  const [enrollments, marks, holidays] = await Promise.all([
    m.Enrollment.findAll({
      where: {
        classSectionId: section.id,
        [Op.and]: [{ [Op.or]: [{ enrolledOn: null }, { enrolledOn: { [Op.lte]: to } }] }, { [Op.or]: [{ exitedOn: null }, { exitedOn: { [Op.gte]: from } }] }],
      },
      include: [{ model: m.Student, attributes: ['name', 'grNumber'] }],
      order: [
        ['rollNumber', 'ASC NULLS LAST'],
        [m.Student, 'name', 'ASC'],
      ],
      attributes: ['studentId', 'rollNumber'],
      raw: true,
      nest: true,
    }),
    m.Attendance.findAll({
      where: { classSectionId: section.id, date: { [Op.between]: [from, to] } },
      attributes: ['studentId', 'date', 'status'],
      raw: true,
    }),
    m.Holiday.findAll({ where: { schoolId: req.school.id, date: { [Op.between]: [from, to] } }, attributes: ['date', 'name', 'type'], raw: true }),
  ]);
  const holidayMap = Object.fromEntries(holidays.map((h) => [h.date, h]));
  const off = (d) => holidayMap[d]?.type === 'holiday' || req.school.weeklyOffs.includes(weekday(d));
  const cell = {};
  marks.forEach((a) => {
    cell[`${a.studentId}|${a.date}`] = a.status;
  });

  const students = enrollments.map((e) => {
    const statuses = Object.fromEntries(days.map((d) => [d, cell[`${e.studentId}|${d}`] ?? null]));
    const vals = days.filter((d) => !off(d) && statuses[d]).map((d) => statuses[d]);
    const present = vals.filter((s) => PRESENT.includes(s)).length;
    const absent = vals.filter((s) => s === 'A').length;
    const leave = vals.filter((s) => s === 'L').length;
    return {
      studentId: e.studentId,
      name: e.Student.name,
      grNumber: e.Student.grNumber,
      rollNumber: e.rollNumber,
      statuses,
      totals: { present, absent, leave, percent: present + absent + leave ? Math.round((100 * present) / (present + absent + leave)) : null },
    };
  });
  const dayTotals = Object.fromEntries(days.map((d) => [d, students.filter((s) => PRESENT.includes(s.statuses[d])).length]));
  return {
    section: { id: section.id, name: section.name },
    month,
    days: days.map((d) => ({ date: d, off: off(d), holiday: holidayMap[d]?.name ?? null })),
    students,
    dayTotals,
  };
}

// One class, one month: how many came each day, and which school days nobody took attendance. A class counts as forgotten
// only after its first attendance, so a school that starts in the middle of the year does not see months of gaps.
async function classMonth(req, section, month) {
  const days = daysInMonth(month);
  const between = { [Op.between]: [days[0], days.at(-1)] };
  const today = todayIn(req.school.timezone);
  const [year, sessions, holidays, first] = await Promise.all([
    yearOf(section),
    m.AttendanceSession.findAll({ where: { classSectionId: section.id, date: between }, raw: true }),
    m.Holiday.findAll({ where: { schoolId: req.school.id, date: between }, attributes: ['date', 'name', 'type'], raw: true }),
    m.AttendanceSession.min('date', { where: { classSectionId: section.id } }),
  ]);
  const session = Object.fromEntries(sessions.map((x) => [x.date, x]));
  const holiday = Object.fromEntries(holidays.map((h) => [h.date, h]));
  const stateOf = (date, off) => {
    if (date < year.startDate || date > year.endDate) return 'outside';
    if (off) return 'off';
    if (session[date]) return 'taken';
    if (date >= today) return date === today ? 'today' : 'future';
    return first && date > first ? 'missing' : 'none';
  };
  return {
    section: { id: section.id, name: section.name },
    month,
    days: days.map((date) => {
      const x = session[date];
      const off = holiday[date]?.type === 'holiday' || req.school.weeklyOffs.includes(weekday(date));
      return {
        date,
        state: stateOf(date, off),
        holiday: holiday[date]?.name ?? null,
        ...(x && { present: x.presentCount + x.lateCount, absent: x.absentCount, leave: x.leaveCount }),
      };
    }),
  };
}

// School days before today that a class can still fill in, as a column of a query over class_sections cs. Needs WITH_GAPS
// in front and the replacements of missedDays(). The gaps of all classes are found at once, from the few days in question.
const WITH_GAPS = `WITH gaps AS MATERIALIZED (
   SELECT c.id AS section_id, d.date FROM class_sections c CROSS JOIN (${countedDays}) d WHERE c.academic_year_id = :y
   EXCEPT SELECT class_section_id, date FROM attendance_sessions WHERE school_id = :s AND date BETWEEN :from AND :to)`;
const MISSED = `(SELECT coalesce(json_agg(gap.date ORDER BY gap.date), '[]') FROM gaps gap
   WHERE gap.section_id = cs.id AND gap.date > (SELECT min(f.date) FROM attendance_sessions f WHERE f.class_section_id = cs.id))`;
function missedDays(school, year, today) {
  const from = addDays(today, -school.attendanceEditDays);
  const [start, yesterday] = [year.startDate > from ? year.startDate : from, addDays(today, -1)];
  return { s: school.id, from: start, to: yesterday < year.endDate ? yesterday : year.endDate };
}

// Today's school-wide status for the dashboard: which sections are done/pending, plus absentees.
async function today(req, year) {
  const date = todayIn(req.school.timezone);
  const sectionsQuery = m.sequelize.query(
    `${WITH_GAPS} SELECT cs.id, cs.name, s.present_count + s.late_count AS present, s.absent_count AS absent, s.leave_count AS leave, s.submitted_at AS "submittedAt",
            (SELECT count(*) FROM enrollments e WHERE e.class_section_id = cs.id AND ${inClass('e')})::int AS strength,
            (SELECT string_agg(u.name, ', ' ORDER BY u.name) FROM teacher_assignments ta JOIN users u ON u.id = ta.user_id AND u.status = 'active'
             WHERE ta.class_section_id = cs.id AND ta.role = 'class_teacher') AS "teacherName", ${MISSED} AS missed
     FROM class_sections cs JOIN grades g ON g.id = cs.grade_id
     LEFT JOIN attendance_sessions s ON s.class_section_id = cs.id AND s.date = :date
     WHERE cs.academic_year_id = :y ORDER BY g.sort_order, cs.sort_order, cs.name`,
    { replacements: { date, y: year.id, ...missedDays(req.school, year, date) }, type: QueryTypes.SELECT },
  );
  const absenteesQuery = m.sequelize.query(
    `SELECT st.id, st.name, cs.name AS "sectionName", st.photo_key AS "photoKey"
     FROM attendance a JOIN students st ON st.id = a.student_id JOIN class_sections cs ON cs.id = a.class_section_id
     WHERE a.school_id = :s AND a.academic_year_id = :y AND a.date = :date AND a.status = 'A' ORDER BY cs.name, st.name`,
    { replacements: { s: req.school.id, y: year.id, date }, type: QueryTypes.SELECT },
  );
  const [holiday, sections, absentees] = await Promise.all([holidayOn(req.school, date), sectionsQuery, absenteesQuery]);
  return { date, holiday, sections, absentees: await storage.withThumbs(absentees) };
}

module.exports = { getSheet, saveSheet, register, classMonth, today, holidayOn, lockReason, WITH_GAPS, MISSED, missedDays, PRESENT };
