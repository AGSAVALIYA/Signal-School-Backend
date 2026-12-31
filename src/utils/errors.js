// Every API error has a stable code; the frontend translates codes, `message` is an English fallback.
const MESSAGES = {
  VALIDATION: 'Some fields are invalid',
  UNAUTHENTICATED: 'Please log in',
  SESSION_EXPIRED: 'Your session has ended, please log in again',
  INVALID_CREDENTIALS: 'Wrong mobile, email, login name or password',
  ACCOUNT_INACTIVE: 'This account is inactive. Contact the school office',
  ACCOUNT_LOCKED: 'Too many failed attempts. Try again later',
  FORBIDDEN: 'You do not have permission to do this',
  NOT_FOUND: 'Not found',
  NO_SCHOOL: 'No school is linked to this account',
  NO_ACTIVE_YEAR: 'No academic year yet. Ask the principal to add one',
  YEAR_CLOSED: 'This academic year is closed. Ask the admin to unlock it',
  YEAR_HAS_DATA: 'This year has begun or children were admitted into it, so it cannot be deleted',
  YEAR_OVERLAP: 'Dates overlap another academic year',
  YEAR_DATES_IN_USE: 'Attendance was already taken outside these dates',
  DUPLICATE: 'This already exists',
  IN_USE: 'This is in use and cannot be deleted',
  LAST_SCHOOL: 'This is your only open school, so it cannot be archived',
  TOO_MANY_ROWS: 'The file has more than 2,000 rows. Split it into smaller files',
  PHOTOS_NEEDED: 'Add at least one photo of this activity',
  MACHINE_TAKEN: 'This machine is already connected to a school',
  GR_DUPLICATE: 'This register (GR) number is already used',
  AADHAAR_TAKEN: 'Another child of this school has this Aadhaar number',
  AADHAAR_UNREADABLE: 'This Aadhaar number was saved with another key of the server. Enter it again',
  ROLL_TAKEN: 'Another child in this class has this roll number',
  GRADE_CIRCLE: 'That level already leads to this one',
  IMPORT_HEADINGS: 'The first row of the file must hold the headings of the template',
  DATE_IN_FUTURE: 'Date cannot be in the future',
  DATE_OUTSIDE_YEAR: 'Date is outside the academic year',
  ATTENDANCE_LOCKED: 'Attendance for this date can no longer be changed',
  WRONG_PASSWORD: 'Current password is wrong',
  ROLLOVER_INVALID: 'The new-year plan is incomplete',
  FILE_TYPE: 'This file type is not allowed',
  FILE_TOO_LARGE: 'File is too large',
  TOO_MANY_FILES: 'This has as many files as it can hold. Delete one first',
  TOPIC_HAS_COMPLETION: 'A topic that was already taught cannot be removed',
  BOOK_INCOMPLETE: 'Some pages of this book are still missing',
  SHARED_ACCOUNT: 'This person also works in another school. Only the trust owner can change their account',
  RATE_LIMITED: 'Too many requests. Please wait a moment',
  UNAVAILABLE: 'The server is busy or restarting. Please try again in a minute',
  INTERNAL: 'Something went wrong. Please try again',
};

class AppError extends Error {
  constructor(status, code, { params, fields } = {}) {
    super(MESSAGES[code] || code);
    Object.assign(this, { status, code, params, fields });
  }
}

const badRequest = (code = 'VALIDATION', opts) => new AppError(400, code, opts);
const forbidden = () => new AppError(403, 'FORBIDDEN');
const notFound = () => new AppError(404, 'NOT_FOUND');
const conflict = (code, opts) => new AppError(409, code, opts);

module.exports = { AppError, MESSAGES, badRequest, forbidden, notFound, conflict };
