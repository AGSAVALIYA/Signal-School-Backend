const router = require('express').Router();
const { z } = require('zod');
const { requirePerm, yearScope } = require('../../middlewares/auth');
const upload = require('../../middlewares/upload');
const m = require('../../db/models');
const { can } = require('../../config/permissions');
const audit = require('../../utils/audit');
const storage = require('../../utils/storage');
const { findInSchool, assertSectionWrite, isStaff, wholeSchool } = require('../../utils/scope');
const { badRequest, forbidden } = require('../../utils/errors');
const { originalName } = require('../../utils/http');

// Papers of a child. The words for the types are in the web app; `other` has a title of its own.
const TYPES = [
  'aadhaar',
  'birth_certificate',
  'transfer_certificate',
  'caste_certificate',
  'income_certificate',
  'domicile_certificate',
  'ration_card',
  'bank_passbook',
  'disability_certificate',
  'parent_id',
  'other',
];
const MOST = 30;
const fields = z.object({ type: z.enum(TYPES), title: z.string().trim().max(80).optional() });

// Teachers: the children of their own classes.
async function isOwn(req, studentId) {
  if (wholeSchool(req)) return true;
  const enrollment = req.year && (await m.Enrollment.findOne({ where: { studentId, academicYearId: req.year.id }, attributes: ['classSectionId'], raw: true }));
  if (!enrollment) return false;
  return assertSectionWrite(req, enrollment.classSectionId).then(
    () => true,
    () => false,
  );
}
// An Aadhaar card shows the whole number, so it is for those who may see that.
const mayOpen = (req, own, type) => own && (can(req, 'students.aadhaar') || (type !== 'aadhaar' && can(req, 'students.write')));
const mayDelete = (req, own, doc) => own && can(req, 'students.write') && (doc.createdBy === req.user.id || isStaff(req) || wholeSchool(req));

const dto = (req, own, d) => ({
  id: d.id,
  type: d.type,
  title: d.title,
  kind: d.kind,
  name: d.name,
  createdAt: d.createdAt,
  author: d.author?.name ?? null,
  canOpen: mayOpen(req, own, d.type),
  canDelete: mayDelete(req, own, d),
});

// Which papers there are. No links: a paper is opened one by one, which the audit log notes.
router.get('/students/:id/documents', yearScope({ required: false }), async (req, res) => {
  const student = await findInSchool(m.Student, req.params.id, req);
  const own = await isOwn(req, student.id);
  const rows = await m.StudentDocument.findAll({
    where: { studentId: student.id, schoolId: req.school.id },
    include: [{ model: m.User, as: 'author', attributes: ['name'] }],
    order: [['id', 'ASC']],
  });
  res.json({ data: rows.map((d) => dto(req, own, d)), meta: { most: MOST } });
});

router.post('/students/:id/documents', requirePerm('students.write'), yearScope({ required: false }), upload.document(), async (req, res) => {
  const given = fields.safeParse(req.body);
  if (!given.success) throw badRequest('VALIDATION', { fields: { type: 'REQUIRED' } });
  const { type, title } = given.data;
  if (type === 'other' && !title) throw badRequest('VALIDATION', { fields: { title: 'REQUIRED' } });
  const student = await findInSchool(m.Student, req.params.id, req);
  const own = await isOwn(req, student.id);
  if (!own) throw forbidden();
  if ((await m.StudentDocument.count({ where: { studentId: student.id } })) >= MOST) throw badRequest('TOO_MANY_FILES', { params: { max: MOST } });
  const { kind, key } = await storage.saveDocument(req.file.buffer, `documents/${req.school.id}`);
  let row;
  try {
    row = await m.StudentDocument.create({
      schoolId: req.school.id,
      studentId: student.id,
      type,
      title: type === 'other' ? title : null,
      kind,
      key,
      name: originalName(req.file),
      createdBy: req.user.id,
    });
  } catch (err) {
    await storage.remove(key);
    throw err;
  }
  await audit(req, 'student.add_document', { entityType: 'student', entityId: student.id, summary: student.name, after: { type } });
  res.status(201).json({ data: dto(req, own, row) });
});

router.get('/documents/:id', yearScope({ required: false }), async (req, res) => {
  const doc = await findInSchool(m.StudentDocument, req.params.id, req);
  if (!mayOpen(req, await isOwn(req, doc.studentId), doc.type)) throw forbidden();
  const student = await findInSchool(m.Student, doc.studentId, req);
  await audit(req, 'student.open_document', { entityType: 'student', entityId: student.id, summary: student.name, after: { type: doc.type } });
  res.set('Cache-Control', 'private, no-store').json({ data: { kind: doc.kind, name: doc.name, url: await storage.urlFor(doc.key) } });
});

router.delete('/documents/:id', requirePerm('students.write'), yearScope({ required: false }), async (req, res) => {
  const doc = await findInSchool(m.StudentDocument, req.params.id, req);
  if (!mayDelete(req, await isOwn(req, doc.studentId), doc)) throw forbidden();
  const student = await findInSchool(m.Student, doc.studentId, req);
  await doc.destroy();
  await storage.remove(doc.key);
  await audit(req, 'student.delete_document', { entityType: 'student', entityId: student.id, summary: student.name, after: { type: doc.type } });
  res.status(204).end();
});

module.exports = router;
