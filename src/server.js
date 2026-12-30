const net = require('node:net');
const env = require('./config/env');
const logger = require('./utils/logger');
const createApp = require('./app');
const sequelize = require('./config/db');
const { startJobs } = require('./jobs');

// One process on purpose: the response cache, the rate limits and the 5-second memory of who is asking live in it. It
// answers a whole school's morning many times over (docs/performance.md); Docker starts it again if it ever stops.
const server = createApp().listen(env.PORT, () => logger.info(`API listening on ${env.PORT}`));
// A proxy or tunnel in front reuses idle connections (Cloudflare Tunnel: 90 s, AWS load balancer: 60 s). The API must
// keep them open longer, or a request sent just as it hangs up (Node's default: 5 s) fails with a 502.
server.keepAliveTimeout = 95000;
server.headersTimeout = 100000;
startJobs();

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
    await sequelize.close();
    process.exit(0);
  });
  setTimeout(() => setInterval(() => server.closeIdleConnections(), 100).unref(), 1000).unref();
  setTimeout(() => process.exit(1), 10000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
