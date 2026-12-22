const { Op, QueryTypes } = require('sequelize');
const m = require('../../db/models');
const { AppError, badRequest } = require('../../utils/errors');
const { todayIn, addDays, daysInMonth, weekday } = require('../../utils/dates');
const { isStaff, assertYearWritable } = require('../../utils/scope');
const { can } = require('../../config/permissions');
const storage = require('../../utils/storage');
const { IN_CLASS, inClass } = require('../../utils/enrollment');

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
  const [year, enrollments, marks, session, holiday] = await Promise.all([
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
  ]);
  const byStudent = Object.fromEntries(marks.map((a) => [a.studentId, a]));
  // The office can look at attendance but not take it.
  const reason = can(req.role, 'attendance.write') ? lockReason(req, year, date) : 'VIEW_ONLY';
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

// Today's school-wide status for the dashboard: which sections are done/pending, plus absentees.
async function today(req, yearId) {
  const date = todayIn(req.school.timezone);
  const sectionsQuery = m.sequelize.query(
    `SELECT cs.id, cs.name, s.present_count + s.late_count AS present, s.absent_count AS absent, s.leave_count AS leave, s.submitted_at AS "submittedAt",
            (SELECT count(*) FROM enrollments e WHERE e.class_section_id = cs.id AND ${inClass('e')})::int AS strength,
            (SELECT string_agg(u.name, ', ' ORDER BY u.name) FROM teacher_assignments ta JOIN users u ON u.id = ta.user_id AND u.status = 'active'
             WHERE ta.class_section_id = cs.id AND ta.role = 'class_teacher') AS "teacherName"
     FROM class_sections cs JOIN grades g ON g.id = cs.grade_id
     LEFT JOIN attendance_sessions s ON s.class_section_id = cs.id AND s.date = :date
     WHERE cs.academic_year_id = :y ORDER BY g.sort_order, cs.sort_order, cs.name`,
    { replacements: { date, y: yearId }, type: QueryTypes.SELECT },
  );
  const absenteesQuery = m.sequelize.query(
    `SELECT st.id, st.name, st.guardian_name AS "guardianName", st.guardian_phone AS "guardianPhone", st.guardian_language AS "guardianLanguage",
            cs.name AS "sectionName", st.photo_key AS "photoKey"
     FROM attendance a JOIN students st ON st.id = a.student_id JOIN class_sections cs ON cs.id = a.class_section_id
     WHERE a.school_id = :s AND a.academic_year_id = :y AND a.date = :date AND a.status = 'A' ORDER BY cs.name, st.name`,
    { replacements: { s: req.school.id, y: yearId, date }, type: QueryTypes.SELECT },
  );
  const [holiday, sections, absentees] = await Promise.all([holidayOn(req.school, date), sectionsQuery, absenteesQuery]);
  return { date, holiday, sections, absentees: await storage.withThumbs(absentees) };
}

module.exports = { getSheet, saveSheet, register, today, holidayOn, lockReason, PRESENT };
