const router = require('express').Router();
const { z } = require('zod');
const validate = require('../../middlewares/validate');
const { requirePerm } = require('../../middlewares/auth');
const upload = require('../../middlewares/upload');
const { Book, ClassSection, Grade } = require('../../db/models');
const storage = require('../../utils/storage');
const once = require('../../utils/once');
const audit = require('../../utils/audit');
const { findInSchool } = require('../../utils/scope');
const { badRequest, conflict, forbidden, notFound } = require('../../utils/errors');
const svc = require('./books.service');

const manage = requirePerm('books.manage');
const id = z.coerce.number().int().positive().max(2147483647);
const bookParams = validate({ params: z.object({ id }) });
const pageParams = validate({ params: z.object({ id, n: z.coerce.number().int().min(1).max(svc.MAX_PAGES) }) });

const title = z.string().trim().min(1).max(200);
// The same level is kept once; none means every class.
const levels = z
  .array(z.string().trim().min(1).max(100))
  .max(50)
  .transform((all) => [...new Map(all.map((l) => [svc.levelKey(l), l])).values()]);

const contents = svc.contentsOf(svc.contentsLine);
const frontPages = z
  .number()
  .int()
  .min(0)
  .max(svc.MAX_PAGES - 1);
// Nothing may lead to a page after the last one.
function assertFits(fields, pageCount) {
  const beyond = svc.beyondLastPage(fields, pageCount);
  if (beyond) throw badRequest('VALIDATION', { fields: { [beyond]: 'BEYOND_LAST_PAGE' } });
}

// Loads the book of the address; whoever may not change it gets no further.
const editable = async (req, _res, next) => {
  req.book = await svc.findBook(req, req.v.params.id);
  if (!svc.mayEdit(req, req.book)) throw forbidden();
  next();
};

router.get('/books', validate({ query: z.object({ sectionId: id.optional() }) }), async (req, res) => {
  const { sectionId } = req.v.query;
  const section = sectionId && (await findInSchool(ClassSection, sectionId, req, { include: [{ model: Grade, attributes: ['name'] }] }));
  const books = await Book.findAll({
    where: svc.visible(req),
    order: [
      ['sortOrder', 'ASC'],
      ['id', 'ASC'],
    ],
  });
  res.json({
    data: books.filter((b) => (b.ready || svc.mayEdit(req, b)) && (!section || svc.isForLevel(b, section.Grade.name))).map((b) => svc.bookDto(req, b)),
  });
});

router.get('/books/:id', bookParams, async (req, res) => {
  res.json({ data: svc.bookDto(req, await svc.findBook(req, req.v.params.id)) });
});

// The picture comes through the API, so that the address of a page never changes and the phone can keep it.
router.get('/books/:id/pages/:n', pageParams, validate({ query: z.object({ size: z.enum(storage.PAGE_SIZES).default('m') }) }), async (req, res) => {
  const { n } = req.v.params;
  const book = await svc.findBook(req, req.v.params.id);
  if (!book.pages[n]) throw notFound();
  const file = await storage.readPage(book.folder, n, req.v.query.size);
  // The app keeps its own, locked copies; the browser would keep them as pictures that anybody can open.
  res.set('Cache-Control', 'private, no-store').type('image/webp').send(file);
});

router.post(
  '/books',
  manage,
  validate({
    body: z.object({
      title,
      pageCount: z.number().int().min(1).max(svc.MAX_PAGES),
      levels: levels.default([]),
      contents: contents.default([]),
      frontPages: frontPages.default(0),
      forAll: z.boolean().default(false),
    }),
  }),
  async (req, res) => {
    const { forAll, ...fields } = req.v.body;
    if (forAll && req.role !== 'owner') throw forbidden();
    assertFits(fields, fields.pageCount);
    const { result, repeated } = await once(req, async (transaction) => {
      const scope = { organizationId: req.school.organizationId, schoolId: forAll ? null : req.school.id, createdBy: req.user.id };
      return { id: (await svc.newBook({ ...fields, ...scope }, transaction)).id };
    });
    const book = await svc.findBook(req, result.id);
    if (!repeated) await audit(req, 'book.create', { entityType: 'book', entityId: book.id, summary: book.title });
    res.status(201).json({ data: svc.bookDto(req, book) });
  },
);

router.put('/books/:id/pages/:n', manage, pageParams, editable, upload.image('page'), async (req, res) => {
  const { n } = req.v.params;
  if (n > req.book.pageCount) throw notFound();
  await svc.savePage(req.book, n, req.file.buffer);
  res.status(204).end();
});

router.patch(
  '/books/:id',
  manage,
  bookParams,
  editable,
  validate({
    body: z.object({
      title: title.optional(),
      levels: levels.optional(),
      contents: contents.optional(),
      frontPages: frontPages.optional(),
      forAll: z.boolean().optional(),
      ready: z.boolean().optional(),
    }),
  }),
  async (req, res) => {
    const { book } = req;
    const { forAll, ...fields } = req.v.body;
    if (forAll && req.role !== 'owner') throw forbidden();
    assertFits(fields, book.pageCount);
    const missing = fields.ready ? svc.missingPages(book) : [];
    if (missing.length) throw conflict('BOOK_INCOMPLETE', { params: { missing } });
    // A book of all schools that becomes one school's belongs to the school in which the owner works right now.
    const moved = forAll === undefined || forAll === (book.schoolId === null) ? {} : { schoolId: forAll ? null : req.school.id };
    await book.update({ ...fields, ...moved });
    await audit(req, 'book.update', {
      entityType: 'book',
      entityId: book.id,
      summary: book.title,
      after: { ...req.v.body, contents: fields.contents?.length },
    });
    res.json({ data: svc.bookDto(req, book) });
  },
);

router.delete('/books/:id', manage, bookParams, editable, async (req, res) => {
  const { book } = req;
  await book.destroy();
  await storage.removePages(book.folder, book.pageCount);
  await audit(req, 'book.delete', { entityType: 'book', entityId: book.id, summary: book.title });
  res.status(204).end();
});

module.exports = router;
