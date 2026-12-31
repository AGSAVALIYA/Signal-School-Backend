const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const pinoHttp = require('pino-http');
const rateLimit = require('express-rate-limit');
const compression = require('compression');
const env = require('./config/env');
const logger = require('./utils/logger');
const storage = require('./utils/storage');
const sequelize = require('./config/db');
const { languageOfRequest } = require('./utils/language');
const errorHandler = require('./middlewares/errorHandler');
const { AppError } = require('./utils/errors');

// Requests per IP address and minute.
const limiter = (limit, skip) =>
  rateLimit({
    windowMs: 60000,
    limit: env.NODE_ENV === 'test' ? 100000 : limit,
    skip,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (req, res) => res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many requests. Please wait a moment', requestId: req.id } }),
  });

function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  // Some attendance machines have no path in their address and say in a header what they want (modules/staff-attendance/fk.js).
  app.use((req, _res, next) => {
    if (req.method === 'POST' && req.headers.request_code && req.headers.dev_id) req.url = '/iclock/fk';
    next();
  });
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  const origins = env.CORS_ORIGINS.split(',').map((o) => o.trim());
  app.use(
    cors({
      origin: origins,
      allowedHeaders: ['Authorization', 'Content-Type', 'X-School-Id', 'X-Academic-Year', 'Accept-Language', 'Idempotency-Key'],
      exposedHeaders: ['Content-Disposition'],
    }),
  );
  app.use((req, res, next) => {
    const given = req.headers['x-request-id'];
    req.id = typeof given === 'string' && /^[\w.-]{1,64}$/.test(given) ? given : crypto.randomUUID();
    res.setHeader('X-Request-Id', req.id);
    next();
  });
  app.use(
    pinoHttp({
      logger,
      serializers: logger.serializers,
      genReqId: (req) => req.id,
      autoLogging: env.NODE_ENV !== 'test' && { ignore: (req) => req.url.startsWith('/iclock/') },
    }),
  );
  // Attendance machines call every few seconds; what they say that matters is logged there.
  app.use('/iclock', limiter(env.API_RATE_LIMIT), require('./modules/staff-attendance/iclock.routes'));
  app.use(languageOfRequest);
  // JSON shrinks ~85% with gzip: the difference between seconds and instant on 2G/3G school phones.
  app.use(compression({ threshold: 1024 }));
  app.use('/api/v1/students-import', express.json({ limit: '5mb' })); // 2,000 children in Devanagari or Gujarati: up to 3 bytes a letter
  app.use(express.json({ limit: '1mb' }));

  app.get('/health', async (_req, res) => {
    try {
      await sequelize.authenticate();
      res.json({ status: 'ok', version: require('../package.json').version });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  });

  // Local disk storage (when S3 is not configured): files are served only with a valid, expiring signature.
  if (!env.S3_BUCKET) {
    app.use('/files', (req, _res, next) => (storage.verifySigned(req.path.slice(1), req.query) ? next() : next(new AppError(404, 'NOT_FOUND'))));
    app.use('/files', express.static(storage.localDir, { maxAge: '1h', fallthrough: false, dotfiles: 'deny', index: false }));
  }

  // Pages of books have a limit of their own: a phone that keeps a book offline asks for a hundred of them at once, and a whole
  // school may do that behind one address, while everybody else goes on working.
  const isBookPage = (req) => req.method === 'GET' && /^\/books\/\d+\/pages\/\d+$/.test(req.path);

  // Broad per-IP ceiling against scripted abuse; a whole school behind one mobile IP stays far below it.
  app.use(
    '/api/v1',
    limiter(env.API_RATE_LIMIT, isBookPage),
    limiter(env.API_RATE_LIMIT * 20, (req) => !isBookPage(req)),
  );
  app.use('/api/v1', require('./routes'));
  app.use((_req, _res, next) => next(new AppError(404, 'NOT_FOUND')));
  app.use(errorHandler);
  return app;
}

module.exports = createApp;
