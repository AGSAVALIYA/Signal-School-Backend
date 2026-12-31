const router = require('express').Router();
const { z } = require('zod');
const validate = require('../../middlewares/validate');
const { requirePerm, yearScope } = require('../../middlewares/auth');
const { cacheResponse } = require('../../utils/cache');
const m = require('../../db/models');
const audit = require('../../utils/audit');
const { findInSchool, assertSectionWrite, assertYearWritable, isStaff } = require('../../utils/scope');
const { badRequest } = require('../../utils/errors');
const { zDate, todayIn } = require('../../utils/dates');
const works = require('../teacher-work/works.service');
const svc = require('./syllabus.service');

const zMonthNumber = z.coerce.number().int().min(1).max(12);
const content = z.string().trim().min(1).max(500);
const topicIds = z.array(z.number().int()).min(1).max(500);
const today = (req) => todayIn(req.school.timezone);

// Every subject of the year: this month (or `month`), what is still open from earlier months, the whole year.
router.get(
  '/syllabus/progress',
  yearScope(),
  validate({ query: z.object({ month: zMonthNumber.optional() }) }),
  cacheResponse('syllabus-progress'),
  async (req, res) => {
    const month = req.v.query.month ?? svc.monthNow(req.year, today(req));
    const [data, months] = await Promise.all([svc.progress(req.year, today(req), { month }), svc.glance(req.year, today(req))]);
    res.json({ data, meta: { month, months } });
  },
);

// The topics of one month: of a class, or of all subjects the person teaches.
router.get(
  '/syllabus/plan',
  yearScope(),
  validate({ query: z.object({ month: zMonthNumber.optional(), sectionId: z.coerce.number().int().optional() }) }),
  cacheResponse('syllabus-plan', { perUser: true }),
  async (req, res) => {
    const { sectionId } = req.v.query;
    if (sectionId) await findInSchool(m.ClassSection, sectionId, req);
    res.json({ data: await svc.plan(req, req.year, today(req), req.v.query) });
  },
);

const load = async (req, id) => {
  const subject = await findInSchool(m.Subject, id, req, { include: [{ model: m.ClassSection, attributes: ['id', 'name'] }] });
  return { subject, year: await m.AcademicYear.findByPk(subject.academicYearId) };
};

router.get('/syllabus/subjects/:id', async (req, res) => {
  const { subject, year } = await load(req, req.params.id);
  res.json({ data: await svc.subjectPlan(subject, year) });
});

// Saves the plan of a subject for the whole year; `alsoFor`: the same plan for this subject in other classes.
router.put(
  '/syllabus/subjects/:id',
  requirePerm('syllabus.edit'),
  validate({
    body: z.object({
      topics: z.array(z.object({ id: z.number().int().optional(), month: z.number().int().min(1).max(12), content })).max(2000),
      alsoFor: z.array(z.number().int()).max(100).default([]),
    }),
  }),
  async (req, res) => {
    const { subject, year } = await load(req, req.params.id);
    assertYearWritable(year);
    const { topics, alsoFor } = req.v.body;
    const others = [];
    for (const id of new Set(alsoFor))
      others.push(await findInSchool(m.Subject, id, req, { include: [{ model: m.ClassSection, attributes: ['id', 'name'] }] }));
    for (const x of [subject, ...others]) await assertSectionWrite(req, x.classSectionId, x.id); // a role with only the own classes
    if (others.some((x) => x.id === subject.id || x.academicYearId !== year.id)) throw badRequest('VALIDATION', { fields: { alsoFor: 'INVALID' } });
    await svc.save(subject, others, topics);
    const classes = [subject, ...others].map((x) => x.ClassSection.name).join(', ');
    await audit(req, 'syllabus.save', { entityType: 'subject', entityId: subject.id, summary: `${subject.name}, ${classes}` });
    res.json({ data: await svc.subjectPlan(subject, year) });
  },
);

// What stands in the activity log: "Multiplication, Std 3, Std 4", or the first of many topics.
const summaryOf = (topics) => {
  const names = [...new Set(topics.map((t) => t.content))];
  const classes = [...new Set(topics.map((t) => t.sectionName))].join(', ');
  return `${names[0]}${names.length > 1 ? ` (+${names.length - 1})` : ''}, ${classes}`;
};

// Topics are ticked in one go: a teacher often teaches several classes together.
router.post(
  '/syllabus/taught',
  requirePerm('syllabus.complete'),
  validate({
    body: z.object({
      topicIds,
      date: zDate.optional(),
      teacherId: z.number().int().optional(),
      photoIds: z.array(z.number().int()).max(works.MOST).default([]),
      note: z.string().trim().max(1000).nullish(),
    }),
  }),
  async (req, res) => {
    const { photoIds, note } = req.v.body;
    const topics = await svc.topicsToTick(req, req.v.body.topicIds);
    const fresh = topics.filter((t) => !t.taught);
    const activities = new Set(fresh.map(works.keyOf)).size;
    // Photos belong to one activity. Teachers have to add them; a principal who fills in for somebody may not have any.
    if (photoIds.length && activities > 1) throw badRequest('VALIDATION', { fields: { photoIds: 'INVALID' } });
    if (activities && !isStaff(req) && !photoIds.length) throw badRequest('PHOTOS_NEEDED', { fields: { photoIds: 'REQUIRED' } });
    const year = await m.AcademicYear.findByPk(topics[0].yearId);
    assertYearWritable(year);
    const date = req.v.body.date || today(req);
    if (date > today(req)) throw badRequest('DATE_IN_FUTURE');
    if (req.v.body.date && (date < year.startDate || date > year.endDate)) throw badRequest('DATE_OUTSIDE_YEAR');
    let completedBy = req.user.id;
    if (req.v.body.teacherId && isStaff(req)) {
      const member = await m.UserSchool.findOne({ where: { userId: req.v.body.teacherId, schoolId: req.school.id } });
      if (!member) throw badRequest('VALIDATION', { fields: { teacherId: 'INVALID' } });
      completedBy = member.userId;
    }
    await svc.markTaught(req, topics, { date, completedBy, photoIds, note });
    await audit(req, 'syllabus.complete', { entityType: 'topic', entityId: topics[0].id, summary: summaryOf(topics), after: { count: topics.length, date } });
    res.json({ data: { count: topics.length, date } });
  },
);

router.post('/syllabus/not-taught', requirePerm('syllabus.complete'), validate({ body: z.object({ topicIds }) }), async (req, res) => {
  const topics = await svc.topicsToTick(req, req.v.body.topicIds);
  assertYearWritable(await m.AcademicYear.findByPk(topics[0].yearId));
  await svc.unmark(req, topics);
  const undone = topics.filter((t) => t.taught);
  if (undone.length)
    await audit(req, 'syllabus.uncomplete', { entityType: 'topic', entityId: undone[0].id, summary: summaryOf(undone), after: { count: undone.length } });
  res.json({ data: { count: undone.length } });
});

module.exports = router;
