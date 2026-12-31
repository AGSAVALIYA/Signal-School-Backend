const crypto = require('crypto');
const { Op, QueryTypes } = require('sequelize');
const { z } = require('zod');
const { Book, sequelize } = require('../../db/models');
const { can } = require('../../config/permissions');
const storage = require('../../utils/storage');
const { notFound } = require('../../utils/errors');

const MAX_PAGES = 500;

// The list of contents: what begins on which page, in which month of the plan it is taught, and the topics of the plan that it explains.
// The same topic can be on another page for another subject, so a line may name the subjects that it is for.
const contentsLine = z.object({
  page: z.number().int().min(1).max(MAX_PAGES),
  title: z.string().trim().min(1).max(200),
  month: z.number().int().min(1).max(12).nullish(),
  subjects: z.array(z.string().trim().min(1).max(100)).max(30).nullish(),
  topics: z.array(z.string().trim().min(1).max(500)).max(60).nullish(),
});
const contentsOf = (line) =>
  z
    .array(line)
    .max(1000)
    .transform((lines) =>
      lines
        .map(({ page, title, month, subjects, topics }) => ({
          page,
          title,
          ...(month && { month }),
          ...(subjects?.length && { subjects }),
          ...(topics?.length && { topics }),
        }))
        .sort((a, b) => a.page - b.page),
    );
// The field that speaks of a page after the last one.
const beyondLastPage = ({ contents, frontPages }, pageCount) => {
  if (contents?.some((line) => line.page > pageCount)) return 'contents';
  return frontPages >= pageCount ? 'frontPages' : null;
};

// Class levels are known by their names, because a book of all schools is for the "Std 5" of each of them.
const levelKey = (name) => String(name).trim().replace(/\s+/g, ' ').toLowerCase();
const isForLevel = (book, level) => !book.levels.length || book.levels.some((l) => levelKey(l) === levelKey(level));

// The books somebody may see: those of all schools of the organization and those of this school.
const visible = (req) => ({ organizationId: req.school.organizationId, schoolId: { [Op.or]: [null, req.school.id] } });
const mayEdit = (req, book) => can(req.role, 'books.manage') && (book.schoolId !== null || req.role === 'owner');

// The same 404 for a book of another school, one that does not exist and one that is not finished yet.
async function findBook(req, id) {
  const book = await Book.findOne({ where: { ...visible(req), id } });
  if (!book || !(book.ready || mayEdit(req, book))) throw notFound();
  return book;
}

const missingPages = (book) => Array.from({ length: book.pageCount }, (_, i) => i + 1).filter((n) => !book.pages[n]);

function bookDto(req, book) {
  const { id, title, levels, pageCount, ratio, bytes, contents, frontPages, ready } = book;
  // How far the upload is, for whoever goes on with it.
  const missing = ready ? {} : { missing: missingPages(book) };
  return { id, title, levels, forAll: book.schoolId === null, pageCount, ratio, bytes, contents, frontPages, ready, mayEdit: mayEdit(req, book), ...missing };
}

// Behind the books that are there.
async function newBook(fields, transaction) {
  const last = (await Book.max('sortOrder', { where: { organizationId: fields.organizationId }, transaction })) ?? 0;
  return Book.create({ folder: crypto.randomUUID(), sortOrder: last + 1, ...fields }, { transaction });
}

// Records a stored page in one statement, as several pages arrive at the same moment. False when the book is gone.
async function recordPage(id, n, { bytes, ratio }) {
  const rows = await sequelize.query(
    `UPDATE books b SET pages = p.pages, updated_at = now(), ratio = CASE WHEN :n = 1 OR b.ratio IS NULL THEN :ratio ELSE b.ratio END,
       bytes = (SELECT jsonb_build_object('s', sum((v->>0)::int), 'm', sum((v->>1)::int), 'l', sum((v->>2)::int)) FROM jsonb_each(p.pages) AS x(k, v))
     FROM (SELECT id, pages || jsonb_build_object(CAST(:n AS text), CAST(:bytes AS jsonb)) AS pages FROM books WHERE id = :id FOR UPDATE) p
     WHERE b.id = p.id RETURNING b.id`,
    { replacements: { id, n, ratio, bytes: JSON.stringify(bytes) }, type: QueryTypes.SELECT },
  );
  return rows.length > 0;
}

async function savePage(book, n, buffer) {
  const page = await storage.savePage(book.folder, n, buffer);
  if (await recordPage(book.id, n, page)) return;
  await storage.removePages(book.folder, book.pageCount); // deleted while the page was on its way
  throw notFound();
}

// A whole book at once, from files (scripts). `page(n)` gives the picture. The pages are stored first; when something fails, they
// are deleted again.
async function addWholeBook(fields, page, { transaction, keep = false } = {}) {
  const folder = fields.folder ?? crypto.randomUUID();
  try {
    const pages = {};
    const bytes = { s: 0, m: 0, l: 0 };
    let ratio;
    for (let n = 1; n <= fields.pageCount; n += 1) {
      const saved = await storage.savePage(folder, n, await page(n), { keep });
      pages[n] = saved.bytes;
      ratio ??= saved.ratio;
      storage.PAGE_SIZES.forEach((size, i) => (bytes[size] += saved.bytes[i]));
    }
    return await newBook({ ...fields, folder, pages, bytes, ratio, ready: true }, transaction);
  } catch (err) {
    await storage.removePages(folder, fields.pageCount);
    throw err;
  }
}

module.exports = {
  MAX_PAGES,
  contentsLine,
  contentsOf,
  beyondLastPage,
  levelKey,
  isForLevel,
  visible,
  mayEdit,
  findBook,
  missingPages,
  bookDto,
  newBook,
  savePage,
  addWholeBook,
};
