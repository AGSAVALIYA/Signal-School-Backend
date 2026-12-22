const pino = require('pino');
const env = require('../config/env');

// Logs are read by more people than the database, and kept longer. They say what happened (route, status, time, request
// id), never who the child is or how to log in: no headers (they hold the login token), no search words or other query
// values (children's names, phone numbers), no signatures of photo links, no SQL with its values.
const serializers = {
  req: (req) => {
    const [path, query] = String(req.url).split('?');
    return { id: req.id, method: req.method, path, query: query ? [...new URLSearchParams(query).keys()].join(',') : undefined, ip: req.remoteAddress };
  },
  res: (res) => ({ statusCode: res.statusCode }),
  err: (err) => {
    const db = err.original || err.parent;
    return {
      type: err.name,
      message: err.message,
      code: err.code || db?.code,
      ...(db && { table: db.table, constraint: db.constraint }),
      stack: err.stack,
    };
  },
};

module.exports = Object.assign(pino({ level: env.NODE_ENV === 'test' && !process.env.TEST_LOG ? 'silent' : env.LOG_LEVEL, serializers }), { serializers });
