// A new temporary password for an account, for when nobody in the app can give one: the only owner forgot it.
// Usage: npm run reset-password -- --login 98XXXXXXXX      (the phone number, email or login name)
const { Op } = require('sequelize');
const { sequelize, User } = require('../src/db/models');
const { hashPassword, tempPassword, revokeAll, withUser } = require('../src/modules/auth/auth.service');
const { phoneVariants } = require('../src/utils/phone');

async function resetPassword(login) {
  const id = login?.trim();
  if (!id) throw new Error('Whose? --login 98XXXXXXXX (the phone number, email or login name)');
  const phones = /\p{L}/u.test(id) ? [] : phoneVariants(id);
  const [user, other] = await User.findAll({ where: { [Op.or]: [{ email: id }, { username: id }, ...(phones.length ? [{ phone: phones }] : [])] } });
  if (!user) throw new Error(`Nobody has the login ${id}. Nothing was changed.`);
  if (other) throw new Error(`${id} fits ${user.name} and ${other.name}: use the email or login name. Nothing was changed.`);
  if (user.status !== 'active') throw new Error(`${user.name} is not active. Nothing was changed.`);
  const password = tempPassword();
  const passwordHash = await hashPassword(password);
  await withUser(user.id, async (fresh, transaction) => {
    await fresh.update({ passwordHash, mustChangePassword: true, failedLoginCount: 0, lockedUntil: null }, { transaction });
    await revokeAll(fresh, transaction);
  });
  return `${user.name}: temporary password ${password}  (asks for a new one at the first login; every phone is logged out)`;
}

if (require.main === module) {
  const i = process.argv.indexOf('--login');
  resetPassword(i > 0 ? process.argv[i + 1] : '')
    .then(console.log, (e) => {
      console.error(e.message);
      process.exitCode = 1;
    })
    .finally(() => sequelize.close());
}

module.exports = resetPassword;
