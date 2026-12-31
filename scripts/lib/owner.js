// The owner account of a new installation: the same rules for create-owner.js and load-school.js.
const { parseArgs } = require('node:util');
const { User, UserSchool } = require('../../src/db/models');
const { hashPassword, tempPassword } = require('../../src/modules/auth/auth.service');
const { isPhone, normalizePhone } = require('../../src/utils/phone');

const text = { type: 'string' };

// --name, --email, --phone, --password and the options of the script itself. A misspelt one is an error, not ignored.
const readOptions = (argv, own = {}) => parseArgs({ args: argv, options: { name: text, email: text, phone: text, password: text, ...own } }).values;

// Checks what was typed. Without --password a temporary one is made, which must be changed at the first login.
async function ownerFrom(options) {
  const [name, email, phone] = ['name', 'email', 'phone'].map((k) => options[k]?.trim() || undefined);
  if (!name || !(email || phone)) throw new Error('The owner is missing: --name "Full Name" and --phone 98XXXXXXXX (or --email) are needed');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('--email is not an email address');
  if (phone && !isPhone(phone)) throw new Error('--phone is not a phone number');
  if (options.password && options.password.length < 8) throw new Error('--password needs at least 8 characters');
  const password = options.password || tempPassword();
  return {
    account: { name, email, phone: phone && normalizePhone(phone), passwordHash: await hashPassword(password), mustChangePassword: !options.password },
    login: `Login: ${email || phone}  Password: ${password}${options.password ? '' : '  (temporary: asks for a new one at the first login)'}`,
  };
}

// Owner of all these schools; the first one opens after the login.
async function saveOwner(account, schools, transaction) {
  const user = await User.create({ ...account, organizationId: schools[0].organizationId }, { transaction });
  await UserSchool.bulkCreate(
    schools.map((s, i) => ({ userId: user.id, schoolId: s.id, role: 'owner', isDefault: i === 0 })),
    { transaction },
  );
}

module.exports = { readOptions, ownerFrom, saveOwner };
