const router = require('express').Router();
const { z } = require('zod');
const { QueryTypes } = require('sequelize');
const validate = require('../../middlewares/validate');
const { requirePerm, yearScope } = require('../../middlewares/auth');
const { cacheResponse } = require('../../utils/cache');
const m = require('../../db/models');
const audit = require('../../utils/audit');
const { findInSchool, assertSectionWrite, assertYearWritable, isStaff } = require('../../utils/scope');
const { conflict, forbidden, badRequest, notFound } = require('../../utils/errors');
const { zDate, todayIn } = require('../../utils/dates');

async function loadTree(subjectId) {
  return m.Chapter.findAll({
    where: { subjectId },
    include: [
      { model: m.Topic, include: [{ model: m.TopicCompletion, as: 'completion', include: [{ model: m.User, as: 'teacher', attributes: ['id', 'name'] }] }] },
    ],
    order: [
      ['sortOrder', 'ASC'],
      ['id', 'ASC'],
      [m.Topic, 'sortOrder', 'ASC'],
      [m.Topic, 'id', 'ASC'],
    ],
  });
}

const ids = (list) => list.map((x) => x.id).filter(Boolean);

const progressOf = (chapters) => {
  const topics = chapters.flatMap((c) => c.Topics);
  const done = topics.filter((t) => t.completion).length;
  return { total: topics.length, done, percent: topics.length ? Math.round((100 * done) / topics.length) : 0 };
};

router.get('/syllabus/subjects/:id', async (req, res) => {
  const subject = await findInSchool(m.Subject, req.params.id, req, { include: [{ model: m.ClassSection, attributes: ['id', 'name'] }] });
  const chapters = await loadTree(subject.id);
  res.json({ data: { subject, chapters, progress: progressOf(chapters) } });
});

// Saves the whole chapter/topic tree, updating rows in place by id so completion ticks survive edits.
router.put(
  '/syllabus/subjects/:id',
  requirePerm('syllabus.edit'),
  validate({
    body: z.object({
      chapters: z
        .array(
          z.object({
            id: z.number().int().optional(),
            name: z.string().trim().min(1).max(200),
            topics: z.array(z.object({ id: z.number().int().optional(), content: z.string().trim().min(1).max(500) })).max(200),
          }),
        )
        .max(200),
    }),
  }),
  async (req, res) => {
    const subject = await findInSchool(m.Subject, req.params.id, req);
    assertYearWritable(await m.AcademicYear.findByPk(subject.academicYearId));
    await m.sequelize.transaction(async (transaction) => {
      // Two people saving the same syllabus: one after the other, never mixed.
      await m.Subject.findByPk(subject.id, { attributes: ['id'], lock: transaction.LOCK.UPDATE, transaction });
      const existing = await m.Chapter.findAll({
        where: { subjectId: subject.id },
        include: [{ model: m.Topic, include: [{ model: m.TopicCompletion, as: 'completion' }] }],
        transaction,
      });
      const { chapters } = req.v.body;
      const known = { chapters: new Set(existing.map((c) => c.id)), topics: new Map(existing.flatMap((c) => c.Topics).map((t) => [t.id, t])) };
      const kept = { chapters: new Set(ids(chapters)), topics: new Set(ids(chapters.flatMap((c) => c.topics))) };
      if ([...kept.chapters].some((id) => !known.chapters.has(id)) || [...kept.topics].some((id) => !known.topics.has(id))) throw badRequest('VALIDATION');
      const removedTopics = [...known.topics.values()].filter((t) => !kept.topics.has(t.id));
      if (removedTopics.some((t) => t.completion)) throw conflict('TOPIC_HAS_COMPLETION');

      // A few statements whatever the size of the syllabus: new chapters first, because their topics need the ids.
      const news = chapters
        .map((c, i) => ({ schoolId: req.school.id, subjectId: subject.id, name: c.name, sortOrder: i, isNew: !c.id }))
        .filter((c) => c.isNew);
      const created = await m.Chapter.bulkCreate(news, { transaction });
      const chapterIds = chapters.map((c) => c.id || created.shift().id);
      const topics = chapters.flatMap((c, i) => c.topics.map((t, pos) => ({ id: t.id, chapterId: chapterIds[i], content: t.content, sortOrder: pos })));
      const run = (sql, rows) => rows.length && m.sequelize.query(sql, { replacements: { rows: JSON.stringify(rows) }, transaction });
      await run(
        `UPDATE chapters c SET name = v.name, sort_order = v.pos, updated_at = now()
         FROM jsonb_to_recordset(CAST(:rows AS jsonb)) AS v(id int, name text, pos int)
         WHERE c.id = v.id AND (c.name, c.sort_order) IS DISTINCT FROM (v.name, v.pos)`,
        chapters.map((c, pos) => ({ id: c.id, name: c.name, pos })).filter((c) => c.id),
      );
      await run(
        `UPDATE topics t SET content = v.content, sort_order = v."sortOrder", chapter_id = v."chapterId", updated_at = now()
         FROM jsonb_to_recordset(CAST(:rows AS jsonb)) AS v(id int, content text, "sortOrder" int, "chapterId" int)
         WHERE t.id = v.id AND (t.content, t.sort_order, t.chapter_id) IS DISTINCT FROM (v.content, v."sortOrder", v."chapterId")`,
        topics.filter((t) => t.id),
      );
      await m.Topic.bulkCreate(
        topics.filter((t) => !t.id).map(({ id: _id, ...t }) => ({ ...t, schoolId: req.school.id })),
        { transaction },
      );
      if (removedTopics.length) await m.Topic.destroy({ where: { id: removedTopics.map((t) => t.id) }, transaction });
      const removedChapters = [...known.chapters].filter((id) => !kept.chapters.has(id));
      if (removedChapters.length) await m.Chapter.destroy({ where: { id: removedChapters }, transaction });
    });
    await audit(req, 'syllabus.save', { entityType: 'subject', entityId: subject.id, summary: subject.name });
    const chapters = await loadTree(subject.id);
    res.json({ data: { subject, chapters, progress: progressOf(chapters) } });
  },
);

async function topicContext(req, id) {
  const topic = await findInSchool(m.Topic, id, req, { include: [m.Chapter] });
  const subject = await m.Subject.findByPk(topic.Chapter.subjectId);
  return { topic, subject };
}

router.post(
  '/syllabus/topics/:id/complete',
  requirePerm('syllabus.complete'),
  validate({ body: z.object({ date: zDate.optional(), teacherId: z.number().int().optional() }) }),
  async (req, res) => {
    const { topic, subject } = await topicContext(req, req.params.id);
    const year = await m.AcademicYear.findByPk(subject.academicYearId);
    assertYearWritable(year);
    await assertSectionWrite(req, subject.classSectionId, subject.id);
    const date = req.v.body.date || todayIn(req.school.timezone);
    if (date > todayIn(req.school.timezone)) throw badRequest('DATE_IN_FUTURE');
    if (req.v.body.date && (date < year.startDate || date > year.endDate)) throw badRequest('DATE_OUTSIDE_YEAR');
    let completedBy = req.user.id;
    if (req.v.body.teacherId && isStaff(req)) {
      const member = await m.UserSchool.findOne({ where: { userId: req.v.body.teacherId, schoolId: req.school.id } });
      if (!member) throw badRequest('VALIDATION', { fields: { teacherId: 'INVALID' } });
      completedBy = member.userId;
    }
    await m.sequelize.transaction(async (transaction) => {
      // Waits for somebody saving the syllabus, who may just have removed this topic; otherwise the tick would go with it.
      await m.Subject.findByPk(subject.id, { attributes: ['id'], lock: transaction.LOCK.SHARE, transaction });
      if (!(await m.Topic.count({ where: { id: topic.id }, transaction }))) throw notFound();
      await m.TopicCompletion.upsert(
        { schoolId: req.school.id, topicId: topic.id, completedBy, completedOn: date },
        { conflictFields: ['topic_id'], transaction },
      );
    });
    await audit(req, 'syllabus.complete', { entityType: 'topic', entityId: topic.id, summary: topic.content });
    res.json({
      data: await m.TopicCompletion.findOne({ where: { topicId: topic.id }, include: [{ model: m.User, as: 'teacher', attributes: ['id', 'name'] }] }),
    });
  },
);

router.delete('/syllabus/topics/:id/complete', requirePerm('syllabus.complete'), async (req, res) => {
  const { topic, subject } = await topicContext(req, req.params.id);
  assertYearWritable(await m.AcademicYear.findByPk(subject.academicYearId));
  const completion = await m.TopicCompletion.findOne({ where: { topicId: topic.id } });
  if (completion) {
    if (!isStaff(req) && completion.completedBy !== req.user.id) throw forbidden();
    await completion.destroy();
    await audit(req, 'syllabus.uncomplete', { entityType: 'topic', entityId: topic.id, summary: topic.content });
  }
  res.status(204).end();
});

// Progress per section and subject for the selected year.
router.get('/syllabus/progress', yearScope(), cacheResponse('syllabus-progress'), async (req, res) => {
  const rows = await m.sequelize.query(
    `SELECT cs.id AS "sectionId", cs.name AS "sectionName", sb.id AS "subjectId", sb.name AS "subjectName",
            count(t.id)::int AS total, count(tc.id)::int AS done, max(tc.completed_on) AS "lastCompletedOn"
     FROM subjects sb JOIN class_sections cs ON cs.id = sb.class_section_id JOIN grades g ON g.id = cs.grade_id
     LEFT JOIN chapters c ON c.subject_id = sb.id LEFT JOIN topics t ON t.chapter_id = c.id
     LEFT JOIN topic_completions tc ON tc.topic_id = t.id
     WHERE sb.academic_year_id = :y AND sb.school_id = :s
     GROUP BY cs.id, sb.id, g.sort_order ORDER BY g.sort_order, cs.sort_order, cs.name, sb.sort_order, sb.name`,
    { replacements: { y: req.year.id, s: req.school.id }, type: QueryTypes.SELECT },
  );
  res.json({ data: rows.map((r) => ({ ...r, percent: r.total ? Math.round((100 * r.done) / r.total) : 0 })) });
});

module.exports = router;
