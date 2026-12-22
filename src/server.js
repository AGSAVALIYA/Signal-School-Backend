const cluster = require('node:cluster');
const net = require('node:net');
const env = require('./config/env');
const logger = require('./utils/logger');

// With WEB_CONCURRENCY > 1 (and Redis, which every process shares) a small primary process starts that many API
// processes on the same port and restarts any that crash. A single process otherwise.
const processes = env.REDIS_URL ? env.WEB_CONCURRENCY : 1;
if (env.WEB_CONCURRENCY > 1 && !env.REDIS_URL) logger.warn('WEB_CONCURRENCY > 1 needs REDIS_URL; running one API process');

if (cluster.isPrimary && processes > 1) {
  let stopping = false;
  let quickExits = 0;
  const started = new Map();
  // Housekeeping runs in one process; when that one is replaced, its successor takes it over.
  let housekeeper = null;
  const fork = () => {
    const worker = cluster.fork({ HOUSEKEEPING: housekeeper === null ? '1' : '' });
    housekeeper ??= worker.id;
    started.set(worker.id, Date.now());
  };
  logger.info(`starting ${processes} API processes`);
  for (let i = 0; i < processes; i += 1) fork();
  cluster.on('exit', (worker, code, signal) => {
    if (stopping) return;
    // A process that keeps dying right after starting (bad config, port taken) stops the whole API instead of looping.
    if (Date.now() - started.get(worker.id) < 5000 && ++quickExits >= 5) {
      logger.fatal('API processes keep exiting at start; stopping');
      process.exit(1);
    }
    logger.error({ code, signal }, 'API process exited; starting another');
    started.delete(worker.id);
    if (worker.id === housekeeper) housekeeper = null;
    fork();
  });
  const stop = () => {
    stopping = true;
    for (const w of Object.values(cluster.workers)) w.process.kill('SIGTERM');
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
} else {
  const createApp = require('./app');
  const sequelize = require('./config/db');
  const cache = require('./utils/cache');
  const { startJobs } = require('./jobs');

  const server = createApp().listen(env.PORT, () => logger.info(`API listening on ${env.PORT}`));
  // A proxy or tunnel in front reuses idle connections (Cloudflare Tunnel: 90 s, AWS load balancer: 60 s). The API must
  // keep them open longer, or a request sent just as it hangs up (Node's default: 5 s) fails with a 502.
  server.keepAliveTimeout = 95000;
  server.headersTimeout = 100000;
  if (!cluster.worker || process.env.HOUSEKEEPING) startJobs();

  process.on('unhandledRejection', (err) => logger.error({ err }, 'unhandled rejection'));

  // Stops without cutting anybody off: no new connections, and every answer from now on says "connection: close", so a
  // proxy opens its next request elsewhere. server.close() of http would hang up on idle connections at once, just when
  // the proxy may be sending on one; they get a second first.
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    server.prependListener('request', (_req, res) => res.setHeader('Connection', 'close'));
    net.Server.prototype.close.call(server, async () => {
      await Promise.all([sequelize.close(), cache.close()]);
      process.exit(0);
    });
    setTimeout(() => setInterval(() => server.closeIdleConnections(), 100).unref(), 1000).unref();
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
