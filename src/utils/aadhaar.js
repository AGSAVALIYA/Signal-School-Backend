const crypto = require('crypto');
const env = require('../config/env');
const { AppError } = require('./errors');

// Aadhaar numbers are kept encrypted (AES-256-GCM). Whoever gets the database or a backup without AADHAAR_KEY sees the last 4 digits only.
// The key never changes: with another one the numbers that are there cannot be read any more.
const keyFor = (use) => Buffer.from(crypto.hkdfSync('sha256', env.AADHAAR_KEY ?? 'only for development and tests', '', `aadhaar ${use}`, 32));
const [secret, lookup] = [keyFor('encrypt'), keyFor('lookup')];

// The last digit checks the others (Verhoeff), so nearly every typing mistake is noticed.
const D = ['0123456789', '1234067895', '2340178956', '3401289567', '4012395678', '5987604321', '6598710432', '7659821043', '8765932104', '9876543210'];
const P = ['0123456789', '1576283094', '5803796142', '8916043527', '9453126870', '4286573901', '2793806415', '7046913258'];
const digitsOf = (text) => String(text ?? '').replace(/[\s-]/g, '');
const isAadhaar = (text) => {
  const n = digitsOf(text);
  return /^[2-9]\d{11}$/.test(n) && [...n].reverse().reduce((sum, digit, i) => Number(D[sum][P[i % 8][digit]]), 0) === 0;
};

function encrypt(number) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', secret, iv);
  const text = Buffer.concat([cipher.update(number, 'utf8'), cipher.final()]);
  return `v1.${Buffer.concat([iv, cipher.getAuthTag(), text]).toString('base64')}`;
}

function decrypt(stored) {
  try {
    const all = Buffer.from(stored.replace(/^v1\./, ''), 'base64');
    const plain = crypto.createDecipheriv('aes-256-gcm', secret, all.subarray(0, 12), { authTagLength: 16 }).setAuthTag(all.subarray(12, 28));
    return Buffer.concat([plain.update(all.subarray(28)), plain.final()]).toString('utf8');
  } catch {
    throw new AppError(409, 'AADHAAR_UNREADABLE'); // the server has another key than when the number was saved
  }
}

const lookupOf = (schoolId, number) =>
  crypto
    .createHmac('sha256', lookup)
    .update(`${schoolId}:${digitsOf(number)}`)
    .digest('base64');

// What is stored for a number that was typed; for none, nothing of it is left.
const columnsOf = (schoolId, typed) => {
  const number = digitsOf(typed);
  if (!number) return { aadhaarLast4: null, aadhaarEncrypted: null, aadhaarLookup: null };
  return { aadhaarLast4: number.slice(-4), aadhaarEncrypted: encrypt(number), aadhaarLookup: lookupOf(schoolId, number) };
};

module.exports = { isAadhaar, digitsOf, columnsOf, lookupOf, decrypt };
