// Fresh schema for every test run, in one database per Jest worker (missing ones are created).
module.exports = async ({ maxWorkers }) => {
  const { databaseUrl } = require('./env');
  const { Sequelize } = require('sequelize');
  const migrator = require('../src/db/migrator');

  const admin = new Sequelize(databaseUrl(1), { logging: false });
  for (let worker = 1; worker <= maxWorkers; worker += 1) {
    const name = new URL(databaseUrl(worker)).pathname.slice(1);
    const [found] = await admin.query('SELECT 1 FROM pg_database WHERE datname = :name', { replacements: { name } });
    if (!found.length) await admin.query(`CREATE DATABASE "${name}"`);
    const db = new Sequelize(databaseUrl(worker), { logging: false });
    await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await migrator.up(db);
    await db.close();
  }
  await admin.close();
};
