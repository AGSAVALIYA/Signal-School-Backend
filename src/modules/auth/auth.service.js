const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { Op } = require('sequelize');
const env = require('../../config/env');
const { User, UserSchool, School, RefreshToken, sequelize } = require('../../db/models');
const { AppError } = require('../../utils/errors');
const storage = require('../../utils/storage');
const { phoneVariants } = require('../../utils/phone');
const { rolesOf, withPermissions } = require('../roles/roles.service');
const { hashPassword, verifyPassword, needsRehash } = require('../../utils/passwords');
const JWT_KEY = require('../../config/jwtKey');

const MAX_FAILED = 10;
const LOCK_MINUTES = 15;
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

// Compared against when the account does not exist, so response time does not reveal which logins are valid.
const DUMMY_HASH = hashPassword('signal-school-timing-guard');
// On a bad network the answer to a refresh gets lost and the phone asks again with the old token: within this time it
// simply gets a new pair. The same token presented later means it was copied: end every session of that user.
const REUSE_GRACE_MS = 60 * 1000;

// Readable temporary password (no 0/O/1/l confusion) that can be read out or written down.
function tempPassword(length = 10) {
  const chars = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from(crypto.randomBytes(length), (b) => chars[b % chars.length]).join('');
}

async function issueTokens(user, transaction) {
  const accessToken = jwt.sign({ sub: user.id, tv: user.tokenVersion }, JWT_KEY, { expiresIn: env.ACCESS_TOKEN_TTL, algorithm: 'HS256' });
  const refreshToken = crypto.randomBytes(48).toString('base64url');
  await RefreshToken.create(
    { userId: user.id, tokenHash: sha256(refreshToken), expiresAt: new Date(Date.now() + env.REFRESH_TOKEN_DAYS * 86400000) },
    { transaction },
  );
  return { accessToken, refreshToken };
}

// Everything that hands out or ends sessions holds the user's row, so a login or refresh that runs at the same moment as
// a password reset cannot leave a session behind.
const withUser = (id, work) =>
  sequelize.transaction(async (transaction) =>
    work(await User.scope('withSecret').findByPk(id, { transaction, lock: transaction.LOCK.NO_KEY_UPDATE }), transaction),
  );

async function meDto(userId) {
  const user = await User.findByPk(userId, {
    include: [
      { model: UserSchool, as: 'memberships', include: [{ model: School, attributes: ['id', 'name', 'defaultLanguage', 'look', 'logoKey', 'status'] }] },
    ],
  });
  const roles = await rolesOf(user.organizationId);
  const may = (m) => withPermissions([{ role: m.role, staffRoleId: m.staffRoleId }], roles)[0];
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    username: user.username,
    preferredLanguage: user.preferredLanguage,
    look: user.look,
    mustChangePassword: user.mustChangePassword,
    photoUrl: await storage.urlFor(user.photoKey),
    thumbUrl: await storage.thumbUrlFor(user.photoKey),
    schools: await Promise.all(
      user.memberships
        .filter((m) => m.School.status === 'active' && m.role !== 'support')
        .map(async (m) => ({
          id: m.School.id,
          name: m.School.name,
          role: m.role,
          roleName: may(m).roleName,
          roleNames: may(m).roleNames,
          permissions: may(m).permissions,
          isDefault: m.isDefault,
          defaultLanguage: m.School.defaultLanguage,
          look: m.School.look,
          logoUrl: await storage.urlFor(m.School.logoKey),
        })),
    ),
  };
}

// Staff who do not teach in any of their schools: they are only on the list and have no login.
async function isSupportOnly(userId, transaction) {
  const memberships = await UserSchool.findAll({ where: { userId }, attributes: ['role'], raw: true, transaction });
  return memberships.length > 0 && memberships.every((m) => m.role === 'support');
}

async function login(identifier, password) {
  const id = identifier.trim();
  const phones = /\p{L}/u.test(id) ? [] : phoneVariants(id); // the login name "asha.98…" is not that phone number
  const matches = await User.scope('withSecret').findAll({
    where: { [Op.or]: [{ email: id.toLowerCase() }, { username: id.toLowerCase() }, { phone: phones }] },
    limit: 5,
  });
  // Numbers saved before 1.1 may carry +91 or 0; the plainest spelling wins if two accounts ever share a number.
  const user = matches.sort((a, b) => phones.indexOf(a.phone) - phones.indexOf(b.phone))[0];
  if (!user) {
    await verifyPassword(password, await DUMMY_HASH);
    throw new AppError(401, 'INVALID_CREDENTIALS');
  }
  if (user.lockedUntil && user.lockedUntil > new Date()) throw new AppError(429, 'ACCOUNT_LOCKED');
  if (!(await verifyPassword(password, user.passwordHash))) {
    // Counted in one statement: many guesses at the same moment are many failures, not one.
    await sequelize.query(
      `UPDATE users SET failed_login_count = CASE WHEN failed_login_count + 1 >= :max THEN 0 ELSE failed_login_count + 1 END,
         locked_until = CASE WHEN failed_login_count + 1 >= :max THEN now() + make_interval(mins => :minutes) ELSE locked_until END WHERE id = :id`,
      { replacements: { id: user.id, max: MAX_FAILED, minutes: LOCK_MINUTES } },
    );
    throw new AppError(401, 'INVALID_CREDENTIALS');
  }
  if (user.status !== 'active') throw new AppError(403, 'ACCOUNT_INACTIVE');
  if (await isSupportOnly(user.id)) throw new AppError(403, 'NO_SCHOOL');
  const rehashed = needsRehash(user.passwordHash) && (await hashPassword(password));
  const tokens = await withUser(user.id, async (fresh, transaction) => {
    if (fresh.passwordHash !== user.passwordHash || fresh.status !== 'active') throw new AppError(401, 'INVALID_CREDENTIALS'); // changed meanwhile
    if (fresh.lockedUntil && fresh.lockedUntil > new Date()) throw new AppError(429, 'ACCOUNT_LOCKED');
    await fresh.update({ failedLoginCount: 0, lockedUntil: null, lastLoginAt: new Date(), ...(rehashed && { passwordHash: rehashed }) }, { transaction });
    return issueTokens(fresh, transaction);
  });
  return { ...tokens, user: await meDto(user.id) };
}

async function refresh(token) {
  const where = { tokenHash: sha256(token || ''), expiresAt: { [Op.gt]: new Date() } };
  const found = await RefreshToken.findOne({ where });
  if (!found) throw new AppError(401, 'SESSION_EXPIRED');
  const tokens = await withUser(found.userId, async (user, transaction) => {
    const row = await RefreshToken.findOne({ where, transaction }); // as it is now that nobody else can change it
    if (!row || !user || user.status !== 'active') return null;
    // Ended by logout, password change or reset (never rotated): an old device waking up, not an attack.
    if (row.revokedAt && !row.rotatedAt) return null;
    if (row.revokedAt && Date.now() - new Date(row.revokedAt).getTime() > REUSE_GRACE_MS) {
      await revokeAll(user, transaction);
      return null;
    }
    const now = new Date();
    if (!row.revokedAt) await row.update({ revokedAt: now, rotatedAt: now }, { transaction });
    return issueTokens(user, transaction);
  });
  if (!tokens) throw new AppError(401, 'SESSION_EXPIRED');
  return tokens;
}

const logout = (token) => RefreshToken.update({ revokedAt: new Date() }, { where: { tokenHash: sha256(token || ''), revokedAt: null } });

// Invalidates every session of the user (password change, reset, deactivation). Runs in the transaction of the change
// that made it necessary.
async function revokeAll(user, transaction) {
  await user.increment('tokenVersion', { transaction });
  const forget = () => require('../../middlewares/auth').forgetUser(user.id); // increment() runs no model hooks
  transaction.afterCommit(forget);
  await RefreshToken.update({ revokedAt: new Date() }, { where: { userId: user.id, revokedAt: null }, transaction });
  await RefreshToken.update({ rotatedAt: null }, { where: { userId: user.id, rotatedAt: { [Op.ne]: null } }, transaction });
}

// `session` is the user as the request was authenticated, possibly from the 5-second cache of this process.
async function changePassword(session, current, next) {
  const user = await User.scope('withSecret').findByPk(session.id);
  if (user.tokenVersion !== session.tokenVersion) throw new AppError(401, 'SESSION_EXPIRED');
  // With a temporary password there is nothing to ask: this session was just opened with it.
  if (!user.mustChangePassword && !(await verifyPassword(current || '', user.passwordHash)))
    throw new AppError(400, 'WRONG_PASSWORD', { fields: { currentPassword: 'WRONG' } });
  if (await verifyPassword(next, user.passwordHash)) throw new AppError(400, 'VALIDATION', { fields: { newPassword: 'SAME_PASSWORD' } });
  const passwordHash = await hashPassword(next);
  return withUser(user.id, async (fresh, transaction) => {
    if (fresh.tokenVersion !== session.tokenVersion) throw new AppError(401, 'SESSION_EXPIRED');
    await fresh.update({ passwordHash, mustChangePassword: false }, { transaction });
    await revokeAll(fresh, transaction);
    await fresh.reload({ transaction });
    return issueTokens(fresh, transaction);
  });
}

module.exports = { hashPassword, tempPassword, login, refresh, logout, withUser, revokeAll, changePassword, meDto, issueTokens, isSupportOnly };
