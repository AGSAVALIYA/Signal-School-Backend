const { Op, QueryTypes } = require('sequelize');
const m = require('../../db/models');
const storage = require('../../utils/storage');
const { isStaff } = require('../../utils/scope');
const { badRequest, forbidden } = require('../../utils/errors');

// A work is one activity of a teacher: a topic marked as taught, in one class or in several at once, with one to three photos.
const MOST = 3;
const run = (sql, replacements, transaction, type) => m.sequelize.query(sql, { replacements, transaction, ...(type && { type }) });

const photoDto = async (p) => ({ id: p.id, url: await storage.urlFor(p.key), thumbUrl: await storage.thumbUrlFor(p.key) });
const photosOf = async (work) => Promise.all([...(work.photos ?? [])].sort((a, b) => a.id - b.id).map(photoDto));

// What everybody of the school may see. Never the rating or the remark, nor that there is one.
const plain = async (w) => ({
  id: w.id,
  taughtOn: w.taughtOn,
  subjectName: w.subjectName,
  content: w.content,
  classNames: w.classNames,
  note: w.note,
  userId: w.userId,
  teacherName: w.teacher?.name ?? null,
  photos: await photosOf(w),
});
const WITH = [
  { model: m.WorkPhoto, as: 'photos' },
  { model: m.User, as: 'teacher', attributes: ['id', 'name'] },
];

// Photos that this person uploaded and has not used yet. They are taken inside the transaction, so that none is used twice.
async function takePhotos(req, workId, photoIds, transaction) {
  if (!photoIds.length) return;
  const [count] = await m.WorkPhoto.update({ workId }, { where: { id: photoIds, schoolId: req.school.id, createdBy: req.user.id, workId: null }, transaction });
  if (count !== new Set(photoIds).size) throw badRequest('VALIDATION', { fields: { photoIds: 'INVALID' } });
}

const keyOf = (t) => `${t.subjectName.trim().toLowerCase()}|${t.content.trim().toLowerCase()}`;

// Topics that were just marked get their work: one for each activity. `topics`: only those that are new.
async function addWorks(req, topics, { date, completedBy, photoIds, note }, transaction) {
  const groups = Map.groupBy(topics, keyOf);
  for (const group of groups.values()) {
    const work = await m.TaughtWork.create(
      {
        schoolId: req.school.id,
        academicYearId: group[0].yearId,
        userId: completedBy,
        taughtOn: date,
        subjectName: group[0].subjectName,
        content: group[0].content,
        classNames: [...new Set(group.map((t) => t.sectionName))],
        note: note || null,
      },
      { transaction },
    );
    await takePhotos(req, work.id, photoIds, transaction);
    await m.TopicCompletion.update({ workId: work.id }, { where: { topicId: group.map((t) => t.id) }, transaction });
  }
}

// After ticks were taken back: a work for which no class is left goes with its photos, unless somebody has already written what they think
// of it; that one stays for them, marked. Returns the keys of the photos to delete once all is saved.
async function tidy(workIds, transaction) {
  const ids = [...new Set(workIds.filter(Boolean))];
  if (!ids.length) return [];
  await run(
    `UPDATE taught_works w SET class_names = left_.names, updated_at = now()
     FROM (SELECT tc.work_id, array_agg(DISTINCT cs.name ORDER BY cs.name) AS names FROM topic_completions tc JOIN topics t ON t.id = tc.topic_id
             JOIN subjects sb ON sb.id = t.subject_id JOIN class_sections cs ON cs.id = sb.class_section_id WHERE tc.work_id IN (:ids) GROUP BY 1) left_
     WHERE w.id = left_.work_id`,
    { ids },
    transaction,
  );
  const empty = await m.TaughtWork.findAll({
    where: { id: ids, [Op.and]: m.sequelize.literal('NOT EXISTS (SELECT 1 FROM topic_completions tc WHERE tc.work_id = "TaughtWork".id)') },
    include: [WITH[0]],
    transaction,
  });
  const [kept, gone] = [empty.filter((w) => w.reviewedAt), empty.filter((w) => !w.reviewedAt)];
  if (kept.length) await m.TaughtWork.update({ withdrawnAt: new Date() }, { where: { id: kept.map((w) => w.id) }, transaction });
  if (gone.length) await m.TaughtWork.destroy({ where: { id: gone.map((w) => w.id) }, transaction });
  return gone.flatMap((w) => w.photos.map((p) => p.key));
}

// Somebody changes photos or the note of a work: whoever did it, or the principal.
async function ownWork(req, id) {
  const work = await m.TaughtWork.findOne({ where: { id, schoolId: req.school.id, withdrawnAt: null }, include: WITH });
  if (work && work.userId !== req.user.id && !isStaff(req)) throw forbidden();
  return work;
}

// Photos nobody used within a day: the phone was closed before Save (jobs.js).
async function removeUnused() {
  const old = await m.WorkPhoto.findAll({ where: { workId: null, createdAt: { [Op.lt]: new Date(Date.now() - 86400000) } }, limit: 500 });
  if (!old.length) return;
  await m.WorkPhoto.destroy({ where: { id: old.map((p) => p.id), workId: null } });
  await Promise.all(old.map((p) => storage.remove(p.key)));
}

const select = (sql, replacements) => run(sql, replacements, undefined, QueryTypes.SELECT);

module.exports = { MOST, WITH, keyOf, plain, photoDto, takePhotos, addWorks, tidy, ownWork, removeUnused, select };
