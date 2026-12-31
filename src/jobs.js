const { QueryTypes } = require('sequelize');
const sequelize = require('./config/db');
const logger = require('./utils/logger');
const { removeUnused } = require('./modules/teacher-work/works.service');
const { settleDueYears } = require('./modules/years/years.service');

const SIX_HOURS = 6 * 3600 * 1000;
const FIVE_MINUTES = 5 * 60 * 1000;

// Housekeeping: audit retention (2 years) expired refresh tokens, used request keys, photos that were uploaded and never used.
async function runMaintenance() {
  try {
    await sequelize.query(`DELETE FROM audit_logs WHERE created_at < now() - interval '2 years'`, { type: QueryTypes.DELETE });
    await sequelize.query(`DELETE FROM refresh_tokens WHERE expires_at < now() - interval '7 days'`, { type: QueryTypes.DELETE });
    await sequelize.query(`DELETE FROM request_keys WHERE created_at < now() - interval '7 days'`, { type: QueryTypes.DELETE });
    await removeUnused();
  } catch (err) {
    logger.error({ err }, 'maintenance failed');
  }
}

// A prepared academic year starts on its first day, a few minutes after midnight of the school.
async function startDueYears() {
  try {
    await settleDueYears();
  } catch (err) {
    logger.error({ err }, 'starting academic years failed');
  }
}

function startJobs() {
  setInterval(runMaintenance, SIX_HOURS).unref();
  setInterval(startDueYears, FIVE_MINUTES).unref();
  startDueYears(); // the server may have been off on that day
}

module.exports = { startJobs, runMaintenance, startDueYears };
