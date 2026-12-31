const router = require('express').Router();
const { z } = require('zod');
const { QueryTypes } = require('sequelize');
const validate = require('../../middlewares/validate');
const { requirePerm } = require('../../middlewares/auth');
const upload = require('../../middlewares/upload');
const { Organization, School, UserSchool, sequelize } = require('../../db/models');
const storage = require('../../utils/storage');
const once = require('../../utils/once');
const { isPhone } = require('../../utils/phone');
const audit = require('../../utils/audit');
const { notFound, conflict } = require('../../utils/errors');
const { inClass, countedDay } = require('../../utils/enrollment');
const { todayIn } = require('../../utils/dates');
const { lookSchema } = require('./look');

const text = z.string().trim().max(300);
// An emptied box means "not known".
const filled = (rule) =>
  text
    .transform((v) => v || null)
    .refine((v) => !v || rule(v))
    .nullish();
const schoolFields = z.object({
  name: text.min(1).optional(),
  address: text.nullish(),
  contactNumber: filled(isPhone),
  location: text.nullish(),
  udiseCode: filled((v) => /^\d{11}$/.test(v)),
  defaultLanguage: z.enum(['en', 'hi', 'mr', 'gu']).optional(),
  grPrefix: z.string().max(20).optional(),
  attendanceEditDays: z.number().int().min(0).max(60).optional(),
  // At least one day of the week is a school day.
  weeklyOffs: z
    .array(z.number().int().min(0).max(6))
    .refine((days) => new Set(days).size < 7)
    .optional(),
  look: lookSchema.optional(),
});

const schoolDto = async (s) => ({ ...s.toJSON(), logoUrl: await storage.urlFor(s.logoKey) });

router.get('/organization', async (req, res) => {
  res.json({ data: await Organization.findByPk(req.school.organizationId) });
});

router.patch(
  '/organization',
  requirePerm('org.manage'),
  validate({ body: z.object({ name: text.min(1).optional(), headOffice: text.nullish(), contactNumber: text.nullish() }) }),
  async (req, res) => {
    const org = await Organization.findByPk(req.school.organizationId);
    await org.update(req.v.body);
    await audit(req, 'organization.update', { entityType: 'organization', entityId: org.id, after: req.v.body });
    res.json({ data: org });
  },
);

// Owner overview across all schools of the organization.
router.get('/organization/summary', requirePerm('org.manage'), async (req, res) => {
  const rows = await sequelize.query(
    `SELECT s.id, s.name, s.status,
       (SELECT count(*) FROM enrollments e JOIN academic_years y ON y.id = e.academic_year_id AND y.status = 'active'
          WHERE e.school_id = s.id AND ${inClass('e')})::int AS students,
       (SELECT count(*) FROM user_schools us JOIN users u ON u.id = us.user_id AND u.status = 'active'
          WHERE us.school_id = s.id AND us.role = 'teacher')::int AS teachers,
       (SELECT round(100.0 * sum(present_count + late_count) / nullif(sum(present_count + late_count + absent_count + leave_count), 0))
          FROM attendance_sessions a WHERE a.school_id = s.id AND a.date > current_date - 30 AND ${countedDay('a', 's.id')})::int AS attendance_rate_30d,
       (SELECT round(100.0 * count(tc.id) / nullif(count(t.id), 0))
          FROM topics t JOIN subjects sb ON sb.id = t.subject_id AND t.month = extract(month FROM now() AT TIME ZONE s.timezone)
          JOIN academic_years y ON y.id = sb.academic_year_id AND y.status = 'active'
          LEFT JOIN topic_completions tc ON tc.topic_id = t.id WHERE t.school_id = s.id)::int AS syllabus_percent
     FROM schools s WHERE s.organization_id = :org ORDER BY s.name`,
    { replacements: { org: req.school.organizationId }, type: QueryTypes.SELECT },
  );
  res.json({ data: rows, meta: { date: todayIn(req.school.timezone) } });
});

router.post('/schools', requirePerm('org.manage'), validate({ body: schoolFields.extend({ name: text.min(1) }) }), async (req, res) => {
  const { result, repeated } = await once(req, async (transaction) => {
    const s = await School.create({ ...req.v.body, organizationId: req.school.organizationId }, { transaction });
    // Every owner of the organization gets access to the new school.
    const owners = await UserSchool.findAll({
      where: { role: 'owner' },
      include: [{ model: School, where: { organizationId: req.school.organizationId }, attributes: [] }],
      transaction,
    });
    // Under the name that their role has in the other schools (Project Head).
    const names = new Map([[req.user.id, null], ...owners.map((o) => [o.userId, o.staffRoleId])]);
    await UserSchool.bulkCreate(
      [...names].map(([userId, staffRoleId]) => ({ userId, schoolId: s.id, role: 'owner', staffRoleId })),
      { transaction, ignoreDuplicates: true },
    );
    return { id: s.id };
  });
  const school = await School.findByPk(result.id);
  if (!repeated) await audit(req, 'school.create', { entityType: 'school', entityId: school.id, summary: school.name });
  res.status(201).json({ data: await schoolDto(school) });
});

// Fresh from the database: the next register number changes with every admission.
router.get('/school', async (req, res) => res.json({ data: await schoolDto(await req.school.reload()) }));

router.patch(
  '/school',
  requirePerm('school.manage'),
  validate({ body: schoolFields.extend({ status: z.enum(['active', 'archived']).optional() }) }),
  async (req, res) => {
    if (req.v.body.status && req.role !== 'owner') delete req.v.body.status;
    const before = (await req.school.reload()).toJSON();
    await sequelize.transaction(async (transaction) => {
      if (req.v.body.status === 'archived') {
        // Nobody can work in an archived school, and only from another one can it be opened again. So the owner keeps an
        // open school of their own. All rows are held: two schools archived at the same moment see each other.
        const open = await School.findAll({
          where: { organizationId: req.school.organizationId, status: 'active' },
          attributes: ['id'],
          order: [['id', 'ASC']],
          lock: transaction.LOCK.NO_KEY_UPDATE,
          transaction,
        });
        const theirs = new Set(req.user.memberships.filter((m) => m.role === 'owner').map((m) => m.schoolId));
        if (!open.some((s) => s.id !== req.school.id && theirs.has(s.id))) throw conflict('LAST_SCHOOL');
      }
      await req.school.update(req.v.body, { transaction });
    });
    await audit(req, 'school.update', { entityType: 'school', entityId: req.school.id, before, after: req.v.body });
    res.json({ data: await schoolDto(req.school) });
  },
);

router.post('/school/logo', requirePerm('school.manage'), upload.image('logo'), async (req, res) => {
  await storage.replaceImage({ buffer: req.file.buffer, oldKey: req.school.logoKey, folder: `schools/${req.school.id}` }, (logoKey) =>
    req.school.update({ logoKey }),
  );
  await audit(req, 'school.update', { entityType: 'school', entityId: req.school.id, after: { logo: true } });
  res.json({ data: await schoolDto(req.school) });
});

// Opens an archived school again (from any other school of the trust).
router.post('/schools/:id/restore', requirePerm('org.manage'), async (req, res) => {
  const school = await School.findOne({ where: { id: req.params.id, organizationId: req.school.organizationId } });
  if (!school) throw notFound();
  await school.update({ status: 'active' });
  await audit(req, 'school.restore', { entityType: 'school', entityId: school.id, summary: school.name });
  res.json({ data: await schoolDto(school) });
});

router.get('/schools', async (req, res) => {
  const where = req.role === 'owner' ? { organizationId: req.school.organizationId } : { id: req.user.memberships.map((m) => m.schoolId) };
  const schools = await School.findAll({ where, order: [['name', 'ASC']] });
  if (!schools.length) throw notFound();
  res.json({ data: await Promise.all(schools.map(schoolDto)) });
});

module.exports = router;
