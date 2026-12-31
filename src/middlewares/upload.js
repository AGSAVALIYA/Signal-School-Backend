const multer = require('multer');
const { badRequest, AppError } = require('../utils/errors');

const IMAGE = /^image\/(jpeg|png|webp|heic|heif)$/;
const DOCUMENT = /^(image\/(jpeg|png|webp|heic|heif)|application\/pdf)$/;
const SHEET = /(spreadsheetml|csv|excel|text\/plain)/;
// Phones often send files picked from WhatsApp or Drive as a generic type; the name then decides.
const GENERIC = /^(application\/octet-stream|binary\/octet-stream)?$/;
const NAMES = new Map([
  [SHEET, /\.(xlsx|csv)$/i],
  [DOCUMENT, /\.(pdf|jpe?g|png|webp|heic|heif)$/i],
]);

const accepts = (accept, file) => accept.test(file.mimetype) || (GENERIC.test(file.mimetype) && Boolean(NAMES.get(accept)?.test(file.originalname)));

const make = (accept, maxMb) =>
  multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxMb * 1024 * 1024, files: 1 },
    fileFilter: (_req, file, cb) => (accepts(accept, file) ? cb(null, true) : cb(badRequest('FILE_TYPE'))),
  });

// Wraps multer so its errors become our AppError format.
const single = (instance, field, optional) => (req, res, next) =>
  instance.single(field)(req, res, (err) => {
    if (err?.code === 'LIMIT_FILE_SIZE') return next(new AppError(413, 'FILE_TOO_LARGE'));
    if (!err && !req.file && !optional) return next(badRequest('VALIDATION', { fields: { [field]: 'REQUIRED' } }));
    return next(err);
  });

module.exports = {
  image: (field = 'photo', { optional = false } = {}) => single(make(IMAGE, 8), field, optional),
  document: (field = 'file') => single(make(DOCUMENT, 8), field, false), // a photo or a PDF
  sheet: (field = 'file') => single(make(SHEET, 5), field, false),
};
