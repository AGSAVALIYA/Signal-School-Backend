const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { Op } = require('sequelize');
const env = require('../../config/env');
const { User, UserSchool, School, RefreshToken } = require('../../db/models');
const { AppError } = require('../../utils/errors');
const storage = require('../../utils/storage');
const { phoneVariants } = require('../../utils/phone');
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

// Readable temporary password (no 0/O/1/l confusion) for sharing over the phone or WhatsApp.
function tempPassword(length = 10) {
  const chars = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from(crypto.randomBytes(length), (b) => chars[b % chars.length]).join('');
}

async function issueTokens(user) {
  const accessToken = jwt.sign({ sub: user.id, tv: user.tokenVersion }, JWT_KEY, { expiresIn: env.ACCESS_TOKEN_TTL, algorithm: 'HS256' });
  const refreshToken = crypto.randomBytes(48).toString('base64url');
  await RefreshToken.create({
    userId: user.id,
    tokenHash: sha256(refreshToken),
    expiresAt: new Date(Date.now() + env.REFRESH_TOKEN_DAYS * 86400000),
  });
  return { accessToken, refreshToken };
}

async function meDto(userId) {
  const user = await User.findByPk(userId, {
    include: [{ model: UserSchool, as: 'memberships', include: [{ model: School, attributes: ['id', 'name', 'defaultLanguage', 'theme', 'status'] }] }],
  });
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    preferredLanguage: user.preferredLanguage,
    mustChangePassword: user.mustChangePassword,
    photoUrl: await storage.urlFor(user.photoKey),
    thumbUrl: await storage.thumbUrlFor(user.photoKey),
    schools: user.memberships
      .filter((m) => m.School.status === 'active')
      .map((m) => ({
        id: m.School.id,
        name: m.School.name,
        role: m.role,
        isDefault: m.isDefault,
        defaultLanguage: m.School.defaultLanguage,
        theme: m.School.theme,
      })),
  };
}

async function login(identifier, password) {
  const id = identifier.trim();
  const phones = phoneVariants(id);
  const matches = await User.scope('withSecret').findAll({ where: { [Op.or]: [{ email: id.toLowerCase() }, { phone: phones }] }, limit: 5 });
  // Numbers saved before 1.1 may carry +91 or 0; the plainest spelling wins if two accounts ever share a number.
  const user = matches.sort((a, b) => phones.indexOf(a.phone) - phones.indexOf(b.phone))[0];
  if (!user) {
    await verifyPassword(password, await DUMMY_HASH);
    throw new AppError(401, 'INVALID_CREDENTIALS');
  }
  if (user.lockedUntil && user.lockedUntil > new Date()) throw new AppError(429, 'ACCOUNT_LOCKED');
  if (!(await verifyPassword(password, user.passwordHash))) {
    const failed = user.failedLoginCount + 1;
    await user.update({
      failedLoginCount: failed >= MAX_FAILED ? 0 : failed,
      lockedUntil: failed >= MAX_FAILED ? new Date(Date.now() + LOCK_MINUTES * 60000) : null,
    });
    throw new AppError(401, 'INVALID_CREDENTIALS');
  }
  if (user.status !== 'active') throw new AppError(403, 'ACCOUNT_INACTIVE');
  await user.update({
    failedLoginCount: 0,
    lockedUntil: null,
    lastLoginAt: new Date(),
    ...(needsRehash(user.passwordHash) && { passwordHash: await hashPassword(password) }),
  });
  return { ...(await issueTokens(user)), user: await meDto(user.id) };
}

async function refresh(token) {
  const row = await RefreshToken.findOne({ where: { tokenHash: sha256(token || ''), expiresAt: { [Op.gt]: new Date() } } });
  if (!row) throw new AppError(401, 'SESSION_EXPIRED');
  const user = await User.findByPk(row.userId);
  if (row.revokedAt && Date.now() - new Date(row.revokedAt).getTime() > REUSE_GRACE_MS) {
    if (user) await revokeAll(user);
    throw new AppError(401, 'SESSION_EXPIRED');
  }
  // Ended by logout, password change or reset: no second chance.
  if ((row.revokedAt && !row.rotatedAt) || !user || user.status !== 'active') throw new AppError(401, 'SESSION_EXPIRED');
  const now = new Date();
  await RefreshToken.update({ revokedAt: now, rotatedAt: now }, { where: { id: row.id, revokedAt: null } });
  return issueTokens(user);
}

const logout = (token) => RefreshToken.update({ revokedAt: new Date() }, { where: { tokenHash: sha256(token || ''), revokedAt: null } });

// Invalidates every session of the user (password change, reset, deactivation).
async function revokeAll(user, transaction) {
  await user.increment('tokenVersion', { transaction });
  require('../../middlewares/auth').forgetUser(user.id); // increment() runs no model hooks
  await RefreshToken.update({ revokedAt: new Date() }, { where: { userId: user.id, revokedAt: null }, transaction });
  await RefreshToken.update({ rotatedAt: null }, { where: { userId: user.id, rotatedAt: { [Op.ne]: null } }, transaction });
}

async function changePassword(userId, current, next) {
  const user = await User.scope('withSecret').findByPk(userId);
  // With a temporary password there is nothing to ask: this session was just opened with it.
  if (!user.mustChangePassword && !(await verifyPassword(current || '', user.passwordHash)))
    throw new AppError(400, 'WRONG_PASSWORD', { fields: { currentPassword: 'WRONG' } });
  if (await verifyPassword(next, user.passwordHash)) throw new AppError(400, 'VALIDATION', { fields: { newPassword: 'SAME_PASSWORD' } });
  await user.update({ passwordHash: await hashPassword(next), mustChangePassword: false });
  await revokeAll(user);
  await user.reload();
  return issueTokens(user);
}

module.exports = { hashPassword, tempPassword, login, refresh, logout, revokeAll, changePassword, meDto, issueTokens };
