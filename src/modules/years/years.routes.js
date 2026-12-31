const router = require('express').Router();
const { z } = require('zod');
const { QueryTypes } = require('sequelize');
const validate = require('../../middlewares/validate');
const { requirePerm } = require('../../middlewares/auth');
const { AcademicYear, ClassSection, sequelize } = require('../../db/models');
const audit = require('../../utils/audit');
const { findInSchool, assertYearWritable } = require('../../utils/scope');
const { badRequest } = require('../../utils/errors');
const { zDate: date } = require('../../utils/dates');
const svc = require('./rollover.service');
const { numberClasses, settleYears, unplaced, changeYear, discardYear, inUse } = require('./years.service');

const manage = requirePerm('years.manage');
// Why a child leaves when the year changes (the same list as everywhere else; the column accepts nothing else).
const reason = z.enum(['migrated', 'dropped_out', 'transferred', 'tc_issued', 'other']).nullish();
const yearBody = z
  .object({ name: z.string().trim().min(1).max(30), startDate: date, endDate: date })
  .refine((b) => b.startDate < b.endDate, { path: ['endDate'], message: 'END_BEFORE_START' });

router.get('/academic-years', async (req, res) => {
  const rows = await sequelize.query(
    `SELECT y.id, y.name, y.start_date AS "startDate", y.end_date AS "endDate", y.status, y.unlocked_until AS "unlockedUntil",
       (SELECT count(*) FROM class_sections s WHERE s.academic_year_id = y.id)::int AS "sectionCount",
       (SELECT count(*) FROM enrollments e WHERE e.academic_year_id = y.id AND e.status NOT IN ('left', 'transferred'))::int AS "studentCount",
       y.status = 'planned' AND NOT ${inUse('y.id')} AS "canDiscard"
     FROM academic_years y WHERE y.school_id = :s ORDER BY y.start_date DESC`,
    { replacements: { s: req.school.id }, type: QueryTypes.SELECT },
  );
  res.json({ data: rows });
});

router.post('/academic-years', manage, validate({ body: yearBody }), async (req, res) => {
  const year = await sequelize.transaction(async (transaction) => {
    await svc.assertNoOverlap(req.school.id, req.v.body.startDate, req.v.body.endDate, transaction);
    return AcademicYear.create({ ...req.v.body, schoolId: req.school.id, status: 'planned' }, { transaction });
  });
  await audit(req, 'year.create', { entityType: 'year', entityId: year.id, summary: year.name });
  await settleYears(req.school.id);
  res.status(201).json({ data: await year.reload() });
});

router.patch('/academic-years/:id', manage, validate({ body: yearBody }), async (req, res) => {
  const year = await findInSchool(AcademicYear, req.params.id, req);
  assertYearWritable(year);
  await sequelize.transaction(async (transaction) => {
    await svc.assertNoOverlap(req.school.id, req.v.body.startDate, req.v.body.endDate, transaction, year.id);
    await changeYear(year, req.v.body, transaction);
  });
  await audit(req, 'year.update', { entityType: 'year', entityId: year.id, summary: year.name, after: req.v.body });
  await settleYears(req.school.id);
  res.json({ data: await year.reload() });
});

router.delete('/academic-years/:id', manage, async (req, res) => {
  const year = await findInSchool(AcademicYear, req.params.id, req);
  await sequelize.transaction((transaction) => discardYear(year, transaction));
  await audit(req, 'year.delete', { entityType: 'year', entityId: year.id, summary: year.name });
  res.status(204).end();
});

// Temporary write access to a closed year for corrections; always audited with a reason.
router.post(
  '/academic-years/:id/unlock',
  manage,
  validate({ body: z.object({ minutes: z.number().int().min(5).max(240), reason: z.string().trim().min(3).max(300) }) }),
  async (req, res) => {
    const year = await findInSchool(AcademicYear, req.params.id, req);
    if (year.status !== 'closed') throw badRequest('VALIDATION');
    await year.update({ unlockedUntil: new Date(Date.now() + req.v.body.minutes * 60000) });
    await audit(req, 'year.unlock', { entityType: 'year', entityId: year.id, summary: `${year.name}: ${req.v.body.reason}` });
    res.json({ data: year });
  },
);

// Ends such a time, or the month after a year in which its results can still be entered.
router.post('/academic-years/:id/lock', manage, async (req, res) => {
  const year = await findInSchool(AcademicYear, req.params.id, req);
  if (year.status !== 'closed') throw badRequest('VALIDATION');
  await year.update({ unlockedUntil: null });
  await audit(req, 'year.lock', { entityType: 'year', entityId: year.id, summary: year.name });
  res.json({ data: year });
});

// ---- Rollover ----
router.post(
  '/academic-years/rollover/preview',
  manage,
  validate({ body: z.object({ sourceYearId: z.number().int(), name: z.string().trim().min(1).max(30), startDate: date, endDate: date }) }),
  async (req, res) => {
    const { sourceYearId, ...meta } = req.v.body;
    res.json({ data: await svc.buildPlan(req.school.id, sourceYearId, meta) });
  },
);

const planSchema = z.object({
  idempotencyKey: z.string().min(8).max(100),
  plan: z.object({
    sourceYearId: z.number().int(),
    name: z.string().trim().min(1).max(30),
    startDate: date,
    endDate: date,
    copy: z.object({ subjects: z.boolean(), syllabus: z.boolean(), assignments: z.boolean() }),
    sections: z
      .array(
        z.object({
          key: z.string(),
          sourceId: z.number().int().nullish(),
          likeId: z.number().int().nullish(),
          gradeId: z.number().int(),
          name: z.string().trim().min(1).max(100),
          include: z.boolean(),
        }),
      )
      .max(500),
    promotions: z
      .array(
        z.object({
          enrollmentId: z.number().int(),
          action: z.enum(['promote', 'detain', 'leave', 'graduate']),
          targetKey: z.string().nullish(),
          reason,
        }),
      )
      .max(20000),
  }),
});

router.post('/academic-years/rollover', manage, validate({ body: planSchema }), async (req, res) => {
  const { plan, idempotencyKey } = req.v.body;
  if (plan.startDate >= plan.endDate) throw badRequest('VALIDATION', { fields: { endDate: 'INVALID' } });
  const summary = await svc.applyPlan(req.school.id, req.user.id, plan, idempotencyKey);
  const current = await settleYears(req.school.id);
  summary.activated = current.id === summary.academicYearId;
  await audit(req, 'year.rollover', { entityType: 'year', entityId: summary.academicYearId, summary: plan.name, after: summary });
  res.status(201).json({ data: summary });
});

// Children who are at the school but have no class in this year, in the shape of the wizard's plan.
router.get('/academic-years/:id/unplaced', manage, async (req, res) => {
  res.json({ data: await unplaced(await findInSchool(AcademicYear, req.params.id, req)) });
});

// Gives them one (or notes that they left or finished).
router.post(
  '/academic-years/:id/promotions',
  manage,
  validate({
    body: z.object({
      items: z
        .array(
          z.object({
            enrollmentId: z.number().int(),
            action: z.enum(['promote', 'detain', 'leave', 'graduate']),
            targetSectionId: z.number().int().nullish(),
            reason,
          }),
        )
        .min(1)
        .max(5000),
    }),
  }),
  async (req, res) => {
    const year = await findInSchool(AcademicYear, req.params.id, req);
    assertYearWritable(year);
    const { items } = req.v.body;
    const wanted = [...new Set(items.map((i) => i.targetSectionId).filter(Boolean))];
    if (wanted.length && (await ClassSection.count({ where: { id: wanted, academicYearId: year.id } })) !== wanted.length) throw badRequest('ROLLOVER_INVALID');
    const counts = await sequelize.transaction(async (transaction) => {
      const done = await svc.applyPromotions(items, { targetYear: year, transaction });
      if (year.status === 'active') await numberClasses(year, transaction);
      return done;
    });
    const processed = Object.values(counts).reduce((a, b) => a + b, 0);
    await audit(req, 'year.promotions', { entityType: 'year', entityId: year.id, summary: year.name, after: { count: processed } });
    res.json({ data: { processed } });
  },
);

module.exports = router;
