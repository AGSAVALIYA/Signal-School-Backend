const router = require('express').Router();
const { z } = require('zod');
const { Op } = require('sequelize');
const validate = require('../../middlewares/validate');
const { requirePerm, yearScope } = require('../../middlewares/auth');
const { BASE, can, mayManage, permissionsOf, ROLES } = require('../../config/permissions');
const { User, UserSchool, StaffRole, TeacherAssignment, ClassSection, Subject, AuditLog, sequelize } = require('../../db/models');
const auth = require('../auth/auth.service');
const audit = require('../../utils/audit');
const storage = require('../../utils/storage');
const once = require('../../utils/once');
const { findInSchool, assertYearWritable, assertYearIdWritable } = require('../../utils/scope');
const { AppError, badRequest, conflict, forbidden, notFound } = require('../../utils/errors');
const { page, likeSafe, searchTerms } = require('../../utils/http');
const { phoneVariants, isPhone } = require('../../utils/phone');
const { USERNAME } = require('./users.service');
const { rolesOf, withPermissions } = require('../roles/roles.service');

const ROLE = z.enum(ROLES);
// What somebody logs in with: one of these. The login name is for staff without a phone or email of their own.
const LOGINS = ['email', 'phone', 'username'];
const contact = {
  email: z.string().trim().email().max(200).nullish(),
  phone: z.string().trim().refine(isPhone).nullish(),
  username: z.string().trim().toLowerCase().regex(USERNAME).nullish(),
};

// The role that was asked for: a built-in one (`role`), or one of the trust (`staffRoleId`), which stands on a built-in one.
// Nobody gives a role that runs more of the school than they do; only owners make owners.
async function roleToGive(req, { role, staffRoleId }) {
  const roles = await rolesOf(req.school.organizationId);
  const own = staffRoleId && roles.find((r) => r.id === staffRoleId && !r.builtin);
  if (staffRoleId && !own) throw badRequest('VALIDATION', { fields: { role: 'INVALID' } });
  const given = own ? { role: BASE[own.scope], staffRoleId: own.id } : { role, staffRoleId: null };
  const permissions = permissionsOf(given.role, own || roles.find((r) => r.builtin === given.role));
  if ((given.role === 'owner' && req.role !== 'owner') || !mayManage(req, permissions)) throw forbidden();
  return given;
}

// Changing someone's login or password is a way into their account, in every school they work in. So an owner can be
// changed only by an owner, and somebody who also works elsewhere only by an owner or the principal of all those schools.
const assertMayManage = async (req, user, { account = true } = {}) => {
  if (req.role === 'owner') return;
  const [rows, roles] = await Promise.all([
    UserSchool.findAll({ where: { userId: user.id }, attributes: ['schoolId', 'role', 'staffRoleId'], raw: true }),
    rolesOf(user.organizationId),
  ]);
  const theirs = withPermissions(rows, roles);
  if (theirs.some((m) => m.role === 'owner')) throw forbidden();
  const mine = new Map(req.user.memberships.filter((m) => can(m, 'users.manage')).map((m) => [m.schoolId, m]));
  // Somebody who runs more of this school than the one who asks (a role of the trust that only manages staff).
  if (theirs.some((m) => m.schoolId === req.school.id && !mayManage(req, m.permissions))) throw forbidden();
  if (account && theirs.some((m) => !mine.has(m.schoolId) || !mayManage(mine.get(m.schoolId), m.permissions))) throw new AppError(403, 'SHARED_ACCOUNT');
};

// The box to correct: the one that the other account has too.
const taken = (other, { email, username }) => {
  const same = (a, b) => Boolean(a && b) && a.toLowerCase() === b.toLowerCase();
  return { fields: { [same(other.email, email) ? 'email' : same(other.username, username) ? 'username' : 'phone']: 'DUPLICATE' } };
};

// The same phone saved in an older spelling (+91…, 0…) is not a different phone.
const assertLoginFree = async ({ email, phone, username }, exceptId) => {
  const or = [email && { email: email.toLowerCase() }, phone && { phone: phoneVariants(phone) }, username && { username }].filter(Boolean);
  const other = or.length && (await User.findOne({ where: { [Op.or]: or, id: { [Op.ne]: exceptId } }, attributes: ['email', 'username'] }));
  if (other) throw conflict('DUPLICATE', taken(other, { email, username }));
};

// Without any of the three, somebody must not need a login in another school either.
const onlySupportElsewhere = async (userId, schoolId) =>
  !(await UserSchool.count({ where: { userId, schoolId: { [Op.ne]: schoolId }, role: { [Op.ne]: 'support' } } }));

async function userDto(user, schoolId) {
  const m = user.memberships?.find((x) => x.schoolId === schoolId);
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    username: user.username,
    status: user.status,
    role: m?.role,
    staffRoleId: m?.staffRoleId ?? null,
    roleName: m?.StaffRole?.name ?? null, // of a role of the trust; the built-in ones are named by the app
    roleNames: m?.StaffRole?.nameTranslations ?? {},
    lastLoginAt: user.lastLoginAt,
    mustChangePassword: user.mustChangePassword,
    photoUrl: await storage.urlFor(user.photoKey),
    thumbUrl: await storage.thumbUrlFor(user.photoKey),
  };
}

const WITH_ROLE = { model: StaffRole, attributes: ['name', 'nameTranslations'] };
async function memberOrThrow(req, id) {
  const user = await User.findOne({
    where: { id, organizationId: req.school.organizationId },
    include: [{ model: UserSchool, as: 'memberships', where: { schoolId: req.school.id }, include: [WITH_ROLE] }],
  });
  if (!user) throw notFound();
  return user;
}

router.get(
  '/users',
  validate({
    query: z.object({
      role: ROLE.optional(),
      status: z.enum(['active', 'inactive']).optional(),
      q: z.string().trim().max(100).optional(),
      page: z.coerce.number().optional(),
      pageSize: z.coerce.number().optional(),
    }),
  }),
  async (req, res) => {
    const { role, status, q } = req.v.query;
    // The office searches by phone or email too; teachers do not see those, so they cannot search them either.
    const { words, digits } = searchTerms(q ?? '');
    const found = [
      { [Op.and]: words.map((w) => ({ name: { [Op.iLike]: w } })) },
      ...(can(req, 'users.manage')
        ? [
            { email: { [Op.iLike]: `%${likeSafe(q ?? '')}%` } },
            { username: { [Op.iLike]: `%${likeSafe(q ?? '')}%` } },
            digits && { phone: { [Op.like]: `%${digits}%` } },
          ]
        : []),
    ].filter(Boolean);
    const paged = req.v.query.page || req.v.query.pageSize ? page(req.v.query) : null; // pickers need everybody
    const { rows: users, count } = await User.findAndCountAll({
      where: { ...(status ? { status } : {}), ...(q ? { [Op.or]: found } : {}) },
      include: [{ model: UserSchool, as: 'memberships', where: { schoolId: req.school.id, ...(role ? { role } : {}) }, include: [WITH_ROLE] }],
      order: [
        ['name', 'ASC'],
        ['id', 'ASC'],
      ],
      distinct: true,
      ...(paged && { limit: paged.limit, offset: paged.offset }),
    });
    const meta = { total: count };
    // Teachers only need colleagues' names; contact details and login data stay with the office.
    if (!can(req, 'users.manage')) {
      const named = ({ role: of, StaffRole: own } = {}) => ({ role: of, roleName: own?.name ?? null, roleNames: own?.nameTranslations ?? {} });
      return res.json({ data: users.map((u) => ({ id: u.id, name: u.name, ...named(u.memberships[0]), status: u.status })), meta });
    }
    res.json({ data: await Promise.all(users.map((u) => userDto(u, req.school.id))), meta });
  },
);

router.get('/users/:id', requirePerm('users.manage'), async (req, res) => {
  res.json({ data: await userDto(await memberOrThrow(req, req.params.id), req.school.id) });
});

// Creates a user, or links an existing user of the same organization (e.g. a teacher working in two schools).
router.post(
  '/users',
  requirePerm('users.manage'),
  validate({
    body: z
      .object({ name: z.string().trim().min(1).max(100), role: ROLE.optional(), staffRoleId: z.number().int().nullish(), ...contact })
      .refine((b) => b.role || b.staffRoleId, { path: ['role'], message: 'REQUIRED' })
      .refine((b) => b.role === 'support' || LOGINS.some((key) => b[key]), { path: ['email'], message: 'REQUIRED' }),
  }),
  async (req, res) => {
    const { name, email, phone, username } = req.v.body;
    const { role, staffRoleId } = await roleToGive(req, req.v.body);
    let password = null;
    const { result, repeated } = await once(req, async (transaction) => {
      const or = [email && { email: email.toLowerCase() }, phone && { phone: phoneVariants(phone) }].filter(Boolean);
      let user = or.length ? await User.findOne({ where: { [Op.or]: or }, transaction }) : null;
      if (!user && username) {
        // Anybody can come up with the same login name, so it says who somebody is only together with their name.
        user = await User.findOne({ where: { username }, transaction });
        if (user && user.name.toLowerCase() !== name.toLowerCase()) throw badRequest('DUPLICATE', taken(user, { username }));
      }
      if (user && user.organizationId !== req.school.organizationId) throw badRequest('DUPLICATE', taken(user, { email, username }));
      if (!user) {
        const first = auth.tempPassword();
        if (role !== 'support') password = first; // staff who do not teach cannot log in
        user = await User.create(
          { name, email, phone, username, organizationId: req.school.organizationId, passwordHash: await auth.hashPassword(first) },
          { transaction },
        );
      }
      const [membership, created] = await UserSchool.findOrCreate({
        where: { userId: user.id, schoolId: req.school.id },
        defaults: { role, staffRoleId },
        transaction,
      });
      if (!created) throw badRequest('DUPLICATE', taken(user, { email, username }));
      return { id: membership.userId, isNew: Boolean(password) };
    });
    if (!repeated) await audit(req, 'user.create', { entityType: 'user', entityId: result.id, summary: name, after: { role } });
    // The answer with the first password got lost, so nobody knows it: a new one, unless the person is already using the app.
    else if (result.isNew) {
      const again = auth.tempPassword();
      const passwordHash = await auth.hashPassword(again);
      await auth.withUser(result.id, async (fresh, transaction) => {
        if (!fresh.mustChangePassword) return;
        await fresh.update({ passwordHash }, { transaction });
        password = again;
      });
    }
    res.status(201).json({ data: { user: await userDto(await memberOrThrow(req, result.id), req.school.id), tempPassword: password } });
  },
);

router.patch(
  '/users/:id',
  requirePerm('users.manage'),
  validate({
    body: z.object({ name: z.string().trim().min(1).max(100).optional(), role: ROLE.optional(), staffRoleId: z.number().int().nullish(), ...contact }),
  }),
  async (req, res) => {
    const user = await memberOrThrow(req, req.params.id);
    const { role: asked, staffRoleId: askedOwn, ...fields } = req.v.body;
    const membership = user.memberships[0];
    // The form sends the role only when it was changed; the same role again changes nothing.
    const other = askedOwn ? askedOwn !== membership.staffRoleId : asked && (asked !== membership.role || membership.staffRoleId);
    user.set(fields);
    const account = LOGINS.some((key) => user.changed(key)); // role and name open no other school
    await assertMayManage(req, user, { account });
    const given = other ? await roleToGive(req, { role: asked, staffRoleId: askedOwn }) : null;
    // An owner under another name (Project Head) stays an owner: only what the role is called changes, in all schools at once.
    const onlyName = given?.role === 'owner' && membership.role === 'owner';
    // Nobody changes their own role, so a school can never lose its last owner by accident.
    if (given && !onlyName && user.id === req.user.id) throw forbidden();
    const role = given?.role;
    if (!LOGINS.some((key) => user[key]) && !((role ?? membership.role) === 'support' && (await onlySupportElsewhere(user.id, req.school.id))))
      throw badRequest('VALIDATION', { fields: { email: 'REQUIRED' } });
    await assertLoginFree(fields, user.id);
    await sequelize.transaction(async (transaction) => {
      if (onlyName) await UserSchool.update({ staffRoleId: given.staffRoleId }, { where: { userId: user.id, role: 'owner' }, transaction });
      else if (given) await membership.update(given, { transaction });
      await user.save({ transaction });
    });
    if (role === 'support' && (await auth.isSupportOnly(user.id))) await auth.withUser(user.id, auth.revokeAll);
    await audit(req, 'user.update', { entityType: 'user', entityId: user.id, summary: user.name, after: req.v.body });
    res.json({ data: await userDto(await memberOrThrow(req, user.id), req.school.id) });
  },
);

router.post('/users/:id/reset-password', requirePerm('users.manage'), async (req, res) => {
  const user = await memberOrThrow(req, req.params.id);
  await assertMayManage(req, user);
  if (await auth.isSupportOnly(user.id)) throw new AppError(403, 'NO_SCHOOL'); // nobody could log in with it
  const password = auth.tempPassword();
  const passwordHash = await auth.hashPassword(password);
  await auth.withUser(user.id, async (fresh, transaction) => {
    await fresh.update({ passwordHash, mustChangePassword: true, failedLoginCount: 0, lockedUntil: null }, { transaction });
    await auth.revokeAll(fresh, transaction);
  });
  await audit(req, 'user.reset_password', { entityType: 'user', entityId: user.id, summary: user.name });
  res.json({ data: { tempPassword: password } });
});

for (const [action, status] of [
  ['deactivate', 'inactive'],
  ['activate', 'active'],
]) {
  router.post(`/users/:id/${action}`, requirePerm('users.manage'), async (req, res) => {
    const user = await memberOrThrow(req, req.params.id);
    if (user.id === req.user.id) throw forbidden();
    await assertMayManage(req, user);
    await auth.withUser(user.id, async (fresh, transaction) => {
      await fresh.update({ status }, { transaction });
      if (status === 'inactive') await auth.revokeAll(fresh, transaction);
    });
    user.status = status;
    await audit(req, `user.${action}`, { entityType: 'user', entityId: user.id, summary: user.name });
    res.json({ data: await userDto(user, req.school.id) });
  });
}

router.get('/users/:id/activity', requirePerm('audit.view'), async (req, res) => {
  await memberOrThrow(req, req.params.id);
  const { limit, offset } = page(req.query);
  const { rows, count } = await AuditLog.findAndCountAll({
    where: { userId: req.params.id, schoolId: req.school.id },
    order: [
      ['createdAt', 'DESC'],
      ['id', 'DESC'],
    ],
    limit,
    offset,
  });
  res.json({ data: rows, meta: { total: count } });
});

// ---- Teacher assignments (per academic year) ----
router.get(
  '/assignments',
  yearScope(),
  validate({ query: z.object({ userId: z.coerce.number().optional(), classSectionId: z.coerce.number().optional() }).passthrough() }),
  async (req, res) => {
    const { userId, classSectionId } = req.v.query;
    const rows = await TeacherAssignment.findAll({
      where: { schoolId: req.school.id, academicYearId: req.year.id, ...(userId ? { userId } : {}), ...(classSectionId ? { classSectionId } : {}) },
      include: [
        { model: User, attributes: ['id', 'name'] },
        { model: ClassSection, attributes: ['id', 'name'] },
        { model: Subject, attributes: ['id', 'name'] },
      ],
      order: [['id', 'ASC']],
    });
    res.json({ data: rows });
  },
);

router.post(
  '/assignments',
  requirePerm('users.manage'),
  validate({
    body: z.object({
      userId: z.number().int(),
      classSectionId: z.number().int(),
      subjectId: z.number().int().nullish(),
      role: z.enum(['class_teacher', 'subject_teacher']),
    }),
  }),
  async (req, res) => {
    const { userId, classSectionId, subjectId, role } = req.v.body;
    const section = await findInSchool(ClassSection, classSectionId, req);
    const year = await section.getAcademicYear();
    assertYearWritable(year);
    const person = await memberOrThrow(req, userId);
    if (person.memberships[0].role === 'support') throw badRequest('VALIDATION', { fields: { userId: 'INVALID' } });
    if (role === 'subject_teacher' && !subjectId) throw badRequest('VALIDATION', { fields: { subjectId: 'REQUIRED' } });
    if (subjectId) {
      const subject = await findInSchool(Subject, subjectId, req);
      if (subject.classSectionId !== section.id) throw badRequest('VALIDATION', { fields: { subjectId: 'INVALID' } });
    }
    // One class teacher per class: the new one replaces the old one, or nothing changes.
    const row = await sequelize.transaction(async (transaction) => {
      if (role === 'class_teacher') await TeacherAssignment.destroy({ where: { classSectionId, role }, transaction });
      return TeacherAssignment.create(
        { schoolId: req.school.id, academicYearId: year.id, userId, classSectionId, subjectId: role === 'class_teacher' ? null : subjectId, role },
        { transaction },
      );
    });
    await audit(req, 'assignment.create', { entityType: 'assignment', entityId: row.id, summary: `${person.name}, ${section.name}`, after: req.v.body });
    res.status(201).json({ data: row });
  },
);

router.delete('/assignments/:id', requirePerm('users.manage'), async (req, res) => {
  const row = await findInSchool(TeacherAssignment, req.params.id, req, {
    include: [
      { model: User, attributes: ['name'] },
      { model: ClassSection, attributes: ['name'] },
    ],
  });
  await assertYearIdWritable(row.academicYearId);
  await row.destroy();
  await audit(req, 'assignment.delete', {
    entityType: 'assignment',
    entityId: row.id,
    summary: `${row.User.name}, ${row.ClassSection.name}`,
    before: row.toJSON(),
  });
  res.status(204).end();
});

module.exports = router;
