process.env.NODE_ENV = 'test';
// Test files run in parallel, each Jest worker in its own database: signal_test, signal_test_2, signal_test_3, …
const base = process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/signal_test';
const databaseUrl = (worker) => {
  const url = new URL(base);
  if (worker > 1) url.pathname += `_${worker}`;
  return url.toString();
};
process.env.DATABASE_URL = databaseUrl(Number(process.env.JEST_WORKER_ID || 1));
process.env.JWT_SECRET = 'test-secret-0123456789abcdef';
process.env.S3_BUCKET = '';
process.env.UPLOAD_DIR = require('path').join(require('os').tmpdir(), 'signal-test-uploads');

module.exports = { databaseUrl };
