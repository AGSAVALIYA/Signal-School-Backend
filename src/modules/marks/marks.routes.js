const router = require('express').Router();
const { z } = require('zod');
const validate = require('../../middlewares/validate');
const { requirePerm, yearScope } = require('../../middlewares/auth');
const m = require('../../db/models');
const audit = require('../../utils/audit');
const { findInSchool, assertSectionWrite, assertYearWritable } = require('../../utils/scope');
const { AppError, badRequest } = require('../../utils/errors');
const { IN_CLASS } = require('../../utils/enrollment');
const results = require('./results.service');
const forms = require('./forms');
const { childNameAttribute } = require('../../utils/language');

// Postgres returns NUMERIC as text ("42.50"); screens and calculations need a number.
const num = (v) => (v === null || v === undefined ? null : Number(v));

const TERM = z.enum(results.TERMS);

// Grid of all children of a subject's class for one term.
router.get('/marks', validate({ query: z.object({ subjectId: z.coerce.number().int(), term: TERM }).passthrough() }), async (req, res) => {
  const subject = await findInSchool(m.Subject, req.v.query.subjectId, req);
  const enrollments = await m.Enrollment.findAll({
    where: { classSectionId: subject.classSectionId, ...IN_CLASS },
    include: [{ model: m.Student, attributes: ['id', childNameAttribute(), 'grNumber'] }],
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

// ---- The school's own printed card ----
// The children of a class with what is filled in on their cards. `form`: which card the class has, or null.
router.get(
  '/report-forms',
  requirePerm('reports.view'),
  validate({ query: z.object({ sectionId: z.coerce.number().int() }).passthrough() }),
  async (req, res) => {
    const section = await findInSchool(m.ClassSection, req.v.query.sectionId, req, { include: [m.Grade] });
    res.json({ data: await forms.sheet(req, section, forms.formOf(section.Grade.name)) });
  },
);

// Fills in some places of one child's card; the others stay as they are.
router.put(
  '/report-forms',
  requirePerm('marks.write'),
  validate({
    body: z.object({
      enrollmentId: z.number().int(),
      answers: z
        .record(z.string(), z.string().trim().nullable())
        .transform((o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v || null])))
        .refine((o) => Object.keys(o).length <= 1200 && Object.entries(o).every(([place, value]) => forms.fits(place, value))),
    }),
  }),
  async (req, res) => {
    const { enrollmentId, answers } = req.v.body;
    const enrollment = await findInSchool(m.Enrollment, enrollmentId, req, { include: [{ model: m.Student, attributes: ['name'] }, m.AcademicYear] });
    assertYearWritable(enrollment.AcademicYear);
    await assertSectionWrite(req, enrollment.classSectionId);
    const saved = await forms.save(req, enrollment, answers);
    await audit(req, 'report_form.save', { entityType: 'student', entityId: enrollment.studentId, summary: enrollment.Student.name });
    res.json({ data: { answers: saved } });
  },
);

// ---- Results ----
const RESULT_TERM = z.enum([...results.TERMS, results.YEAR]);

// A class: children × subjects with totals. Without `sectionId`: one line per class of the year, and which marks are missing.
// Without `term`: the latest one with a result.
router.get(
  '/results',
  requirePerm('reports.view'),
  yearScope({ required: false }),
  validate({
    query: z
      .object({ sectionId: z.coerce.number().int().optional(), term: RESULT_TERM.optional(), format: z.enum(['json', 'xlsx']).default('json') })
      .passthrough(),
  }),
  async (req, res) => {
    const { sectionId, format } = req.v.query;
    const section = sectionId ? await findInSchool(m.ClassSection, sectionId, req, { include: [m.AcademicYear] }) : null;
    const year = section?.AcademicYear ?? req.year;
    if (!year) throw new AppError(409, 'NO_ACTIVE_YEAR');
    const term = req.v.query.term ?? (await results.latestTerm(req, year));
    if (format === 'json') return res.json({ data: section ? (await results.sheets(req, [section], term))[0] : await results.overview(req, year, term) });
    const { name, body } = await results.file(req, year, section, term);
    return res.attachment(name).type('xlsx').send(body);
  },
);

// Everything the printed report cards of a whole class need.
router.get(
  '/report-cards',
  requirePerm('reports.view'),
  validate({ query: z.object({ sectionId: z.coerce.number().int(), term: RESULT_TERM }).passthrough() }),
  async (req, res) => {
    const section = await findInSchool(m.ClassSection, req.v.query.sectionId, req, { include: [m.AcademicYear] });
    res.json({ data: await results.cards(req, section.AcademicYear, { section }, req.v.query.term) });
  },
);

// The same for one child in one year.
router.get('/report-cards/:studentId', yearScope(), validate({ query: z.object({ term: RESULT_TERM }).passthrough() }), async (req, res) => {
  const student = await findInSchool(m.Student, req.params.studentId, req);
  const enrollment = await m.Enrollment.findOne({ where: { studentId: student.id, academicYearId: req.year.id }, include: [m.ClassSection] });
  if (!enrollment) throw badRequest('VALIDATION');
  const { cards, ...sheet } = await results.cards(req, req.year, { enrollmentId: enrollment.id, section: enrollment.ClassSection }, req.v.query.term);
  res.json({ data: { ...sheet, ...cards[0] } });
});

module.exports = router;
