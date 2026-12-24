const router = require('express').Router();
const { Op, QueryTypes } = require('sequelize');
const { z } = require('zod');
const validate = require('../../middlewares/validate');
const { requirePerm, yearScope } = require('../../middlewares/auth');
const { cacheResponse } = require('../../utils/cache');
const m = require('../../db/models');
const attendance = require('../attendance/attendance.service');
const { todayIn, addDays } = require('../../utils/dates');
const storage = require('../../utils/storage');
const { page } = require('../../utils/http');
const { isStaff } = require('../../utils/scope');
const { inClass, atSchool, countedDay, countedDays } = require('../../utils/enrollment');

const AUDIT_AREAS = [
  'attendance',
  'student',
  'syllabus',
  'marks',
  'diary',
  'health',
  'user',
  'assignment',
  'year',
  'school',
  'organization',
  'section',
  'subject',
  'activity',
  'grade',
  'holiday',
];

// A class nobody takes attendance for: no class teacher, or one who no longer works here.
const NO_TEACHER = `NOT EXISTS (SELECT 1 FROM teacher_assignments ta JOIN users u ON u.id = ta.user_id AND u.status = 'active'
                 WHERE ta.class_section_id = cs.id AND ta.role = 'class_teacher')`;

const q = (sql, replacements) => m.sequelize.query(sql, { replacements, type: QueryTypes.SELECT });

// Principal's dashboard: setup checklist, today's attendance, trends, syllabus and at-risk students.
router.get('/dashboard', requirePerm('reports.view'), yearScope({ required: false }), cacheResponse('dashboard'), async (req, res) => {
  const s = req.school.id;
  const y = req.year?.id ?? 0;
  const date = todayIn(req.school.timezone);
  const [[counts], trend, atRisk, syllabus, birthdays, consecutiveAbsences, today] = await Promise.all([
    q(
      `SELECT (SELECT count(*) FROM enrollments e WHERE e.academic_year_id = :y AND ${inClass('e')})::int AS students,
              (SELECT count(*) FROM user_schools us JOIN users u ON u.id = us.user_id AND u.status = 'active' WHERE us.school_id = :s AND us.role = 'teacher')::int AS teachers,
              (SELECT count(*) FROM class_sections WHERE academic_year_id = :y)::int AS sections,
              (SELECT count(*) FROM subjects WHERE academic_year_id = :y)::int AS subjects,
              (SELECT count(*) FROM class_sections cs WHERE cs.academic_year_id = :y AND ${NO_TEACHER})::int AS "withoutTeacher",
              (SELECT count(*) FROM class_sections cs WHERE cs.academic_year_id = :y
                 AND NOT EXISTS (SELECT 1 FROM subjects sb WHERE sb.class_section_id = cs.id))::int AS "withoutSubjects",
              (SELECT count(*) FROM grades WHERE school_id = :s)::int AS grades,
              (SELECT count(*) FROM students st WHERE st.school_id = :s AND st.status = 'active'
                 AND NOT EXISTS (SELECT 1 FROM enrollments e WHERE e.student_id = st.id AND e.academic_year_id = :y)
                 AND EXISTS (SELECT 1 FROM enrollments e JOIN academic_years oy ON oy.id = e.academic_year_id
                               WHERE e.student_id = st.id AND oy.start_date < :start))::int AS "withoutClass",
              (SELECT count(*) FROM (SELECT DISTINCT ON (h.student_id) h.needs_follow_up FROM health_checks h JOIN students st ON st.id = h.student_id
                 WHERE h.school_id = :s AND ${atSchool('st')} ORDER BY h.student_id, h.checked_on DESC, h.id DESC) x WHERE x.needs_follow_up)::int AS "healthFollowUps"`,
      { s, y, start: req.year?.startDate ?? null },
    ),
    q(
      `SELECT date, sum(present_count + late_count)::int AS present, sum(present_count + late_count + absent_count + leave_count)::int AS marked
       FROM attendance_sessions WHERE school_id = :s AND academic_year_id = :y AND date IN (${countedDays}) GROUP BY date ORDER BY date`,
      { s, y, from: addDays(date, -13), to: date },
    ),
    q(
      // Counted per child from the covering index first (no table reads), then joined to names.
      `WITH counts AS (
         SELECT student_id, class_section_id, count(*) FILTER (WHERE status IN ('P','LATE')) AS present, count(*) AS marked
         FROM attendance a WHERE school_id = :s AND academic_year_id = :y AND date = ANY (ARRAY(${countedDays})) GROUP BY 1, 2
       )
       SELECT st.id, st.name, cs.name AS "sectionName", st.photo_key AS "photoKey", round(100.0 * c.present / c.marked)::int AS percent, c.marked::int AS marked
       FROM counts c JOIN students st ON st.id = c.student_id AND st.status <> 'left' JOIN class_sections cs ON cs.id = c.class_section_id
       WHERE c.marked >= 5 AND 100.0 * c.present / c.marked < 75
       ORDER BY percent ASC, st.name LIMIT 50`,
      { s, y, from: addDays(date, -29), to: date },
    ),
    q(
      `SELECT cs.id AS "sectionId", cs.name AS "sectionName", count(t.id)::int AS total, count(tc.id)::int AS done
       FROM class_sections cs JOIN grades g ON g.id = cs.grade_id LEFT JOIN subjects sb ON sb.class_section_id = cs.id
       LEFT JOIN chapters c ON c.subject_id = sb.id LEFT JOIN topics t ON t.chapter_id = c.id LEFT JOIN topic_completions tc ON tc.topic_id = t.id
       WHERE cs.academic_year_id = :y GROUP BY cs.id, g.sort_order ORDER BY g.sort_order, cs.sort_order, cs.name`,
      { y },
    ),
    q(
      `SELECT st.id, st.name, cs.name AS "sectionName" FROM students st
       JOIN enrollments e ON e.student_id = st.id AND e.academic_year_id = :y AND ${inClass('e')} JOIN class_sections cs ON cs.id = e.class_section_id
       WHERE st.school_id = :s AND st.dob IS NOT NULL AND to_char(st.dob, 'MM-DD') = :md ORDER BY st.name`,
      { s, y, md: date.slice(5) },
    ),
    // Absent on each of the latest marked school days; a holiday in between neither counts nor breaks the row of days.
    q(
      `WITH candidates AS (
         -- Only children absent at least once in the last week can be on a streak (partial index on absences).
         SELECT DISTINCT student_id FROM attendance WHERE school_id = :s AND status = 'A' AND date > :recent AND date <= :date
       ), streaks AS (
         -- Per child, via the (student_id, date) index: the last day marked anything but absent, then the absences after it.
         SELECT c.student_id, k.days, k.since FROM candidates c
         LEFT JOIN LATERAL (
           SELECT date AS ok FROM attendance a WHERE student_id = c.student_id AND date <= :date AND status <> 'A' AND ${countedDay('a')} ORDER BY date DESC LIMIT 1
         ) last_ok ON true
         CROSS JOIN LATERAL (
           SELECT count(*)::int AS days, min(date) AS since FROM attendance a
           WHERE student_id = c.student_id AND academic_year_id = :y AND status = 'A' AND date <= :date AND date > coalesce(last_ok.ok, :from) AND ${countedDay('a')}
         ) k
         WHERE k.days >= :min
       )
       SELECT st.id, st.name, cs.name AS "sectionName", k.days, k.since, st.photo_key AS "photoKey"
       FROM streaks k JOIN students st ON st.id = k.student_id
       JOIN enrollments e ON e.student_id = st.id AND e.academic_year_id = :y AND ${inClass('e')}
       JOIN class_sections cs ON cs.id = e.class_section_id
       ORDER BY k.days DESC, st.name LIMIT 50`,
      { s, y, date, from: addDays(date, -60), recent: addDays(date, -7), min: 3 },
    ),
    req.year ? attendance.today(req, req.year) : null,
  ]);
  res.json({
    data: {
      year: req.year ? { id: req.year.id, name: req.year.name, status: req.year.status, endDate: req.year.endDate } : null,
      counts,
      setup: {
        year: Boolean(req.year),
        grades: counts.grades > 0,
        sections: counts.sections > 0,
        subjects: counts.subjects > 0,
        teachers: counts.teachers > 0,
        classTeacher: counts.sections > counts.withoutTeacher,
        students: counts.students > 0,
      },
      today,
      trend,
      atRisk: await storage.withThumbs(atRisk),
      syllabus: syllabus.map((r) => ({ ...r, percent: r.total ? Math.round((100 * r.done) / r.total) : 0 })),
      birthdays,
      consecutiveAbsences: await storage.withThumbs(consecutiveAbsences),
    },
  });
});

// Teacher home: my sections with today's attendance status and my subjects with progress.
router.get('/today', yearScope({ required: false }), cacheResponse('today', { perUser: true }), async (req, res) => {
  if (!req.year) return res.json({ data: { year: null, sections: [], subjects: [], holiday: null } });
  const date = todayIn(req.school.timezone);
  const mine = !isStaff(req);
  const sectionsQuery = q(
    `${attendance.WITH_GAPS} SELECT cs.id, cs.name, bool_or(ta.role = 'class_teacher') AS "isClassTeacher", ${attendance.MISSED} AS missed,
            s.present_count + s.late_count AS present, s.absent_count AS absent, s.leave_count AS leave, s.submitted_at AS "submittedAt",
            (SELECT count(*) FROM enrollments e WHERE e.class_section_id = cs.id AND ${inClass('e')})::int AS strength
     FROM class_sections cs JOIN grades g ON g.id = cs.grade_id
     LEFT JOIN teacher_assignments ta ON ta.class_section_id = cs.id AND ta.user_id = :u
     LEFT JOIN attendance_sessions s ON s.class_section_id = cs.id AND s.date = :date
     WHERE cs.academic_year_id = :y ${mine ? 'AND ta.id IS NOT NULL' : ''}
     GROUP BY cs.id, s.id, g.sort_order ORDER BY bool_or(ta.role = 'class_teacher') DESC NULLS LAST, g.sort_order, cs.sort_order, cs.name`,
    { u: req.user.id, date, y: req.year.id, ...attendance.missedDays(req.school, req.year, date) },
  );
  const subjectsQuery = q(
    `SELECT sb.id, sb.name, cs.id AS "sectionId", cs.name AS "sectionName", count(t.id)::int AS total, count(tc.id)::int AS done
     FROM subjects sb JOIN class_sections cs ON cs.id = sb.class_section_id
     LEFT JOIN chapters c ON c.subject_id = sb.id LEFT JOIN topics t ON t.chapter_id = c.id LEFT JOIN topic_completions tc ON tc.topic_id = t.id
     WHERE sb.academic_year_id = :y
       -- Not a join: whoever is class teacher and subject teacher as well has two assignments, and every topic would count twice.
       AND EXISTS (SELECT 1 FROM teacher_assignments ta WHERE ta.class_section_id = cs.id AND ta.user_id = :u AND (ta.subject_id = sb.id OR ta.role = 'class_teacher'))
     GROUP BY sb.id, cs.id ORDER BY cs.name, sb.sort_order, sb.name`,
    { u: req.user.id, y: req.year.id },
  );
  const [holiday, sections, subjects] = await Promise.all([attendance.holidayOn(req.school, date), sectionsQuery, subjectsQuery]);
  res.json({
    data: {
      date,
      year: { id: req.year.id, name: req.year.name, status: req.year.status },
      holiday,
      sections,
      subjects: subjects.map((r) => ({ ...r, percent: r.total ? Math.round((100 * r.done) / r.total) : 0 })),
    },
  });
});

router.get(
  '/audit',
  requirePerm('audit.view'),
  validate({
    query: z.object({
      userId: z.coerce.number().optional(),
      entityType: z.string().optional(),
      action: z.string().optional(),
      // Comma list of action prefixes, e.g. "attendance,student" (see AUDIT_AREAS).
      areas: z
        .string()
        .optional()
        .transform((v) => (v ? v.split(',').filter((a) => AUDIT_AREAS.includes(a)) : [])),
      page: z.coerce.number().optional(),
      pageSize: z.coerce.number().optional(),
    }),
  }),
  async (req, res) => {
    const { limit, offset } = page(req.v.query);
    const { userId, entityType, action, areas } = req.v.query;
    const where = { schoolId: req.school.id, ...(userId ? { userId } : {}), ...(entityType ? { entityType } : {}), ...(action ? { action } : {}) };
    if (areas.length) where[Op.and] = [{ [Op.or]: areas.map((a) => ({ action: { [Op.like]: `${a}.%` } })) }];
    const { rows, count } = await m.AuditLog.findAndCountAll({
      where,
      include: [{ model: m.User, attributes: ['id', 'name'] }],
      order: [
        ['createdAt', 'DESC'],
        ['id', 'DESC'],
      ],
      limit,
      offset,
    });
    res.json({ data: rows, meta: { total: count } });
  },
);

module.exports = router;
