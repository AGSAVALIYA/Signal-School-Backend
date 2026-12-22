const { MemoryStore, ipKeyGenerator } = require('express-rate-limit');
const { AppError } = require('../utils/errors');
const logger = require('../utils/logger');

const MAX_WAITING = 200;

// Limits wrong logins per IP address, not logins: forty teachers starting the day behind the school's one address must
// all get in. A login that is still being checked might fail, so no more run at once than failures are left; the others
// wait their turn (milliseconds) instead of being refused. A guesser gets `limit` tries per window, however fast they ask.
module.exports = function loginGuard({ limit, windowMs, store }) {
  const failures = store ?? new MemoryStore();
  failures.init({ windowMs });
  const busy = new Map(); // ip → { here, running, waiting: [resolve] }

  const failed = async (key) => {
    try {
      return (await failures.get(key))?.totalHits ?? 0;
    } catch (err) {
      logger.warn({ err: err.message }, 'login limit not available'); // Redis away: accounts still lock after 10 failures
      return 0;
    }
  };

  return async function guardLogin(req, res, next) {
    const key = ipKeyGenerator(req.ip);
    const at = busy.get(key) ?? { here: 0, running: 0, waiting: [] };
    busy.set(key, at);
    at.here += 1;
    const leave = () => {
      at.here -= 1;
      if (!at.here) busy.delete(key);
      at.waiting.splice(0).forEach((go) => go()); // each looks again whether it may run
    };
    for (;;) {
      const count = await failed(key);
      if (count >= limit || at.here > MAX_WAITING) {
        leave();
        throw new AppError(429, 'RATE_LIMITED');
      }
      if (count + at.running < limit) break;
      await new Promise((go) => at.waiting.push(go));
    }
    at.running += 1;
    res.once('close', async () => {
      if (res.statusCode === 401) await Promise.resolve(failures.increment(key)).catch(() => {});
      at.running -= 1;
      leave();
    });
    next();
  };
};
