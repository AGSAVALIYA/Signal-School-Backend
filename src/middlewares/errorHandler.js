const { UniqueConstraintError, ForeignKeyConstraintError, ValidationError, DatabaseError, ConnectionError } = require('sequelize');
const { AppError, MESSAGES } = require('../utils/errors');
const logger = require('../utils/logger');

// Postgres errors caused by the values sent, not by the server: malformed, out of range, too long or refused by a CHECK.
const BAD_VALUE = new Set(['22P02', '22001', '22003', '22007', '22008', '23514']);

// The database is restarting, unreachable or out of connections: trying again a little later
// will work. The web app treats 503 like no internet, so attendance waits on the phone.
const DB_AWAY = new Set(['57P01', '57P02', '57P03', '53300', '08000', '08003', '08006', 'ECONNRESET', 'ECONNREFUSED']);
const databaseAway = (err) =>
  err instanceof ConnectionError ||
  // The driver gives a dropped connection no code, only this message.
  (err instanceof DatabaseError && (DB_AWAY.has(err.parent?.code) || /^Connection terminated/.test(err.parent?.message)));

// Body parser, router (malformed %-encoding) and multer errors carry a 4xx status or a LIMIT_* code.
const clientError = (err) => (err.name === 'MulterError' ? 400 : err.status >= 400 && err.status < 500 ? err.status : null);

module.exports = function errorHandler(err, req, res, _next) {
  let e = err;
  if (err instanceof UniqueConstraintError) e = new AppError(409, 'DUPLICATE');
  else if (err instanceof ForeignKeyConstraintError) e = new AppError(409, 'IN_USE');
  else if (err instanceof ValidationError) e = new AppError(400, 'VALIDATION');
  else if (err instanceof DatabaseError && BAD_VALUE.has(err.parent?.code)) e = new AppError(400, 'VALIDATION');
  else if (!(err instanceof AppError) && clientError(err)) {
    const status = clientError(err);
    e = new AppError(status, { 404: 'NOT_FOUND', 413: 'FILE_TOO_LARGE' }[status] || 'VALIDATION');
  }

  if (databaseAway(err)) {
    logger.error({ err, requestId: req.id, path: req.path }, 'database unavailable');
    res.set('Retry-After', '5');
    e = new AppError(503, 'UNAVAILABLE');
  }

  if (!(e instanceof AppError)) {
    logger.error({ err, requestId: req.id, path: req.path }, 'unhandled error');
    e = new AppError(500, 'INTERNAL');
  }
  res.status(e.status).json({
    error: { code: e.code, message: MESSAGES[e.code] || e.message, params: e.params, fields: e.fields, requestId: req.id },
  });
};
