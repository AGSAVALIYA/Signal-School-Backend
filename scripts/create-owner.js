// Bootstraps an organization, its first school and the owner account (replaces public admin sign-up).
// Usage: npm run create-owner -- --org "Signal Trust" --school "Thane Signal School" --name "Owner Name" --email owner@example.org [--password secret123]
const { Op } = require('sequelize');
const { sequelize, Organization, School, User } = require('../src/db/models');
const { readOptions, ownerFrom, saveOwner } = require('./lib/owner');

(async () => {
  const options = readOptions(process.argv.slice(2), { org: { type: 'string' }, school: { type: 'string' } });
  const [org, school] = [options.org?.trim(), options.school?.trim()];
  if (!org || !school) throw new Error('Required: --org --school --name and --email or --phone');
  const { account, login } = await ownerFrom(options);
  const { email, phone } = account;
  const taken = await User.findOne({ where: { [Op.or]: [...(email ? [{ email }] : []), ...(phone ? [{ phone }] : [])] } });
  if (taken) throw new Error(`${taken.email || taken.phone} already has an account`);
  await sequelize.transaction(async (transaction) => {
    const o = await Organization.create({ name: org }, { transaction });
    const s = await School.create({ organizationId: o.id, name: school }, { transaction });
    await saveOwner(account, [s], transaction);
  });
  console.log(`Owner created. ${login}`);
  await sequelize.close();
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
