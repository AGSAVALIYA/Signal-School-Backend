const router = require('express').Router();
const { z } = require('zod');
const validate = require('../../middlewares/validate');
const { requirePerm } = require('../../middlewares/auth');
const { StaffRole, UserSchool, School, sequelize } = require('../../db/models');
const { BASE, EDITABLE, OFFERED, scopeOf, standard, permissionsOf, mayManage } = require('../../config/permissions');
const { rolesOf } = require('./roles.service');
const { LANGUAGES, suggest } = require('./translate.service');
const audit = require('../../utils/audit');
const once = require('../../utils/once');
const { bump } = require('../../utils/cache');
const { conflict, notFound } = require('../../utils/errors');

// Roles belong to the trust: the same in all its schools, and only owners change them.
const manage = requirePerm('org.manage');
const ALL = ['owner', ...EDITABLE, 'support'];

const inTrust = (req) => ({ model: School, attributes: [], where: { organizationId: req.school.organizationId }, required: true });

// Every role with what it may do. `mayGive`: whether the person who asks can give it to somebody.
async function list(req) {
  const [own, counts] = await Promise.all([
    rolesOf(req.school.organizationId, { order: [['name', 'ASC']] }),
    UserSchool.findAll({
      attributes: ['role', 'staffRoleId', [sequelize.fn('count', sequelize.fn('DISTINCT', sequelize.col('user_id'))), 'people']],
      include: [inTrust(req)],
      group: ['role', 'staffRoleId'],
      raw: true,
    }),
  ]);
  const peopleWith = (fits) => counts.filter(fits).reduce((sum, c) => sum + Number(c.people), 0);
  const row = (role, r, rest) => {
    const permissions = permissionsOf(role, r);
    return { role, permissions, mayGive: mayManage(req, permissions), ...rest };
  };
  return [
    ...ALL.map((role) => {
      const changed = own.find((r) => r.builtin === role);
      return row(role, changed, {
        id: null,
        name: null,
        nameTranslations: {},
        scope: scopeOf(role),
        ...(EDITABLE.includes(role) && { standard: standard(role) }),
        people: peopleWith((c) => c.role === role && !c.staffRoleId),
      });
    }),
    ...own
      .filter((r) => !r.builtin)
      .map((r) =>
        row(BASE[r.scope], r, {
          id: r.id,
          name: r.name,
          nameTranslations: r.nameTranslations,
          scope: r.scope,
          people: peopleWith((c) => c.staffRoleId === r.id),
        }),
      ),
  ];
}

router.get('/roles', requirePerm('users.manage'), async (req, res) => res.json({ data: { roles: await list(req), offered: OFFERED } }));

const permissions = z.array(z.enum(OFFERED.school)).max(50).default([]);
const name = z.string().trim().min(1).max(60);
// Empty ones are left out: there the name itself is shown.
const nameTranslations = z
  .partialRecord(z.enum(LANGUAGES), z.string().trim().max(60).nullable())
  .transform((all) => Object.fromEntries(Object.entries(all).filter(([, s]) => s)))
  .optional();
const scope = z.enum(['classes', 'school', 'trust']);
const fits = (b) => !b.scope || !b.permissions || b.permissions.every((p) => OFFERED[b.scope].includes(p));
// A role 'trust' has every right by itself.
const rowOf = ({ permissions: list_, ...b }) => ({ ...b, permissions: b.scope === 'trust' ? {} : asMap(list_) });
const asMap = (list_) => Object.fromEntries(list_.map((p) => [p, true]));

// Answers that everybody shares can show a role's name.
async function forget(req) {
  const schools = await School.findAll({ where: { organizationId: req.school.organizationId }, attributes: ['id'], raw: true });
  schools.forEach((s) => bump(s.id));
}

async function assertNameFree(req, wanted, exceptId = 0) {
  const other = (await rolesOf(req.school.organizationId)).find((r) => r.name?.toLowerCase() === wanted.toLowerCase() && r.id !== exceptId);
  if (other) throw conflict('DUPLICATE', { fields: { name: 'DUPLICATE' } });
}

async function ownRole(req, id) {
  const row = await StaffRole.findOne({ where: { id: Number(id) || 0, organizationId: req.school.organizationId, builtin: null } });
  if (!row) throw notFound();
  return row;
}

// The name of a role in the other languages, to be read and corrected before it is saved. Empty when nobody could translate it.
router.post('/roles/translate', manage, validate({ body: z.object({ name, language: z.enum(LANGUAGES).default('en') }) }), async (req, res) =>
  res.json({ data: await suggest(req.v.body.name, req.v.body.language) }),
);

// What a built-in role may do. Kept is only what differs from the standard, so that rights that come with a later version follow it.
router.put('/roles/:role', manage, validate({ params: z.object({ role: z.enum(EDITABLE) }), body: z.object({ permissions }) }), async (req, res) => {
  const { role } = req.v.params;
  const usual = standard(role);
  const wanted = req.v.body.permissions;
  const differs = Object.fromEntries(OFFERED[scopeOf(role)].filter((p) => wanted.includes(p) !== usual.includes(p)).map((p) => [p, wanted.includes(p)]));
  const where = { organizationId: req.school.organizationId, builtin: role };
  await sequelize.transaction(async (transaction) => {
    await StaffRole.destroy({ where, transaction });
    if (Object.keys(differs).length) await StaffRole.create({ ...where, permissions: differs }, { transaction });
  });
  await audit(req, 'role.update', { entityType: 'role', after: { role, permissions: wanted } });
  await forget(req);
  res.json({ data: (await list(req)).find((r) => r.role === role && !r.id) });
});

router.post(
  '/roles',
  manage,
  validate({ body: z.object({ name, nameTranslations, scope, permissions }).refine(fits, { path: ['permissions'], message: 'INVALID' }) }),
  async (req, res) => {
    const b = req.v.body;
    const { result, repeated } = await once(req, async (transaction) => {
      await assertNameFree(req, b.name);
      const row = await StaffRole.create({ ...rowOf(b), organizationId: req.school.organizationId }, { transaction });
      return { id: row.id };
    });
    if (!repeated) await audit(req, 'role.create', { entityType: 'role', entityId: result.id, summary: b.name, after: b });
    res.status(201).json({ data: (await list(req)).find((r) => r.id === result.id) });
  },
);

router.patch(
  '/roles/:id',
  manage,
  validate({ body: z.object({ name, nameTranslations, scope, permissions }).refine(fits, { path: ['permissions'], message: 'INVALID' }) }),
  async (req, res) => {
    const row = await ownRole(req, req.params.id);
    const b = req.v.body;
    await assertNameFree(req, b.name, row.id);
    // Nobody becomes an owner, or stops being one, by the change of a role they have: a trust could lose its last owner.
    if (b.scope !== row.scope && [b.scope, row.scope].includes('trust') && (await UserSchool.count({ where: { staffRoleId: row.id } })))
      throw conflict('IN_USE');
    await sequelize.transaction(async (transaction) => {
      await row.update(rowOf(b), { transaction });
      await UserSchool.update({ role: BASE[b.scope] }, { where: { staffRoleId: row.id }, transaction });
    });
    await audit(req, 'role.update', { entityType: 'role', entityId: row.id, summary: row.name, after: b });
    await forget(req);
    res.json({ data: (await list(req)).find((r) => r.id === row.id) });
  },
);

router.delete('/roles/:id', manage, async (req, res) => {
  const row = await ownRole(req, req.params.id);
  if (await UserSchool.count({ where: { staffRoleId: row.id } })) throw conflict('IN_USE');
  await row.destroy();
  await audit(req, 'role.delete', { entityType: 'role', entityId: row.id, summary: row.name });
  res.status(204).end();
});

module.exports = router;
