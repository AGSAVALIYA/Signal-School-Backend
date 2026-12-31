const router = require('express').Router();
const { Op } = require('sequelize');
const { z } = require('zod');
const m = require('../../db/models');
const validate = require('../../middlewares/validate');
const upload = require('../../middlewares/upload');
const { requirePerm, yearScope } = require('../../middlewares/auth');
const audit = require('../../utils/audit');
const storage = require('../../utils/storage');
const { findInSchool, isStaff, assertYearIdWritable } = require('../../utils/scope');
const { zDate, zMonth } = require('../../utils/dates');
const { page } = require('../../utils/http');
const { badRequest, forbidden, notFound } = require('../../utils/errors');
const { frameOf } = require('../attendance/register.service');
const works = require('./works.service');
const svc = require('./report.service');
const { MOST: MOST_POINTS, pointsOf, savePoints, ratingOf } = require('./points');

const id = z.object({ id: z.coerce.number().int() });
const time = { month: zMonth.optional(), from: zDate.optional(), to: zDate.optional() };

// ---- For teachers: photos of what they taught ----

// One by one and before Save, so that a slow phone sends only the one again that failed.
router.post('/syllabus/photos', requirePerm('syllabus.complete'), upload.image(), async (req, res) => {
  const key = await storage.saveImage(req.file.buffer, `work/${req.school.id}`, { thumb: true, width: 1280, quality: 74 });
  let photo;
  try {
    photo = await m.WorkPhoto.create({ schoolId: req.school.id, key, createdBy: req.user.id });
  } catch (err) {
    await storage.remove(key);
    throw err;
  }
  res.status(201).json({ data: await works.photoDto(photo) });
});

const loadOwn = async (req, workId) => {
  const work = await works.ownWork(req, workId);
  if (!work) throw notFound();
  await assertYearIdWritable(work.academicYearId);
  return work;
};

// Deletes a photo that was not used yet, or one of a work, which keeps at least one.
router.delete('/syllabus/photos/:id', requirePerm('syllabus.complete'), validate({ params: id }), async (req, res) => {
  const photo = await findInSchool(m.WorkPhoto, req.v.params.id, req);
  if (!photo.workId && photo.createdBy !== req.user.id) throw forbidden();
  if (photo.workId) {
    const work = await loadOwn(req, photo.workId);
    if (work.photos.length < 2 && !isStaff(req)) throw badRequest('PHOTOS_NEEDED');
  }
  await photo.destroy();
  await storage.remove(photo.key);
  res.status(204).end();
});

router.get('/syllabus/works/:id', validate({ params: id }), async (req, res) => {
  const work = await findInSchool(m.TaughtWork, req.v.params.id, req, { where: { withdrawnAt: null }, include: works.WITH });
  res.json({ data: await works.plain(work) });
});

// More photos (three at most), or another note.
router.patch(
  '/syllabus/works/:id',
  requirePerm('syllabus.complete'),
  validate({ params: id, body: z.object({ note: z.string().trim().max(1000).nullish(), photoIds: z.array(z.number().int()).max(works.MOST).default([]) }) }),
  async (req, res) => {
    const { note, photoIds } = req.v.body;
    const work = await loadOwn(req, req.v.params.id);
    await m.sequelize.transaction(async (transaction) => {
      // Two phones that add photos at the same moment: one after the other.
      await m.TaughtWork.findByPk(work.id, { transaction, lock: transaction.LOCK.UPDATE });
      const has = await m.WorkPhoto.count({ where: { workId: work.id }, transaction });
      if (has + photoIds.length > works.MOST) throw badRequest('TOO_MANY_FILES', { params: { max: works.MOST } });
      await works.takePhotos(req, work.id, photoIds, transaction);
      if (note !== undefined) await work.update({ note: note || null }, { transaction });
    });
    await audit(req, 'work.update', { entityType: 'work', entityId: work.id, summary: work.content });
    res.json({ data: await works.plain(await work.reload({ include: works.WITH })) });
  },
);

// What I did, newest first.
router.get(
  '/my-work',
  validate({ query: z.object({ ...time, page: z.coerce.number().optional(), pageSize: z.coerce.number().optional() }) }),
  async (req, res) => {
    const { from, to } = frameOf(req.v.query);
    const { limit, offset } = page(req.v.query);
    const { rows, count } = await m.TaughtWork.findAndCountAll({
      where: { schoolId: req.school.id, userId: req.user.id, withdrawnAt: null, taughtOn: { [Op.between]: [from, to] } },
      include: works.WITH,
      order: [
        ['taughtOn', 'DESC'],
        ['id', 'DESC'],
      ],
      distinct: true,
      limit,
      offset,
    });
    res.json({ data: await Promise.all(rows.map(works.plain)), meta: { total: count } });
  },
);

// ---- For the principal and the owner ----
const may = requirePerm('work.review');
const format = z.enum(['json', 'xlsx']).default('json');
const rating = z.number().int().min(1).max(5).nullable();
const remark = z.string().trim().max(2000).nullish();
const send = (res, file) => res.attachment(file.name).type('xlsx').send(file.body);

router.get('/teacher-work', may, yearScope({ required: false }), validate({ query: z.object({ ...time, format }) }), async (req, res) => {
  const frame = frameOf(req.v.query);
  const data = await svc.overview(req, req.year, frame);
  if (req.v.query.format === 'xlsx') return send(res, await svc.overviewFile(req, data, frame));
  return res.json({ data });
});

// The points of the monthly review. They belong to the trust, like the roles: the same in all its schools, and only owners change them.
router.get('/teacher-work/points', may, async (req, res) => res.json({ data: await pointsOf(req) }));
router.put(
  '/teacher-work/points',
  requirePerm('org.manage'),
  validate({
    body: z.object({
      points: z
        .array(z.object({ key: z.string().max(40).nullish(), name: z.string().trim().min(1).max(120).nullish() }))
        .min(1)
        .max(MOST_POINTS),
    }),
  }),
  async (req, res) => {
    const data = await savePoints(req, req.v.body.points);
    await audit(req, 'work.points', { entityType: 'organization', entityId: req.school.organizationId, after: { points: data } });
    res.json({ data });
  },
);

async function member(req, userId) {
  const membership = await m.UserSchool.findOne({ where: { userId, schoolId: req.school.id }, include: [m.User] });
  if (!membership) throw notFound();
  return { user: membership.User, membership: { role: membership.role, staffRoleId: membership.staffRoleId } };
}

router.get('/teacher-work/:id', may, yearScope({ required: false }), validate({ params: id, query: z.object({ ...time, format }) }), async (req, res) => {
  const { user, membership } = await member(req, req.v.params.id);
  const data = await svc.report(req, req.year, frameOf(req.v.query), user, membership);
  if (req.v.query.format === 'xlsx') return send(res, await svc.reportFile(data));
  return res.json({ data });
});

// What the school thinks of one activity. Empty again: as if nobody had looked at it. The audit log says that, not what was written.
router.put('/teacher-work/works/:id', may, validate({ params: id, body: z.object({ rating, remark }) }), async (req, res) => {
  const work = await findInSchool(m.TaughtWork, req.v.params.id, req);
  const { rating: stars, remark: text } = req.v.body;
  const said = Boolean(stars || text);
  await work.update({ rating: stars, remark: text || null, reviewedBy: said ? req.user.id : null, reviewedAt: said ? new Date() : null });
  await audit(req, 'work.review', { entityType: 'work', entityId: work.id, summary: work.content });
  res.json({ data: { id: work.id, rating: work.rating, remark: work.remark, reviewedAt: work.reviewedAt } });
});

// The same for a whole month of a teacher: a remark, and stars and a remark for each point (points.js). Only what is sent changes, so that two people
// can write at the same time.
const point = z.object({ rating, remark });
router.put(
  '/teacher-work/:id/months/:month',
  may,
  validate({
    params: id.extend({ month: zMonth }),
    body: z.object({ rating: rating.optional(), remark, points: z.record(z.string().max(40), point).optional() }),
  }),
  async (req, res) => {
    const { user } = await member(req, req.v.params.id);
    const { month } = req.v.params;
    const { body } = req.v;
    const known = new Set((await pointsOf(req)).map((p) => p.key));
    if (Object.keys(body.points ?? {}).some((key) => !known.has(key))) throw badRequest('VALIDATION', { fields: { points: 'INVALID' } });
    const where = { schoolId: req.school.id, userId: user.id, month };
    const review = await m.sequelize.transaction(async (transaction) => {
      await m.TeacherReview.bulkCreate([where], { ignoreDuplicates: true, transaction });
      const row = await m.TeacherReview.findOne({ where, transaction, lock: transaction.LOCK.UPDATE });
      const points = { ...row.points };
      for (const [key, { rating: stars, remark: text }] of Object.entries(body.points ?? {})) {
        if (stars || text) points[key] = { rating: stars, remark: text || null };
        else delete points[key];
      }
      row.set({ points, reviewedBy: req.user.id });
      if (body.rating !== undefined) row.rating = body.rating;
      if (body.remark !== undefined) row.remark = body.remark || null;
      await (row.rating || row.remark || Object.keys(points).length ? row.save({ transaction }) : row.destroy({ transaction }));
      return row;
    });
    await audit(req, 'work.review_month', { entityType: 'user', entityId: user.id, summary: `${user.name}, ${month}` });
    res.json({ data: { month, rating: ratingOf(review), remark: review.remark, points: review.points } });
  },
);

module.exports = router;
