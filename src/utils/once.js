const { QueryTypes } = require('sequelize');
const sequelize = require('../config/db');
const { badRequest } = require('./errors');

// Runs `work(transaction)` in a transaction. When the client sent an Idempotency-Key it already used in this school,
// nothing runs and the first result comes back: `{ result, repeated: true }`. Keep results to ids and counts, they are
// stored. A second request that arrives while the first still runs waits for it at the INSERT.
async function once(req, work) {
  const key = req.get('Idempotency-Key');
  if (key && !/^[\w-]{8,80}$/.test(key)) throw badRequest('VALIDATION');
  return sequelize.transaction(async (transaction) => {
    if (!key) return { result: await work(transaction), repeated: false };
    const q = (sql, more) =>
      sequelize.query(sql, { replacements: { school: req.school.id, key: `${req.user.id}:${key}`, ...more }, transaction, type: QueryTypes.SELECT });
    const [mine] = await q(`INSERT INTO request_keys (school_id, key) VALUES (:school, :key) ON CONFLICT DO NOTHING RETURNING key`);
    if (!mine) {
      const [{ result }] = await q(`SELECT result FROM request_keys WHERE school_id = :school AND key = :key`);
      return { result, repeated: true };
    }
    const result = await work(transaction);
    await q(`UPDATE request_keys SET result = CAST(:result AS jsonb) WHERE school_id = :school AND key = :key`, { result: JSON.stringify(result) });
    return { result, repeated: false };
  });
}

module.exports = once;
