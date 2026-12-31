const jwt = require('jsonwebtoken');
const { Op } = require('sequelize');
const JWT_KEY = require('../config/jwtKey');
const { can } = require('../config/permissions');
const { User, UserSchool, StaffRole, School, AcademicYear } = require('../db/models');
const { rolesOf, withPermissions } = require('../modules/roles/roles.service');
const { AppError, forbidden } = require('../utils/errors');

const unauth = (code = 'UNAUTHENTICATED') => new AppError(401, code);

// Who is asking (user + memberships), their school and its year were 3 of the ~5 queries of a typical request. They are
// kept for 5 s as plain rows; whatever is changed through the models drops them at once (hooks below).
const TTL = 5000;
function memory() {
  const map = new Map();
  let changes = 0;
  return {
    async get(key, load) {
      const hit = map.get(key);
      if (hit && hit.exp > Date.now()) return hit.value;
      const before = changes;
      const value = await load();
      // Read while something was being changed: it may be the old row, which must not be remembered.
      if (before !== changes) return value;
      if (map.size >= 2000) map.delete(map.keys().next().value);
      map.set(key, { value, exp: Date.now() + TTL });
      return value;
    },
    // Without a key: everything.
    forget(key) {
      changes += 1;
      if (key === undefined) map.clear();
      else map.delete(key);
    },
  };
}
const cached = { users: memory(), schools: memory(), years: memory() };
const forgetUser = (id) => cached.users.forget(id);
const forgetAll = () => Object.values(cached).forEach((c) => c.forget());
for (const [model, memo, key] of [
  [User, cached.users, 'id'],
  [UserSchool, cached.users, 'userId'],
  [StaffRole, cached.users, null], // everybody with this role
  [School, cached.schools, 'id'],
  [AcademicYear, cached.years, null],
]) {
  // Others see the change only when its transaction is through, so what they read until then is forgotten as well.
  const changed = (id, options) => {
    memo.forget(id);
    options?.transaction?.afterCommit(() => memo.forget(id));
  };
  for (const hook of ['afterSave', 'afterDestroy']) model.addHook(hook, (row, options) => changed(key ? row[key] : undefined, options));
  for (const hook of ['afterBulkUpdate', 'afterBulkDestroy']) model.addHook(hook, (options) => changed(undefined, options));
  model.addHook('afterBulkCreate', (_rows, options) => changed(undefined, options));
}

// `update()` writes only what differs from the row in hand. A remembered row can be up to 5 s old (another API process
// changed it), so it is read again first; otherwise changing something back would be taken for "nothing to do".
function build(Model, row) {
  if (!row) return row;
  const record = Model.build(row, { isNewRecord: false, raw: true });
  record.update = async (values, options) => {
    await record.reload({ transaction: options?.transaction });
    return Model.prototype.update.call(record, values, options);
  };
  return record;
}

async function authenticate(req, _res, next) {
  const [scheme, token] = (req.headers.authorization || '').split(' ');
  if (scheme !== 'Bearer' || !token) throw unauth();
  let payload;
  try {
    payload = jwt.verify(token, JWT_KEY, { algorithms: ['HS256'] });
  } catch (e) {
    throw unauth(e.name === 'TokenExpiredError' ? 'SESSION_EXPIRED' : 'UNAUTHENTICATED');
  }
  const found = await cached.users.get(payload.sub, async () => {
    const user = await User.findByPk(payload.sub, { raw: true });
    if (!user) return null;
    // Being on the staff list of a school without teaching there (`support`) opens nothing.
    const [memberships, roles] = await Promise.all([
      UserSchool.findAll({ where: { userId: user.id, role: { [Op.ne]: 'support' } }, raw: true }),
      rolesOf(user.organizationId),
    ]);
    return { user, memberships: withPermissions(memberships, roles) };
  });
  if (!found || found.user.status !== 'active' || found.user.tokenVersion !== payload.tv) throw unauth('SESSION_EXPIRED');
  req.user = build(User, found.user);
  req.user.memberships = found.memberships;
  next();
}

// Resolves the school for this request from X-School-Id (or the user's default membership).
async function schoolScope(req, _res, next) {
  const memberships = req.user.memberships;
  if (!memberships.length) throw new AppError(403, 'NO_SCHOOL');
  const wanted = Number(req.headers['x-school-id']) || null;
  const m = wanted ? memberships.find((x) => x.schoolId === wanted) : memberships.find((x) => x.isDefault) || memberships[0];
  if (!m) throw forbidden();
  const school = build(School, await cached.schools.get(m.schoolId, () => School.findByPk(m.schoolId, { raw: true })));
  if (!school || school.status !== 'active') throw forbidden();
  req.school = school;
  req.role = m.role;
  req.permissions = m.permissions;
  next();
}

// Resolves the academic year from X-Academic-Year / ?academicYearId, defaulting to the active year.
const yearScope = ({ required = true } = {}) =>
  async function resolveYear(req, _res, next) {
    const wanted = Number(req.headers['x-academic-year'] || req.query.academicYearId) || null;
    const where = wanted ? { id: wanted, schoolId: req.school.id } : { schoolId: req.school.id, status: 'active' };
    req.year = build(AcademicYear, await cached.years.get(`${req.school.id}:${wanted || 'active'}`, () => AcademicYear.findOne({ where, raw: true })));
    if (!req.year && (wanted || required)) throw wanted ? new AppError(404, 'NOT_FOUND') : new AppError(409, 'NO_ACTIVE_YEAR');
    next();
  };

const requirePerm = (perm) =>
  function checkPermission(req, _res, next) {
    if (!can(req, perm)) throw forbidden();
    next();
  };

module.exports = { authenticate, schoolScope, yearScope, requirePerm, forgetUser, forgetAll };
