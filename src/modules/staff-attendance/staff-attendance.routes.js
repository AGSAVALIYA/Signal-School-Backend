const router = require('express').Router();
const { z } = require('zod');
const m = require('../../db/models');
const validate = require('../../middlewares/validate');
const { requirePerm } = require('../../middlewares/auth');
const { findInSchool } = require('../../utils/scope');
const { zDate, zMonth } = require('../../utils/dates');
const { page } = require('../../utils/http');
const { conflict, notFound } = require('../../utils/errors');
const audit = require('../../utils/audit');
const { frameOf } = require('../attendance/register.service');
const { plainSerial } = require('./machine');
const svc = require('./staffAttendance.service');

// When the staff came and went, from the attendance machine. The machine itself calls at `/iclock/` (iclock.routes.js).
const may = requirePerm('staff.attendance');
const params = z.object({ id: z.coerce.number().int() });
const name = z.string().trim().min(1).max(80);
const serial = z
  .string()
  .transform(plainSerial)
  .refine((v) => /^[\w-]{4,60}$/.test(v), 'INVALID');

router.get(
  '/staff-attendance',
  may,
  validate({
    query: z.object({
      month: zMonth.optional(),
      from: zDate.optional(),
      to: zDate.optional(),
      userId: z.coerce.number().int().optional(),
      format: z.enum(['json', 'xlsx']).default('json'),
    }),
  }),
  async (req, res) => {
    const { userId, format } = req.v.query;
    const data = await svc.register(req, frameOf(req.v.query), userId);
    if (userId && !data.staff.length && !(await m.UserSchool.count({ where: { userId, schoolId: req.school.id } }))) throw notFound();
    if (format === 'json') return res.json({ data });
    const file = await svc.file(data);
    return res.attachment(file.name).type('xlsx').send(file.body);
  },
);

// ---- Machines ----
router.get('/staff-attendance/machines', may, async (req, res) => res.json(await svc.machines(req)));

const inUse = () => conflict('MACHINE_TAKEN', { fields: { serial: 'MACHINE_TAKEN' } });
const free = async (number, id) => {
  const other = await m.StaffMachine.findOne({ where: { serial: number, removedAt: null }, attributes: ['id'] });
  if (other && other.id !== id) throw inUse();
};
// Two people add the same machine at the same moment.
const once = (work) =>
  work.catch((err) => {
    throw err.name === 'SequelizeUniqueConstraintError' ? inUse() : err;
  });

router.post('/staff-attendance/machines', may, validate({ body: z.object({ name, serial }) }), async (req, res) => {
  const { body } = req.v;
  await free(body.serial);
  // A machine that was here before comes back with its people and their links, and sends what is missing.
  const before = await m.StaffMachine.findOne({ where: { schoolId: req.school.id, serial: body.serial }, order: [['id', 'DESC']] });
  const machine = await once(
    before
      ? before.update({ name: body.name, removedAt: null, lastSeenAt: null, problem: null, stamp: '0', fetchAll: true, commands: [] })
      : m.StaffMachine.create({ ...body, schoolId: req.school.id }),
  );
  await audit(req, 'machine.create', { entityType: 'machine', entityId: machine.id, summary: machine.name });
  res.status(201).json({ data: { id: machine.id } });
});

// `fetchAll`: it is asked again for everybody and all old punches.
router.patch(
  '/staff-attendance/machines/:id',
  may,
  validate({ params, body: z.object({ name: name.optional(), serial: serial.optional(), fetchAll: z.literal(true).optional() }) }),
  async (req, res) => {
    const machine = await findInSchool(m.StaffMachine, req.v.params.id, req, { where: { removedAt: null } });
    const { fetchAll, ...body } = req.v.body;
    const other = body.serial && body.serial !== machine.serial;
    if (other) await free(body.serial, machine.id);
    await once(
      machine.update({ ...body, ...(other && { lastSeenAt: null }), ...((fetchAll || other) && { fetchAll: true, commands: [], stamp: '0', problem: null }) }),
    );
    await audit(req, 'machine.update', { entityType: 'machine', entityId: machine.id, summary: machine.name, after: req.v.body });
    res.json({ data: { id: machine.id } });
  },
);

// It is refused from now on. What it sent stays.
router.delete('/staff-attendance/machines/:id', may, validate({ params }), async (req, res) => {
  const machine = await findInSchool(m.StaffMachine, req.v.params.id, req, { where: { removedAt: null } });
  await machine.update({ removedAt: new Date() });
  await audit(req, 'machine.delete', { entityType: 'machine', entityId: machine.id, summary: machine.name });
  res.status(204).end();
});

// ---- Who is who ----
router.get(
  '/staff-attendance/people',
  may,
  validate({
    query: z.object({
      show: z.enum(['open', 'linked', 'ignored', 'all']).default('all'),
      page: z.coerce.number().optional(),
      pageSize: z.coerce.number().optional(),
    }),
  }),
  async (req, res) => res.json(await svc.people(req, { show: req.v.query.show, ...page(req.v.query) })),
);

// Somebody on the machine is this teacher (`userId`), nobody yet (null), or nobody of the staff (`ignored`). All old punches count at once.
router.put(
  '/staff-attendance/people',
  may,
  validate({
    body: z.object({
      links: z
        .array(z.object({ id: z.number().int(), userId: z.number().int().nullable(), ignored: z.boolean().default(false) }))
        .min(1)
        .max(500),
    }),
  }),
  async (req, res) => {
    const { links } = req.v.body;
    const ids = [...new Set(links.map((l) => l.id))];
    const users = [...new Set(links.map((l) => l.userId).filter(Boolean))];
    const [mine, staff] = await Promise.all([
      m.MachinePerson.findAll({ where: { id: ids, schoolId: req.school.id } }),
      m.UserSchool.count({ where: { userId: users, schoolId: req.school.id } }),
    ]);
    if (mine.length !== ids.length || staff !== users.length) throw notFound();
    const row = new Map(mine.map((p) => [p.id, p]));
    await m.sequelize.transaction(async (transaction) => {
      for (const { id, userId, ignored } of links) await row.get(id).update({ userId, ignored: ignored && !userId }, { transaction });
    });
    await audit(req, 'machine.link', {
      entityType: 'machine',
      summary: links.length === 1 ? mine[0].name || mine[0].number : String(links.length),
      after: { links },
    });
    res.json({ data: { linked: links.length } });
  },
);

module.exports = router;
