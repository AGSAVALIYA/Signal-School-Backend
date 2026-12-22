// Bootstraps an organization, its first school and the owner account (replaces public admin sign-up).
// Usage: npm run create-owner -- --org "Signal Trust" --school "Thane Signal School" --name "Owner Name" --email owner@example.org [--password secret123]
const { Op } = require('sequelize');
const { sequelize, Organization, School, User, UserSchool } = require('../src/db/models');
const { hashPassword, tempPassword } = require('../src/modules/auth/auth.service');

const { normalizePhone } = require('../src/utils/phone');

const arg = (k) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > -1 ? process.argv[i + 1] : undefined;
};

(async () => {
  const [org, school, name, email] = ['org', 'school', 'name', 'email'].map((k) => arg(k)?.trim());
  const phone = normalizePhone(arg('phone')) || undefined;
  if (!org || !school || !name || !(email || phone)) throw new Error('Required: --org --school --name and --email or --phone');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('--email is not an email address');
  if (arg('password') && arg('password').length < 8) throw new Error('--password needs at least 8 characters');
  const taken = await User.findOne({ where: { [Op.or]: [...(email ? [{ email }] : []), ...(phone ? [{ phone }] : [])] } });
  if (taken) throw new Error(`${taken.email || taken.phone} already has an account`);
  const password = arg('password') || tempPassword();
  await sequelize.transaction(async (transaction) => {
    const o = await Organization.create({ name: org }, { transaction });
    const s = await School.create({ organizationId: o.id, name: school }, { transaction });
    const u = await User.create(
      { organizationId: o.id, name, email, phone, passwordHash: await hashPassword(password), mustChangePassword: !arg('password') },
      { transaction },
    );
    await UserSchool.create({ userId: u.id, schoolId: s.id, role: 'owner', isDefault: true }, { transaction });
  });
  console.log(`Owner created. Login: ${email || phone}  Password: ${password}`);
  await sequelize.close();
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
