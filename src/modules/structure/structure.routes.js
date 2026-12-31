const router = require('express').Router();
const { z } = require('zod');
const { Op, QueryTypes } = require('sequelize');
const validate = require('../../middlewares/validate');
const { requirePerm, yearScope } = require('../../middlewares/auth');
const { cacheResponse } = require('../../utils/cache');
const {
  Grade,
  ClassSection,
  Subject,
  ActivityGroup,
  ActivityMember,
  Enrollment,
  TeacherAssignment,
  User,
  sequelize,
  SECTION_ORDER,
} = require('../../db/models');
const audit = require('../../utils/audit');
const { formOf } = require('../marks/forms');
const { findInSchool, assertSectionWrite, assertYearWritable, assertYearIdWritable } = require('../../utils/scope');
const { copySubjects } = require('../syllabus/syllabus.service');
const { giveRolls } = require('../../utils/rollNumbers');
const { conflict, badRequest } = require('../../utils/errors');

const name = z.string().trim().min(1).max(100);
const translations = z.record(z.string(), z.string().max(100)).optional();
const manage = requirePerm('structure.manage');

// "std 1" next to "Std 1" is the same class typed twice.
async function assertNameFree(Model, where, wanted, exceptId = 0) {
  if (!wanted) return;
  const sameName = sequelize.where(sequelize.fn('lower', sequelize.col('name')), wanted.toLowerCase());
  if (await Model.count({ where: { ...where, id: { [Op.ne]: exceptId }, [Op.and]: sameName } })) throw conflict('DUPLICATE', { fields: { name: 'DUPLICATE' } });
}

// The wizard numbers the classes and subjects of a year. A new one takes the last number of its sisters, so that it stands
// with them in the order of the names; where nobody numbered anything, all have 0 and the names decide.
const lastNumber = async (Model, where) => (await Model.max('sortOrder', { where })) ?? 0;

// ---- Grades (permanent levels such as "Std 1") ----
router.get('/grades', async (req, res) => {
  res.json({
    data: await Grade.findAll({
      where: { schoolId: req.school.id },
      order: [
        ['sortOrder', 'ASC'],
        ['id', 'ASC'],
      ],
    }),
  });
});

const gradeBody = z.object({
  name,
  nameTranslations: translations,
  sortOrder: z.number().int().optional(),
  nextGradeId: z.number().int().nullish(),
  isFinal: z.boolean().optional(),
});

router.post('/grades', manage, validate({ body: gradeBody }), async (req, res) => {
  await assertNameFree(Grade, { schoolId: req.school.id }, req.v.body.name);
  const max = (await Grade.max('sortOrder', { where: { schoolId: req.school.id } })) ?? -1;
  const grade = await Grade.create({ sortOrder: max + 1, ...req.v.body, schoolId: req.school.id });
  await audit(req, 'grade.create', { entityType: 'grade', entityId: grade.id, summary: grade.name });
  res.status(201).json({ data: grade });
});

router.patch('/grades/:id', manage, validate({ body: gradeBody.partial() }), async (req, res) => {
  const grade = await findInSchool(Grade, req.params.id, req);
  await assertNameFree(Grade, { schoolId: req.school.id }, req.v.body.name, grade.id);
  if (req.v.body.nextGradeId) {
    await findInSchool(Grade, req.v.body.nextGradeId, req);
    // Std 1 → Std 2 → Std 1: children would go round and round and never finish school.
    const all = await Grade.findAll({ where: { schoolId: req.school.id }, attributes: ['id', 'nextGradeId'], raw: true });
    const nextOf = new Map(all.map((g) => [g.id, g.nextGradeId]));
    for (let id = req.v.body.nextGradeId, steps = 0; id && steps <= all.length; id = nextOf.get(id), steps += 1)
      if (id === grade.id) throw badRequest('GRADE_CIRCLE', { fields: { nextGradeId: 'INVALID' } });
  }
  await grade.update(req.v.body);
  await audit(req, 'grade.update', { entityType: 'grade', entityId: grade.id, summary: grade.name, after: req.v.body });
  res.json({ data: grade });
});

// Reorder in one call: [{id, sortOrder}]
router.put('/grades/order', manage, validate({ body: z.array(z.object({ id: z.number().int(), sortOrder: z.number().int() })) }), async (req, res) => {
  await sequelize.transaction((transaction) =>
    Promise.all(req.v.body.map(({ id, sortOrder }) => Grade.update({ sortOrder }, { where: { id, schoolId: req.school.id }, transaction }))),
  );
  res.status(204).end();
});

router.delete('/grades/:id', manage, async (req, res) => {
  const grade = await findInSchool(Grade, req.params.id, req);
  await grade.destroy();
  await audit(req, 'grade.delete', { entityType: 'grade', entityId: grade.id, summary: grade.name });
  res.status(204).end();
});

// ---- Class sections (a grade in a year) ----
router.get('/sections', yearScope(), cacheResponse('sections'), async (req, res) => {
  const sections = await ClassSection.findAll({
    where: { schoolId: req.school.id, academicYearId: req.year.id },
    include: [
      { model: Grade, attributes: ['id', 'name', 'nameTranslations', 'sortOrder'] },
      { model: Subject, attributes: ['id', 'name', 'nameTranslations', 'sortOrder'] },
      { model: TeacherAssignment, include: [{ model: User, attributes: ['id', 'name'] }] },
    ],
    order: [...SECTION_ORDER, [Subject, 'sortOrder', 'ASC'], [Subject, 'name', 'ASC']],
  });
  const counts = await sequelize.query(
    `SELECT class_section_id AS id, count(*)::int AS n FROM enrollments WHERE academic_year_id = :y AND status NOT IN ('left', 'transferred') GROUP BY 1`,
    { replacements: { y: req.year.id }, type: QueryTypes.SELECT },
  );
  const byId = Object.fromEntries(counts.map((c) => [c.id, c.n]));
  res.json({
    data: sections.map((s) => {
      const j = s.toJSON();
      const classTeacher = j.TeacherAssignments.find((a) => a.role === 'class_teacher');
      return { ...j, reportForm: formOf(j.Grade?.name), studentCount: byId[s.id] || 0, classTeacher: classTeacher ? classTeacher.User : null };
    }),
  });
});

const sectionBody = z.object({ gradeId: z.number().int(), name: name.optional(), sortOrder: z.number().int().optional() });

// `likeId`: the new class gets the subjects of this class and their plan for the year.
router.post('/sections', manage, yearScope(), validate({ body: sectionBody.extend({ likeId: z.number().int().nullish() }) }), async (req, res) => {
  assertYearWritable(req.year);
  const { likeId, ...body } = req.v.body;
  const grade = await findInSchool(Grade, body.gradeId, req);
  if (likeId) await findInSchool(ClassSection, likeId, req);
  const year = { schoolId: req.school.id, academicYearId: req.year.id };
  await assertNameFree(ClassSection, year, body.name ?? grade.name);
  const sortOrder = await lastNumber(ClassSection, { ...year, gradeId: grade.id });
  const section = await sequelize.transaction(async (transaction) => {
    const created = await ClassSection.create({ name: grade.name, sortOrder, ...body, ...year }, { transaction });
    if (likeId) await copySubjects([{ from: likeId, to: created.id }], { schoolId: req.school.id, yearId: req.year.id, transaction });
    return created;
  });
  await audit(req, 'section.create', { entityType: 'section', entityId: section.id, summary: section.name });
  res.status(201).json({ data: section });
});

router.patch('/sections/:id', manage, validate({ body: sectionBody.partial() }), async (req, res) => {
  const section = await findInSchool(ClassSection, req.params.id, req);
  assertYearWritable(await section.getAcademicYear());
  if (req.v.body.gradeId) await findInSchool(Grade, req.v.body.gradeId, req);
  await assertNameFree(ClassSection, { academicYearId: section.academicYearId }, req.v.body.name, section.id);
  await section.update(req.v.body);
  await audit(req, 'section.update', { entityType: 'section', entityId: section.id, summary: section.name, after: req.v.body });
  res.json({ data: section });
});

// Roll numbers for a whole class: for those who have none, or for everybody anew. Also the class teacher and the office do it.
router.post(
  '/sections/:id/roll-numbers',
  requirePerm('students.write'),
  validate({ body: z.object({ order: z.enum(['name', 'girls', 'boys']).default('name'), anew: z.boolean().default(false) }) }),
  async (req, res) => {
    const section = await findInSchool(ClassSection, req.params.id, req);
    if (req.role !== 'clerk') await assertSectionWrite(req, section.id);
    await assertYearIdWritable(section.academicYearId);
    const count = await sequelize.transaction((transaction) => giveRolls([section.id], { ...req.v.body, transaction }));
    if (count) await audit(req, 'section.numbers', { entityType: 'section', entityId: section.id, summary: section.name, after: { count } });
    res.json({ data: { count } });
  },
);

router.delete('/sections/:id', manage, async (req, res) => {
  const section = await findInSchool(ClassSection, req.params.id, req);
  assertYearWritable(await section.getAcademicYear());
  if (await Enrollment.count({ where: { classSectionId: section.id } })) throw conflict('IN_USE');
  await section.destroy();
  await audit(req, 'section.delete', { entityType: 'section', entityId: section.id, summary: section.name });
  res.status(204).end();
});

// ---- Subjects ----
const subjectBody = z.object({ classSectionId: z.number().int(), name, nameTranslations: translations, sortOrder: z.number().int().optional() });

router.post('/subjects', manage, validate({ body: subjectBody }), async (req, res) => {
  const section = await findInSchool(ClassSection, req.v.body.classSectionId, req);
  assertYearWritable(await section.getAcademicYear());
  await assertNameFree(Subject, { classSectionId: section.id }, req.v.body.name);
  const sortOrder = await lastNumber(Subject, { classSectionId: section.id });
  const subject = await Subject.create({ sortOrder, ...req.v.body, schoolId: req.school.id, academicYearId: section.academicYearId });
  await audit(req, 'subject.create', { entityType: 'subject', entityId: subject.id, summary: `${subject.name} (${section.name})` });
  res.status(201).json({ data: subject });
});

router.patch('/subjects/:id', manage, validate({ body: subjectBody.omit({ classSectionId: true }).partial() }), async (req, res) => {
  const subject = await findInSchool(Subject, req.params.id, req);
  await assertYearIdWritable(subject.academicYearId);
  await assertNameFree(Subject, { classSectionId: subject.classSectionId }, req.v.body.name, subject.id);
  await subject.update(req.v.body);
  await audit(req, 'subject.update', { entityType: 'subject', entityId: subject.id, summary: subject.name, after: req.v.body });
  res.json({ data: subject });
});

router.delete('/subjects/:id', manage, async (req, res) => {
  const subject = await findInSchool(Subject, req.params.id, req);
  await assertYearIdWritable(subject.academicYearId);
  const [{ used }] = await sequelize.query(
    `SELECT (EXISTS (SELECT 1 FROM report_entries WHERE subject_id = :id)
          OR EXISTS (SELECT 1 FROM topic_completions tc JOIN topics t ON t.id = tc.topic_id WHERE t.subject_id = :id)) AS used`,
    { replacements: { id: subject.id }, type: QueryTypes.SELECT },
  );
  if (used) throw conflict('IN_USE');
  await subject.destroy();
  await audit(req, 'subject.delete', { entityType: 'subject', entityId: subject.id, summary: subject.name });
  res.status(204).end();
});

// ---- Activities (extra subjects / clubs) ----
router.get('/activities', yearScope(), async (req, res) => {
  const rows = await sequelize.query(
    `SELECT g.id, g.name, g.name_translations AS "nameTranslations", count(m.enrollment_id)::int AS "memberCount"
     FROM activity_groups g LEFT JOIN activity_members m ON m.activity_group_id = g.id
     WHERE g.academic_year_id = :y AND g.school_id = :s GROUP BY g.id ORDER BY g.name`,
    { replacements: { y: req.year.id, s: req.school.id }, type: QueryTypes.SELECT },
  );
  res.json({ data: rows });
});

router.post('/activities', manage, yearScope(), validate({ body: z.object({ name, nameTranslations: translations }) }), async (req, res) => {
  assertYearWritable(req.year);
  const group = await ActivityGroup.create({ ...req.v.body, schoolId: req.school.id, academicYearId: req.year.id });
  await audit(req, 'activity.create', { entityType: 'activity', entityId: group.id, summary: group.name });
  res.status(201).json({ data: group });
});

router.patch('/activities/:id', manage, validate({ body: z.object({ name: name.optional(), nameTranslations: translations }) }), async (req, res) => {
  const group = await findInSchool(ActivityGroup, req.params.id, req);
  await assertYearIdWritable(group.academicYearId);
  await group.update(req.v.body);
  await audit(req, 'activity.update', { entityType: 'activity', entityId: group.id, summary: group.name });
  res.json({ data: group });
});

router.delete('/activities/:id', manage, async (req, res) => {
  const group = await findInSchool(ActivityGroup, req.params.id, req);
  await assertYearIdWritable(group.academicYearId);
  await group.destroy();
  await audit(req, 'activity.delete', { entityType: 'activity', entityId: group.id, summary: group.name });
  res.status(204).end();
});

// Replace the member list of an activity in one call.
router.put('/activities/:id/members', manage, validate({ body: z.object({ enrollmentIds: z.array(z.number().int()).max(5000) }) }), async (req, res) => {
  const group = await findInSchool(ActivityGroup, req.params.id, req);
  await assertYearIdWritable(group.academicYearId);
  const ids = [...new Set(req.v.body.enrollmentIds)];
  const valid = await Enrollment.count({ where: { id: ids, academicYearId: group.academicYearId, schoolId: req.school.id } });
  if (valid !== ids.length) throw badRequest('VALIDATION', { fields: { enrollmentIds: 'INVALID' } });
  await sequelize.transaction(async (transaction) => {
    await ActivityMember.destroy({ where: { activityGroupId: group.id }, transaction });
    await ActivityMember.bulkCreate(
      ids.map((enrollmentId) => ({ activityGroupId: group.id, enrollmentId })),
      { transaction },
    );
  });
  await audit(req, 'activity.members', { entityType: 'activity', entityId: group.id, summary: `${group.name}: ${ids.length}` });
  res.json({ data: { memberCount: ids.length } });
});

router.get('/activities/:id/members', async (req, res) => {
  const group = await findInSchool(ActivityGroup, req.params.id, req);
  const rows = await ActivityMember.findAll({ where: { activityGroupId: group.id }, attributes: ['enrollmentId'] });
  res.json({ data: rows.map((r) => r.enrollmentId) });
});

module.exports = router;
