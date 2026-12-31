// Small helpers shared by controllers.
const between = (value, min, max, fallback) => Math.min(max, Math.max(min, Math.trunc(Number(value)) || fallback));
const page = (query) => {
  const pageNo = between(query.page, 1, 100000, 1);
  const pageSize = between(query.pageSize, 1, 100, 50);
  return { limit: pageSize, offset: (pageNo - 1) * pageSize, pageNo, pageSize };
};

// A search word used with LIKE/ILIKE: % and _ typed by the user are ordinary characters.
const likeSafe = (q) => q.replace(/[\\%_]/g, (c) => `\\${c}`);

// What somebody typed into a search box about people: every word of a name counts, in any order ("Naik Anjali"), and a phone
// number is found however it was written. `digits` is null when it cannot be a phone number.
function searchTerms(q) {
  const words = q.split(/\s+/).filter(Boolean).slice(0, 6);
  const typed = /[^\d\s+()-]/.test(q) ? '' : q.replace(/^\s*(\+\s*91|0)/, '').replace(/\D/g, '');
  const digits = typed.length > 10 ? typed.replace(/^91/, '') : typed;
  return { words: words.map((w) => `%${likeSafe(w)}%`), digits: digits.length >= 3 ? digits : null };
}

// Characters that Excel refuses in sheet names and that file names cannot hold (a year may be called "2026/27").
const safeName = (name) => String(name).replace(/[\\/?*[\]:<>|"]/g, '-');
// The name of an uploaded file as the person knows it. (The upload library reads it as Latin letters, which breaks अहवाल.pdf.)
const originalName = (file) => {
  const name = Buffer.from(file.originalname ?? '', 'latin1').toString('utf8');
  return (
    safeName(name.includes('\uFFFD') ? file.originalname : name)
      .replace(/\p{Cc}/gu, '')
      .trim()
      .slice(-120) || 'file'
  );
};
const sheetName = (name) =>
  safeName(name)
    .slice(0, 31)
    .replace(/^'+|'+$/g, '') || 'Sheet1';

const pick = (obj, keys) => Object.fromEntries(keys.filter((k) => obj[k] !== undefined).map((k) => [k, obj[k]]));

module.exports = { page, pick, likeSafe, searchTerms, safeName, sheetName, originalName };
