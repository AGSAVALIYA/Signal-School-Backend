const { QueryTypes } = require('sequelize');
const { sequelize } = require('../../src/db/models');

// How many accounts are not from the demo. With one of them the database is in use, and nothing may wipe it by accident.
async function realAccounts(transaction) {
  const [{ n }] = await sequelize.query(`SELECT count(*)::int AS n FROM users WHERE email IS NULL OR email NOT LIKE '%@demo.test'`, {
    transaction,
    type: QueryTypes.SELECT,
  });
  return n;
}

module.exports = realAccounts;
