const ExcelJS = require('exceljs');
const { Readable } = require('stream');
const { badRequest } = require('../../utils/errors');
const { normalizePhone, isPhone } = require('../../utils/phone');
const { cleanText } = require('../../utils/text');
const { isAadhaar, digitsOf } = require('../../utils/aadhaar');
const { dateErrors } = require('./students.service');

// Column keys accepted in uploaded sheets (header row, case/space-insensitive).
const COLUMNS = [
  'name',
  'class',
  'gender',
  'date_of_birth',
  'approx_age',
  'guardian_name',
  'guardian_phone',
  'father_name',
  'mother_name',
  'address',
  'gr_number',
  'admission_date',
  'aadhaar',
];
const REQUIRED = ['name', 'class'];
const MAX_ROWS = 2000;
// Longest text per column: the same limits as when a child is added by hand.
const MAX = { name: 150, guardian_name: 200, father_name: 200, mother_name: 200, address: 500, gr_number: 30 };
const GENDER = { f: 'F', female: 'F', girl: 'F', m: 'M', male: 'M', boy: 'M', o: 'O', other: 'O' };

const norm = (h) =>
  String(h || '')
    .trim()
    .toLowerCase()
    .replace(/\*/g, '')
    .replace(/[\s-]+/g, '_');

function cellText(v) {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') return cellText(v.result ?? v.richText?.map((r) => r.text).join('') ?? v.text);
  return cleanText(String(v)).trim();
}

// Accepts DD/MM/YYYY, DD-MM-YYYY or YYYY-MM-DD; returns ISO or null.
function parseDate(text) {
  if (!text) return null;
  let m = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return validDay(Number(m[1]), Number(m[2]), Number(m[3]));
  m = text.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
  if (!m) return undefined;
  return validDay(Number(m[3]), Number(m[2]), Number(m[1]));
}

// Rejects impossible days such as 31/02/2020 (Date would silently roll them into March).
function validDay(y, mo, d) {
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return undefined;
  return dt.toISOString().slice(0, 10);
}

async function readSheet(file) {
  const wb = new ExcelJS.Workbook();
  const isCsv = /csv|text\/plain/.test(file.mimetype) || /\.csv$/i.test(file.originalname);
  let ws;
  try {
    // `map` keeps every CSV cell as typed: by default ExcelJS guesses, turning 05-06-2018 into 6 May and register number 0012 into 12.
    if (isCsv) ws = await wb.csv.read(Readable.from(file.buffer.toString('utf8').replace(/^\uFEFF/, '')), { map: (v) => v });
    else {
      await wb.xlsx.load(file.buffer);
      [ws] = wb.worksheets;
    }
  } catch {
    throw badRequest('FILE_TYPE'); // not really a spreadsheet (renamed file, damaged download)
  }
  if (!ws) throw badRequest('FILE_TYPE');
  const rows = [];
  let headers = null;
  ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    const values = Array.from(row.values.slice(1), cellText); // Array.from: an empty column is a hole that map() skips
    if (!headers) {
      headers = values.map(norm);
      // Without its headings every row would look empty: say what is wrong with the file, once.
      const missing = REQUIRED.filter((c) => !headers.includes(c));
      if (missing.length) throw badRequest('IMPORT_HEADINGS', { params: { missing: missing.join(', ') } });
      return;
    }
    if (values.every((v) => !v)) return;
    rows.push({ ...Object.fromEntries(headers.map((h, i) => [h, values[i] ?? ''])), rowNumber });
  });
  if (rows.length > MAX_ROWS) throw badRequest('TOO_MANY_ROWS');
  return rows;
}

// Turns raw sheet rows into validated student payloads with per-row error codes. Everything the import itself would refuse
// must be reported here: one bad row there stops the whole file.
function validateRows(rawRows, sections, today = new Date().toISOString().slice(0, 10)) {
  const currentYear = Number(today.slice(0, 4));
  const byName = new Map(sections.map((s) => [s.name.trim().toLowerCase(), s]));
  const seenGr = new Set();
  const seenAadhaar = new Set();
  return rawRows.map((r, index) => {
    const errors = {};
    for (const key of REQUIRED) if (!r[key]) errors[key] = 'REQUIRED';
    for (const [key, max] of Object.entries(MAX)) if ((r[key] || '').length > max) errors[key] = 'TOO_BIG';
    const section = r.class ? byName.get(r.class.trim().toLowerCase()) : null;
    if (r.class && !section) errors.class = 'UNKNOWN_CLASS';
    const gender = r.gender ? GENDER[r.gender.trim().toLowerCase()] : null;
    if (r.gender && !gender) errors.gender = 'INVALID';
    const dob = parseDate(r.date_of_birth);
    const admissionDate = parseDate(r.admission_date);
    const wrong = dateErrors({ dob, admissionDate }, today);
    if (dob === undefined || wrong.dob) errors.date_of_birth = wrong.dob ?? 'INVALID_DATE';
    if (admissionDate === undefined || wrong.admissionDate) errors.admission_date = wrong.admissionDate ?? 'INVALID_DATE';
    const age = r.approx_age ? Number(r.approx_age) : null;
    if (r.approx_age && !(Number.isInteger(age) && age > 0 && age < 30)) errors.approx_age = 'INVALID';
    const phone = r.guardian_phone ? r.guardian_phone.replace(/[^\d+]/g, '') : null;
    if (phone && !isPhone(phone)) errors.guardian_phone = 'INVALID';
    const gr = r.gr_number || null;
    if (gr && seenGr.has(gr)) errors.gr_number = 'DUPLICATE';
    if (gr) seenGr.add(gr);
    const aadhaar = digitsOf(r.aadhaar) || null;
    if (aadhaar && !isAadhaar(aadhaar)) errors.aadhaar = 'AADHAAR';
    else if (seenAadhaar.has(aadhaar)) errors.aadhaar = 'DUPLICATE';
    if (aadhaar) seenAadhaar.add(aadhaar);
    return {
      row: r.rowNumber ?? index + 2,
      errors,
      data: {
        name: r.name,
        classSectionId: section?.id,
        className: section?.name || r.class,
        gender,
        dob: dob || null,
        dobIsApproximate: !dob && Boolean(age),
        estimatedBirthYear: !dob && age ? currentYear - age : null,
        guardianName: r.guardian_name || null,
        guardianPhone: phone,
        fatherName: r.father_name || null,
        motherName: r.mother_name || null,
        address: r.address || null,
        grNumber: gr,
        admissionDate: admissionDate || null,
        aadhaar,
      },
    };
  });
}

// Is a row of the sheet somebody the school knows already, or the same as a row above it? `known`: every child of the school
// with the class of this year (null when they left). A birth date or phone that one side does not have proves nothing.
function markKnown(rows, known) {
  const nameOf = (c) =>
    String(c.name ?? '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ');
  const phoneOf = (c) => normalizePhone(c.guardianPhone);
  const differ = (x, y) => Boolean(x && y && x !== y);
  const agree = (x, y) => Boolean(x && y && x === y);
  const byName = new Map();
  const add = (c, row) => byName.set(nameOf(c), [...(byName.get(nameOf(c)) ?? []), { ...c, phone: phoneOf(c), row }]);
  known.forEach((c) => add(c));
  for (const r of rows) {
    const d = r.data;
    const phone = phoneOf(d);
    const like = (byName.get(nameOf(d)) ?? []).filter((c) => !differ(c.dob, d.dob) && !differ(c.phone, phone));
    const here = like.find((c) => c.classSectionId && c.classSectionId === d.classSectionId);
    if (here?.row) r.errors.name = 'TWICE_IN_FILE';
    else if (here) Object.assign(r, { already: true, errors: { name: 'ALREADY_THERE' } });
    // In another class or no longer at the school: only when more than the name is the same.
    else if (like.some((c) => !c.row && (agree(c.dob, d.dob) || agree(c.phone, phone)))) r.errors.name = 'KNOWN_CHILD';
    else if (d.name) add(d, r.row);
  }
}

async function template(sectionNames, labels = {}) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Students');
  ws.addRow(COLUMNS.map((c) => (REQUIRED.includes(c) ? `${c}*` : c)));
  ws.getRow(1).font = { bold: true };
  ws.columns.forEach((c) => {
    c.width = 18;
  });
  // The example lives on the help sheet only, so it can never be imported by mistake.
  const help = wb.addWorksheet(labels.help || 'Help');
  help.addRow(['Example row (copy the layout, not the data):']);
  help.addRow(['Asha Pawar', sectionNames[0] || 'Std 1 A', 'F', '15/06/2018', '', 'Sunita Pawar', '9876543210', '', '', 'Thane', '', '', '']);
  help.addRow([]);
  help.addRow(['Classes you can use:']);
  sectionNames.forEach((n) => help.addRow([n]));
  help.addRow([]);
  help.addRow(['gender: F / M / O. Dates: DD/MM/YYYY. If date of birth is unknown, fill approx_age. Leave gr_number empty to number automatically.']);
  help.addRow(['aadhaar: all 12 digits, or empty. Delete this file when the children are imported.']);
  // As text: Excel would write 12 digits as 2.34E+11.
  ws.getColumn(COLUMNS.indexOf('aadhaar') + 1).numFmt = '@';
  return wb.xlsx.writeBuffer();
}

module.exports = { markKnown, readSheet, validateRows, template, COLUMNS, MAX_ROWS, parseDate };
