const router = require('express').Router();
const { z } = require('zod');
const { QueryTypes } = require('sequelize');
const validate = require('../../middlewares/validate');
const { requirePerm, yearScope } = require('../../middlewares/auth');
const m = require('../../db/models');
const audit = require('../../utils/audit');
const storage = require('../../utils/storage');
const { findInSchool, assertSectionWrite, assertYearWritable } = require('../../utils/scope');
const { badRequest } = require('../../utils/errors');
const { PRESENT } = require('../attendance/attendance.service');
const { IN_CLASS, countedDay } = require('../../utils/enrollment');

// Postgres returns NUMERIC as text ("42.50"); screens and calculations need a number.
const num = (v) => (v === null || v === undefined ? null : Number(v));

const TERM = z.enum(['S1', 'S2', 'ANNUAL']);

// Grid of all children of a subject's class for one term.
router.get('/marks', validate({ query: z.object({ subjectId: z.coerce.number().int(), term: TERM }).passthrough() }), async (req, res) => {
  const subject = await findInSchool(m.Subject, req.v.query.subjectId, req);
  const enrollments = await m.Enrollment.findAll({
    where: { classSectionId: subject.classSectionId, ...IN_CLASS },
    include: [{ model: m.Student, attributes: ['id', 'name', 'grNumber'] }],
    order: [
      ['rollNumber', 'ASC NULLS LAST'],
      [m.Student, 'name', 'ASC'],
    ],
  });
  const entries = await m.ReportEntry.findAll({ where: { subjectId: subject.id, term: req.v.query.term } });
  const byEnrollment = Object.fromEntries(entries.map((e) => [e.enrollmentId, e]));
  res.json({
    data: {
      subject,
      term: req.v.query.term,
      rows: enrollments.map((e) => {
        const r = byEnrollment[e.id];
        return {
          enrollmentId: e.id,
          studentId: e.studentId,
          name: e.Student.name,
          rollNumber: e.rollNumber,
          grade: r?.grade ?? '',
          marks: num(r?.marks),
          maxMarks: num(r?.maxMarks),
          remarks: r?.remarks ?? '',
        };
      }),
    },
  });
});

router.put(
  '/marks',
  requirePerm('marks.write'),
  validate({
    body: z.object({
      subjectId: z.number().int(),
      term: TERM,
      entries: z
        .array(
          z
            .object({
              enrollmentId: z.number().int(),
              grade: z.string().trim().max(5).nullish(),
              marks: z.number().min(0).max(1000).nullish(),
              maxMarks: z.number().min(1).max(1000).nullish(),
              remarks: z.string().trim().max(500).nullish(),
            })
            .refine((e) => e.marks == null || e.maxMarks == null || e.marks <= e.maxMarks, { path: ['marks'], message: 'MORE_THAN_MAX' }),
        )
        .max(500),
    }),
  }),
  async (req, res) => {
    const { subjectId, term, entries } = req.v.body;
    const subject = await findInSchool(m.Subject, subjectId, req, { include: [{ model: m.ClassSection, attributes: ['name'] }] });
    assertYearWritable(await m.AcademicYear.findByPk(subject.academicYearId));
    await assertSectionWrite(req, subject.classSectionId, subject.id);
    const byChild = new Map(entries.map((e) => [e.enrollmentId, e])); // one row per child; the last one wins
    if ((await m.Enrollment.count({ where: { id: [...byChild.keys()], classSectionId: subject.classSectionId } })) !== byChild.size)
      throw badRequest('VALIDATION');
    // One statement for the whole class. A field that was not sent keeps its saved value.
    const saved = await m.ReportEntry.findAll({ where: { subjectId, term, enrollmentId: [...byChild.keys()] }, raw: true });
    const before = new Map(saved.map(({ enrollmentId, grade, marks, maxMarks, remarks }) => [enrollmentId, { grade, marks, maxMarks, remarks }]));
    await m.ReportEntry.bulkCreate(
      [...byChild.values()].map((e) => ({
        ...(before.get(e.enrollmentId) ?? { grade: null, marks: null, maxMarks: null, remarks: null }),
        ...e,
        subjectId,
        term,
        schoolId: req.school.id,
        academicYearId: subject.academicYearId,
        enteredBy: req.user.id,
      })),
      {
        updateOnDuplicate: ['grade', 'marks', 'maxMarks', 'remarks', 'enteredBy', 'updatedAt'],
        conflictAttributes: ['enrollmentId', 'subjectId', 'term'],
        returning: false,
      },
    );
    await audit(req, 'marks.save', { entityType: 'subject', entityId: subject.id, summary: `${subject.name}, ${subject.ClassSection.name}`, after: { term } });
    res.json({ data: { saved: entries.length } });
  },
);

// Everything a printable report card needs for one student, one year and one term.
router.get('/report-cards/:studentId', yearScope(), validate({ query: z.object({ term: TERM }).passthrough() }), async (req, res) => {
  const student = await findInSchool(m.Student, req.params.studentId, req);
  const enrollment = await m.Enrollment.findOne({ where: { studentId: student.id, academicYearId: req.year.id }, include: [m.ClassSection] });
  if (!enrollment) throw badRequest('VALIDATION');
  const subjects = await m.sequelize.query(
    `SELECT sb.name AS subject, r.grade, r.marks::float AS marks, r.max_marks::float AS "maxMarks", r.remarks
     FROM subjects sb LEFT JOIN report_entries r ON r.subject_id = sb.id AND r.enrollment_id = :e AND r.term = :t
     WHERE sb.class_section_id = :c ORDER BY sb.sort_order, sb.name`,
    { replacements: { e: enrollment.id, t: req.v.query.term, c: enrollment.classSectionId }, type: QueryTypes.SELECT },
  );
  // Counted in SQL (index on enrollment_id) instead of loading a year of rows.
  const [att] = await m.sequelize.query(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE status IN (:present))::int AS present FROM attendance a
     WHERE a.enrollment_id = :e AND ${countedDay('a')}`,
    { replacements: { e: enrollment.id, present: PRESENT, s: req.school.id }, type: QueryTypes.SELECT },
  );
  const { present } = att;
  res.json({
    data: {
      school: { name: req.school.name, address: req.school.address, logoUrl: await storage.urlFor(req.school.logoKey) },
      year: { id: req.year.id, name: req.year.name },
      term: req.v.query.term,
      student: {
        id: student.id,
        name: student.name,
        grNumber: student.grNumber,
        dob: student.dob,
        estimatedBirthYear: student.estimatedBirthYear,
        guardianName: student.guardianName || student.fatherName || student.motherName,
        photoUrl: await storage.urlFor(student.photoKey),
      },
      section: enrollment.ClassSection.name,
      rollNumber: enrollment.rollNumber,
      subjects,
      attendance: { present, total: att.total, percent: att.total ? Math.round((100 * present) / att.total) : null },
    },
  });
});

module.exports = router;
