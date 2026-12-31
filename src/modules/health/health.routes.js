const router = require('express').Router();
const { z } = require('zod');
const { QueryTypes } = require('sequelize');
const validate = require('../../middlewares/validate');
const { requirePerm, yearScope } = require('../../middlewares/auth');
const m = require('../../db/models');
const audit = require('../../utils/audit');
const { findInSchool, isStaff } = require('../../utils/scope');
const { badRequest, forbidden } = require('../../utils/errors');
const { atSchool } = require('../../utils/enrollment');
const { page } = require('../../utils/http');
const storage = require('../../utils/storage');
const { zDate, todayIn } = require('../../utils/dates');
const upload = require('../../middlewares/upload');
const { originalName } = require('../../utils/http');
const { childName } = require('../../utils/language');

const MOST = 6; // files of one check-up

const body = z.object({
  checkedOn: zDate,
  heightCm: z.number().min(30).max(250).nullish(),
  weightKg: z.number().min(2).max(200).nullish(),
  needsFollowUp: z.boolean().default(false),
  notes: z.string().trim().max(1000).nullish(),
  withFiles: z.boolean().default(false), // photos or PDFs follow, so nothing else needs to be written
});

const dto = (h) => ({
  id: h.id,
  checkedOn: h.checkedOn,
  heightCm: h.heightCm === null ? null : Number(h.heightCm),
  weightKg: h.weightKg === null ? null : Number(h.weightKg),
  needsFollowUp: h.needsFollowUp,
  notes: h.notes,
  createdBy: h.createdBy,
  author: h.author?.name ?? null,
});
const fileDto = async (f) => ({
  id: f.id,
  kind: f.kind,
  name: f.name,
  url: await storage.urlFor(f.key),
  thumbUrl: f.kind === 'photo' ? await storage.thumbUrlFor(f.key) : null,
});
const filesOf = async (h) => Promise.all((h.files ?? []).sort((a, b) => a.id - b.id).map(fileDto));

// Whoever wrote a check-up, or a principal, changes it.
async function ownCheck(req, id) {
  const row = await findInSchool(m.HealthCheck, id, req, { include: [{ model: m.HealthFile, as: 'files' }] });
  if (row.createdBy !== req.user.id && !isStaff(req)) throw forbidden();
  return row;
}

// Health camp / check-up history of one student, newest first.
router.get('/students/:id/health', async (req, res) => {
  const student = await findInSchool(m.Student, req.params.id, req);
  const rows = await m.HealthCheck.findAll({
    where: { studentId: student.id },
    include: [
      { model: m.User, as: 'author', attributes: ['name'] },
      { model: m.HealthFile, as: 'files' },
    ],
    order: [
      ['checkedOn', 'DESC'],
      ['id', 'DESC'],
    ],
  });
  res.json({ data: await Promise.all(rows.map(async (h) => ({ ...dto(h), files: await filesOf(h) }))) });
});

router.post('/students/:id/health', requirePerm('health.write'), validate({ body }), async (req, res) => {
  const student = await findInSchool(m.Student, req.params.id, req);
  const { withFiles, ...b } = req.v.body;
  if (b.checkedOn > todayIn(req.school.timezone)) throw badRequest('DATE_IN_FUTURE');
  if (b.heightCm == null && b.weightKg == null && !b.notes && !withFiles) throw badRequest('VALIDATION', { fields: { notes: 'REQUIRED' } });
  const row = await m.HealthCheck.create({ ...b, schoolId: req.school.id, studentId: student.id, createdBy: req.user.id });
  await audit(req, 'health.create', { entityType: 'student', entityId: student.id, summary: student.name });
  res.status(201).json({ data: { ...dto(row), files: [] } });
});

// A photo or a PDF for a check-up: the prescription, a report. One by one, so that a slow phone loses only the one that fails.
router.post('/health/:id/files', requirePerm('health.write'), upload.document(), async (req, res) => {
  const row = await ownCheck(req, req.params.id);
  if (row.files.length >= MOST) throw badRequest('TOO_MANY_FILES', { params: { max: MOST } });
  const student = await findInSchool(m.Student, row.studentId, req);
  const { kind, key } = await storage.saveDocument(req.file.buffer, `health/${req.school.id}`);
  let file;
  try {
    file = await m.HealthFile.create({ schoolId: req.school.id, healthCheckId: row.id, kind, key, name: originalName(req.file), createdBy: req.user.id });
  } catch (err) {
    await storage.remove(key); // the check-up was deleted meanwhile
    throw err;
  }
  await audit(req, 'health.add_file', { entityType: 'student', entityId: student.id, summary: student.name });
  res.status(201).json({ data: await fileDto(file) });
});

router.delete('/health/files/:id', requirePerm('health.write'), async (req, res) => {
  const file = await findInSchool(m.HealthFile, req.params.id, req);
  const row = await ownCheck(req, file.healthCheckId);
  const student = await findInSchool(m.Student, row.studentId, req);
  await file.destroy();
  await storage.remove(file.key);
  await audit(req, 'health.delete_file', { entityType: 'student', entityId: student.id, summary: student.name });
  res.status(204).end();
});

router.delete('/health/:id', requirePerm('health.write'), async (req, res) => {
  const row = await ownCheck(req, req.params.id);
  const student = await findInSchool(m.Student, row.studentId, req);
  await row.destroy();
  await Promise.all(row.files.map((f) => storage.remove(f.key)));
  await audit(req, 'health.delete', { entityType: 'student', entityId: student.id, summary: student.name });
  res.status(204).end();
});

// Children whose last check-up asked for a follow-up, longest waiting first, with their class.
router.get('/health/follow-ups', yearScope({ required: false }), async (req, res) => {
  const { limit, offset } = page(req.query);
  const rows = await m.sequelize.query(
    `SELECT latest."studentId", ${childName('st')} AS name, st.photo_key AS "photoKey", latest."checkedOn", latest.notes, cs.name AS "sectionName",
            count(*) OVER()::int AS total
     FROM (SELECT DISTINCT ON (h.student_id) h.student_id AS "studentId", h.checked_on AS "checkedOn", h.notes, h.needs_follow_up
           FROM health_checks h WHERE h.school_id = :s ORDER BY h.student_id, h.checked_on DESC, h.id DESC) latest
     JOIN students st ON st.id = latest."studentId" AND ${atSchool('st')}
     LEFT JOIN enrollments e ON e.student_id = st.id AND e.academic_year_id = :y
     LEFT JOIN class_sections cs ON cs.id = e.class_section_id
     WHERE latest.needs_follow_up ORDER BY latest."checkedOn", st.name, st.id LIMIT :limit OFFSET :offset`,
    { replacements: { s: req.school.id, y: req.year?.id ?? 0, limit, offset }, type: QueryTypes.SELECT },
  );
  res.json({ data: (await storage.withThumbs(rows)).map(({ total: _total, ...r }) => r), meta: { total: rows[0]?.total ?? 0 } });
});

module.exports = router;
