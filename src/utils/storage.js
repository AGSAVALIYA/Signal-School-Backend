const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');
const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const env = require('../config/env');
const { AppError } = require('./errors');
const logger = require('./logger');

// Local file links carry an HMAC signature with an expiry, so a leaked or guessed path is useless.
const fileKey = crypto.createHmac('sha256', env.JWT_SECRET).update('local-files').digest();
const sign = (key, exp) => crypto.createHmac('sha256', fileKey).update(`${key}|${exp}`).digest('base64url');
const HOUR = 3600;

function verifySigned(key, { e, s } = {}) {
  const exp = Number(e);
  if (!key || key.includes('..') || !exp || exp < Date.now() / 1000 || typeof s !== 'string') return false;
  let decoded;
  try {
    decoded = decodeURIComponent(key);
  } catch {
    return false;
  }
  const expected = Buffer.from(sign(decoded, exp));
  const given = Buffer.from(s);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

// With S3_ENDPOINT (R2, MinIO, …) checksums are sent only when required, as not every S3-compatible store accepts them.
const s3 = env.S3_BUCKET
  ? new S3Client({
      region: env.AWS_REGION,
      ...(env.S3_ENDPOINT && { endpoint: env.S3_ENDPOINT, requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' }),
    })
  : null;
const localDir = path.resolve(env.UPLOAD_DIR);

// Photos are re-encoded: strips EXIF/location, fixes orientation, caps size for slow networks.
const toJpeg = (buffer, width = 1024, quality = 78) =>
  sharp(buffer, { limitInputPixels: 40_000_000 })
    .rotate()
    .flatten({ background: '#fff' }) // a logo is often see-through, which would turn black
    .resize({ width, height: width, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality, mozjpeg: true })
    .toBuffer();

// Avatars in lists are 40 px; 160 px stays sharp on 3x phone screens at ~5–10 KB instead of ~150 KB.
const THUMB = 160;
const thumbKey = (key) => key.replace(/\.jpg$/, '.thumb.jpg');
const makeThumb = (buffer) =>
  sharp(buffer, { limitInputPixels: 40_000_000 })
    .rotate()
    .resize({ width: THUMB, height: THUMB, fit: 'cover', position: 'attention' })
    .jpeg({ quality: 70, mozjpeg: true })
    .toBuffer();

const TYPES = { '.webp': 'image/webp', '.pdf': 'application/pdf' };
async function put(key, body) {
  if (s3) {
    const ContentType = TYPES[path.extname(key)] ?? 'image/jpeg';
    await s3.send(new PutObjectCommand({ Bucket: env.S3_BUCKET, Key: key, Body: body, ContentType }));
  } else {
    const file = path.join(localDir, key);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, body);
  }
}

async function get(key) {
  if (!s3) return fs.readFile(path.join(localDir, key));
  const res = await s3.send(new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: key }));
  return Buffer.from(await res.Body.transformToByteArray());
}

// `thumb: true` also stores a square thumbnail next to the photo (same key + `.thumb.jpg`).
// `width`: a photo of a paper is kept larger, so that small print can be read.
async function saveImage(buffer, folder, { thumb = false, width, quality } = {}) {
  const key = `${folder}/${crypto.randomUUID()}.jpg`;
  let body;
  try {
    body = await toJpeg(buffer, width, quality);
  } catch {
    throw new AppError(400, 'FILE_TYPE'); // not a readable image, whatever its declared type
  }
  await Promise.all([put(key, body), thumb && put(thumbKey(key), await makeThumb(body))]);
  return key;
}

// A photo of a paper, or a PDF as it is. What a file is, its first bytes say, not its name.
const isPdf = (buffer) => buffer.subarray(0, 1024).includes('%PDF-');
async function saveDocument(buffer, folder) {
  if (!isPdf(buffer)) return { kind: 'photo', key: await saveImage(buffer, folder, { thumb: true, width: 1900, quality: 72 }) };
  const key = `${folder}/${crypto.randomUUID()}.pdf`;
  await put(key, buffer);
  return { kind: 'pdf', key };
}

// Creates a missing thumbnail for an existing photo (used by scripts/make-thumbnails.js).
async function ensureThumb(key) {
  await put(thumbKey(key), await makeThumb(await get(key)));
}

// Called after the database no longer points at the file, so a failure only leaves an unused file behind: log, don't throw.
async function remove(key) {
  if (!key) return;
  const keys = key.endsWith('.thumb.jpg') ? [key] : [key, thumbKey(key)];
  try {
    if (s3) await Promise.all(keys.map((k) => s3.send(new DeleteObjectCommand({ Bucket: env.S3_BUCKET, Key: k }))));
    else await Promise.all(keys.map((k) => fs.rm(path.join(localDir, k), { force: true })));
  } catch (err) {
    logger.warn({ err: err.message, key }, 'could not delete a stored file');
  }
}

// Swaps a photo: store the new one (if any), let `save(newKey)` record it, and only then delete the old file. Whatever
// fails on the way, the old photo is still there. Returns what `save` returns.
async function replaceImage({ buffer, oldKey, folder, thumb = false }, save) {
  const key = buffer ? await saveImage(buffer, folder, { thumb }) : null;
  let result;
  try {
    result = await save(key);
  } catch (err) {
    await remove(key);
    throw err;
  }
  await remove(oldKey);
  return result;
}

// Private files: signed URL on S3, local /files route in development. Signed as of the last full hour and valid for 3,
// so the same image keeps the same URL (and stays in the browser cache) for an hour.
async function urlFor(key) {
  if (!key) return null;
  const hour = Math.floor(Date.now() / 1000 / HOUR) * HOUR;
  if (s3) return getSignedUrl(s3, new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: key }), { expiresIn: 3 * HOUR, signingDate: new Date(hour * 1000) });
  const exp = hour + 3 * HOUR;
  return `${env.PUBLIC_API_URL || ''}/files/${key}?e=${exp}&s=${sign(key, exp)}`;
}

const thumbUrlFor = (key) => urlFor(key && thumbKey(key));

// Replaces `photoKey` on query rows with a thumbnail link (lists of children with their faces).
const withThumbs = (rows) => Promise.all(rows.map(async ({ photoKey, ...row }) => ({ ...row, thumbUrl: await thumbUrlFor(photoKey) })));

// Pages of books, `books/<folder>/<page>.<size>.webp`: small for the overview, medium for a phone, large for zooming in and a
// computer. WebP is about a third smaller than JPEG, and a phone keeps whole books.
const PAGE = { s: { width: 240, quality: 60 }, m: { width: 900, quality: 72 }, l: { width: 1600, quality: 76 } };
const pageKey = (folder, n, size) => `books/${folder}/${n}.${size}.webp`;

// Makes and stores the three sizes. Returns how large they are ([s, m, l] in bytes) and height ÷ width. `keep`: a WebP that is
// not wider than the large size stays as it is (files that whoever runs the server prepared, not uploads).
async function savePage(folder, n, buffer, { keep = false } = {}) {
  let files;
  let ratio;
  try {
    // Unpacked once; each size is made from the next larger one.
    const { data, info } = await sharp(buffer, { limitInputPixels: 40_000_000 })
      .rotate()
      .flatten({ background: '#fff' })
      .resize({ width: PAGE.l.width, withoutEnlargement: true })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const raw = { raw: { width: info.width, height: info.height, channels: info.channels } };
    ratio = info.height / info.width;
    const { format, width } = await sharp(buffer).metadata();
    files = await Promise.all(
      Object.entries(PAGE).map(([size, o]) =>
        size === 'l' && keep && format === 'webp' && width <= PAGE.l.width
          ? buffer
          : sharp(data, raw).resize({ width: o.width, withoutEnlargement: true }).webp({ quality: o.quality, smartSubsample: true }).toBuffer(),
      ),
    );
  } catch {
    throw new AppError(400, 'FILE_TYPE');
  }
  await Promise.all(Object.keys(PAGE).map((size, i) => put(pageKey(folder, n, size), files[i])));
  return { bytes: files.map((f) => f.length), ratio };
}

async function readPage(folder, n, size) {
  try {
    return await get(pageKey(folder, n, size));
  } catch (err) {
    if (err.code === 'ENOENT' || err.name === 'NoSuchKey') throw new AppError(404, 'NOT_FOUND');
    throw err;
  }
}

// All pages of a book that the database no longer knows (or never came to know).
async function removePages(folder, pageCount) {
  try {
    if (!s3) return await fs.rm(path.join(localDir, 'books', folder), { recursive: true, force: true });
    const keys = Array.from({ length: pageCount }, (_, i) => Object.keys(PAGE).map((size) => pageKey(folder, i + 1, size))).flat();
    while (keys.length) await Promise.all(keys.splice(0, 30).map((Key) => s3.send(new DeleteObjectCommand({ Bucket: env.S3_BUCKET, Key }))));
  } catch (err) {
    logger.warn({ err: err.message, folder }, 'could not delete the pages of a book');
  }
}

module.exports = {
  saveImage,
  saveDocument,
  replaceImage,
  ensureThumb,
  remove,
  urlFor,
  thumbUrlFor,
  thumbKey,
  verifySigned,
  localDir,
  withThumbs,
  savePage,
  readPage,
  removePages,
  PAGE_SIZES: Object.keys(PAGE),
};
