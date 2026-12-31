const { QueryTypes } = require('sequelize');
const m = require('../../db/models');
const { inClass } = require('../../utils/enrollment');
const { assertSectionWrite, isStaff, wholeSchool } = require('../../utils/scope');
const { conflict, badRequest, forbidden, notFound } = require('../../utils/errors');
const storage = require('../../utils/storage');
const { addWorks, tidy } = require('../teacher-work/works.service');

// The syllabus is a plan by month: subject → month of the school year → topics. "Place" is where a month stands in the
// school year: 0 for the month in which the year begins.

const q = (sql, replacements, transaction) => m.sequelize.query(sql, { replacements, transaction, type: QueryTypes.SELECT });
const run = (sql, replacements, transaction) => m.sequelize.query(sql, { replacements, transaction });
const percentOf = (done, total) => (total ? Math.round((100 * done) / total) : 0);

const firstMonth = (year) => Number(year.startDate.slice(5, 7));
const placeOf = (year, month) => (month - firstMonth(year) + 12) % 12;
const monthsOf = (year) => Array.from({ length: 12 }, (_, i) => ((firstMonth(year) - 1 + i) % 12) + 1);
// Before the year: -1, nothing is due yet. After it: 12, everything was.
const placeNow = (year, today) => (today < year.startDate ? -1 : today > year.endDate ? 12 : placeOf(year, Number(today.slice(5, 7))));
// The month to open: this one, or the first or last one of a year that has not begun or is over.
const monthNow = (year, today) => Number((today < year.startDate ? year.startDate : today > year.endDate ? year.endDate : today).slice(5, 7));

const PLACE = `(t.month - :first + 12) % 12`;
// Classes with the number of their children, and the place of the month in which the first child came: what was planned
// before nobody could teach, so it is not behind (a school that starts with this app in December, a new class). Without children: NULL, nothing is late.
const CLASSES = `classes AS (
  SELECT cs.id, cs.name, cs.sort_order, g.sort_order AS level, count(e.id) FILTER (WHERE ${inClass('e')})::int AS children,
         (extract(month FROM CASE WHEN count(e.id) > 0 THEN greatest(min(coalesce(e.enrolled_on, :start)), CAST(:start AS date)) END)::int - :first + 12) % 12 AS since
  FROM class_sections cs JOIN grades g ON g.id = cs.grade_id LEFT JOIN enrollments e ON e.class_section_id = cs.id
  WHERE cs.school_id = :s AND cs.academic_year_id = :y GROUP BY cs.id, g.sort_order)`;
// The subjects a person teaches, also all of the class whose class teacher they are.
const MINE = `EXISTS (SELECT 1 FROM teacher_assignments ta WHERE ta.class_section_id = sb.class_section_id AND ta.user_id = :u
                AND (ta.subject_id = sb.id OR ta.role = 'class_teacher'))`;
const LATE = `tc.id IS NULL AND ${PLACE} < :now AND ${PLACE} >= cs.since`;
const base = (year, today) => ({ s: year.schoolId, y: year.id, start: year.startDate, first: firstMonth(year), now: placeNow(year, today) });

// How far every subject is: the topics of one month, those of earlier months that are still open, and the whole year.
async function progress(year, today, { month = monthNow(year, today), userId } = {}) {
  const rows = await q(
    `WITH ${CLASSES}
     SELECT cs.id AS "sectionId", cs.name AS "sectionName", cs.children, sb.id AS "subjectId", sb.name AS "subjectName",
            count(t.id) FILTER (WHERE t.month = :month)::int AS "monthTotal", count(tc.id) FILTER (WHERE t.month = :month)::int AS "monthDone",
            count(t.id) FILTER (WHERE ${LATE})::int AS late, count(t.id)::int AS total, count(tc.id)::int AS done, max(tc.completed_on) AS "lastCompletedOn"
     FROM subjects sb JOIN classes cs ON cs.id = sb.class_section_id
     LEFT JOIN topics t ON t.subject_id = sb.id LEFT JOIN topic_completions tc ON tc.topic_id = t.id
     WHERE sb.academic_year_id = :y ${userId ? `AND ${MINE}` : ''}
     GROUP BY cs.id, cs.name, cs.children, cs.level, cs.sort_order, sb.id ORDER BY cs.level, cs.sort_order, cs.name, sb.sort_order, sb.name`,
    { ...base(year, today), month, u: userId },
  );
  return rows.map((r) => ({ ...r, percent: percentOf(r.monthDone, r.monthTotal) }));
}

// The year at a glance: how much is planned, taught and still open in each of its twelve months. `which`: a condition on sb.
async function glance(year, today, which = 'true', args = {}) {
  const rows = await q(
    `WITH ${CLASSES}
     SELECT t.month, count(t.id)::int AS total, count(tc.id)::int AS done, count(t.id) FILTER (WHERE ${LATE})::int AS late
     FROM subjects sb JOIN classes cs ON cs.id = sb.class_section_id JOIN topics t ON t.subject_id = sb.id LEFT JOIN topic_completions tc ON tc.topic_id = t.id
     WHERE sb.academic_year_id = :y AND ${which} GROUP BY t.month`,
    { ...base(year, today), ...args },
  );
  const counted = new Map(rows.map((r) => [r.month, r]));
  const now = placeNow(year, today);
  return monthsOf(year).map((x, i) => ({ total: 0, done: 0, late: 0, ...counted.get(x), month: x, when: i < now ? 'past' : i === now ? 'now' : 'later' }));
}

// The work a tick belongs to, and how many photos show it.
const WORK = `tc.work_id AS "workId", (SELECT count(*) FROM work_photos wp WHERE wp.work_id = tc.work_id)::int AS photos`;

// The plan of one month: of a class, or of all subjects somebody teaches.
async function plan(req, year, today, { month = monthNow(year, today), sectionId } = {}) {
  const which = sectionId ? 'sb.class_section_id = :section' : MINE;
  const args = { section: sectionId ?? null, u: req.user.id };
  const [months, rows] = await Promise.all([
    glance(year, today, which, args),
    q(
      `WITH ${CLASSES}
       SELECT sb.id AS "subjectId", sb.name, cs.id AS "sectionId", cs.name AS "sectionName", ${MINE} AS mine,
              t.id, t.content, tc.completed_on AS "completedOn", tc.completed_by AS "completedBy", u.name AS "teacherName", ${WORK}
       FROM subjects sb JOIN classes cs ON cs.id = sb.class_section_id
       LEFT JOIN topics t ON t.subject_id = sb.id AND t.month = :month LEFT JOIN topic_completions tc ON tc.topic_id = t.id LEFT JOIN users u ON u.id = tc.completed_by
       WHERE sb.academic_year_id = :y AND ${which}
       ORDER BY cs.level, cs.sort_order, cs.name, sb.sort_order, sb.name, sb.id, t.sort_order, t.id`,
      { ...base(year, today), ...args, month },
    ),
  ]);
  const subjects = new Map();
  for (const { subjectId, name, sectionId: section, sectionName, mine, ...topic } of rows) {
    if (!subjects.has(subjectId)) subjects.set(subjectId, { id: subjectId, name, sectionId: section, sectionName, mine: mine || wholeSchool(req), topics: [] });
    if (topic.id) subjects.get(subjectId).topics.push(topic);
  }
  return { month, months, subjects: [...subjects.values()] };
}

const TOPIC_ORDER = `(t.month - :first + 12) % 12, t.sort_order, t.id`;

// One subject with its plan for the whole year, and the same subject in the other classes (`same`: planned alike).
async function subjectPlan(subject, year) {
  const args = { id: subject.id, y: year.id, s: year.schoolId, first: firstMonth(year) };
  const [topics, others] = await Promise.all([
    q(
      `SELECT t.id, t.month, t.content, tc.completed_on AS "completedOn", tc.completed_by AS "completedBy", u.name AS "teacherName", ${WORK}
       FROM topics t LEFT JOIN topic_completions tc ON tc.topic_id = t.id LEFT JOIN users u ON u.id = tc.completed_by
       WHERE t.subject_id = :id ORDER BY ${TOPIC_ORDER}`,
      args,
    ),
    q(
      `WITH plans AS (
         SELECT sb.id, sb.class_section_id, coalesce(md5(string_agg(t.month || ' ' || t.content, E'\\n' ORDER BY ${TOPIC_ORDER})), '') AS plan, count(t.id)::int AS total
         FROM subjects sb LEFT JOIN topics t ON t.subject_id = sb.id
         WHERE sb.school_id = :s AND sb.academic_year_id = :y AND lower(sb.name) = (SELECT lower(name) FROM subjects WHERE id = :id) GROUP BY sb.id)
       SELECT p.id, cs.id AS "sectionId", cs.name AS "sectionName", p.total, p.plan = (SELECT plan FROM plans WHERE id = :id) AS same
       FROM plans p JOIN class_sections cs ON cs.id = p.class_section_id JOIN grades g ON g.id = cs.grade_id
       WHERE p.id <> :id ORDER BY g.sort_order, cs.sort_order, cs.name`,
      args,
    ),
  ]);
  const done = topics.filter((t) => t.completedOn).length;
  return { subject, months: monthsOf(year), topics, others, progress: { total: topics.length, done, percent: percentOf(done, topics.length) } };
}

// Brings the plan of one subject to `wanted` ([{ id?, month, content }], in order). Rows are changed in place by their id, so
// that what is taught stays so. A few statements, whatever the size of the plan.
async function write(subject, known, wanted, transaction) {
  const kept = new Set(wanted.map((t) => t.id).filter(Boolean));
  const removed = known.filter((t) => !kept.has(t.id));
  if (removed.some((t) => t.taught)) throw conflict('TOPIC_HAS_COMPLETION');
  const rows = wanted.map((t, place) => ({ ...t, place }));
  const json = (list) => ({ rows: JSON.stringify(list) });
  await run(
    `UPDATE topics t SET month = v.month, content = v.content, sort_order = v.place, updated_at = now()
     FROM jsonb_to_recordset(CAST(:rows AS jsonb)) AS v(id int, month int, content text, place int)
     WHERE t.id = v.id AND (t.month, t.content, t.sort_order) IS DISTINCT FROM (v.month, v.content, v.place)`,
    json(rows.filter((t) => t.id)),
    transaction,
  );
  await m.Topic.bulkCreate(
    rows.filter((t) => !t.id).map(({ month, content, place }) => ({ schoolId: subject.schoolId, subjectId: subject.id, month, content, sortOrder: place })),
    { transaction, returning: false },
  );
  if (removed.length) await m.Topic.destroy({ where: { id: removed.map((t) => t.id) }, transaction });
}

const alike = (t) => `${t.month} ${t.content.trim().toLowerCase()}`;

// Saves the plan of a subject, and the same plan for `others` (subjects of other classes). There, a topic planned for the same
// month in the same words is the same topic; one that was taught stays, also when the new plan does not have it.
async function save(subject, others, topics) {
  await m.sequelize.transaction(async (transaction) => {
    const all = [subject, ...others];
    // Two people saving the same plan: one after the other, never mixed.
    await run(`SELECT id FROM subjects WHERE id IN (:ids) ORDER BY id FOR UPDATE`, { ids: all.map((x) => x.id) }, transaction);
    const rows = await q(
      `SELECT t.id, t.subject_id AS "subjectId", t.month, t.content, tc.id IS NOT NULL AS taught
       FROM topics t LEFT JOIN topic_completions tc ON tc.topic_id = t.id WHERE t.subject_id IN (:ids) ORDER BY t.sort_order, t.id`,
      { ids: all.map((x) => x.id) },
      transaction,
    );
    const knownOf = (x) => rows.filter((t) => t.subjectId === x.id);
    const own = knownOf(subject);
    const ids = topics.flatMap((t) => t.id ?? []);
    if (new Set(ids).size < ids.length || ids.some((id) => !own.some((k) => k.id === id))) throw badRequest('VALIDATION');
    await write(subject, own, topics, transaction);
    for (const other of others) {
      const known = knownOf(other);
      const free = new Map();
      for (const t of known) free.set(alike(t), [...(free.get(alike(t)) ?? []), t]);
      const wanted = topics.map(({ month, content }) => ({ id: free.get(alike({ month, content }))?.shift()?.id, month, content }));
      const used = new Set(wanted.map((t) => t.id));
      await write(other, known, [...wanted, ...known.filter((t) => t.taught && !used.has(t.id))], transaction);
    }
  });
}

// The topics with their subjects, when this person may say what was taught in all of them.
async function topicsToTick(req, ids) {
  const topics = await q(
    `SELECT t.id, t.content, sb.id AS "subjectId", sb.name AS "subjectName", sb.class_section_id AS "sectionId", cs.name AS "sectionName",
            sb.academic_year_id AS "yearId", tc.completed_by AS "completedBy", tc.work_id AS "workId", tc.id IS NOT NULL AS taught
     FROM topics t JOIN subjects sb ON sb.id = t.subject_id JOIN class_sections cs ON cs.id = sb.class_section_id LEFT JOIN topic_completions tc ON tc.topic_id = t.id
     WHERE t.id IN (:ids) AND t.school_id = :s ORDER BY t.id`,
    { ids, s: req.school.id },
  );
  if (topics.length !== new Set(ids).size) throw notFound();
  if (new Set(topics.map((t) => t.yearId)).size > 1) throw badRequest('VALIDATION');
  for (const [subjectId, sectionId] of new Map(topics.map((t) => [t.subjectId, t.sectionId]))) await assertSectionWrite(req, sectionId, subjectId);
  return topics;
}

// Marks topics as taught. New ones become a work of the teacher, with its photos (works.service.js). One that is marked already keeps its
// photos: only the day changes, and for the principal who it was; a colleague's stays theirs.
async function markTaught(req, topics, { date, completedBy, photoIds = [], note }) {
  const ids = topics.map((t) => t.id);
  await m.sequelize.transaction(async (transaction) => {
    // Waits for somebody saving the plan, who may just have removed one of these; otherwise the tick would go with it.
    await run(
      `SELECT id FROM subjects WHERE id IN (:ids) ORDER BY id FOR SHARE`,
      { ids: [...new Set(topics.map((t) => t.subjectId))].sort((a, b) => a - b) },
      transaction,
    );
    if ((await m.Topic.count({ where: { id: ids }, transaction })) !== ids.length) throw notFound();
    const added = await q(
      `INSERT INTO topic_completions (school_id, topic_id, completed_by, completed_on) SELECT school_id, id, :by, :date FROM topics WHERE id IN (:ids)
       ON CONFLICT (topic_id) DO NOTHING RETURNING topic_id AS id`,
      { ids, by: completedBy, date },
      transaction,
    );
    const fresh = new Set(added.map((t) => t.id));
    const known = ids.filter((id) => !fresh.has(id));
    if (known.length)
      await run(
        `WITH changed AS (
           UPDATE topic_completions SET completed_by = :by, completed_on = :date, updated_at = now()
           WHERE topic_id IN (:known) AND (:staff OR completed_by = :by) RETURNING work_id)
         UPDATE taught_works SET user_id = :by, taught_on = :date, updated_at = now() WHERE id IN (SELECT work_id FROM changed)`,
        { known, by: completedBy, date, staff: isStaff(req) },
        transaction,
      );
    if (fresh.size)
      await addWorks(
        req,
        topics.filter((t) => fresh.has(t.id)),
        { date, completedBy, photoIds, note },
        transaction,
      );
  });
}

// Teachers take back their own ticks only, the principal every one. The photos go too (works.service.js).
async function unmark(req, topics) {
  if (!isStaff(req) && topics.some((t) => t.taught && t.completedBy !== req.user.id)) throw forbidden();
  const keys = await m.sequelize.transaction(async (transaction) => {
    await m.TopicCompletion.destroy({ where: { topicId: topics.map((t) => t.id) }, transaction });
    return tidy(
      topics.map((t) => t.workId),
      transaction,
    );
  });
  await Promise.all(keys.map(storage.remove));
}

// Copies the subjects of classes into other classes, with their plan (what was taught is never copied):
// pairs [{ from, to }] of class ids. Returns the new subjects [{ id, from, sectionId }] and the number of topics.
async function copySubjects(pairs, { schoolId, yearId, syllabus = true, transaction }) {
  if (!pairs.length) return { subjects: [], topics: 0 };
  const args = { pairs: JSON.stringify(pairs), s: schoolId, y: yearId };
  const [subjects] = await run(
    `INSERT INTO subjects (school_id, academic_year_id, class_section_id, name, name_translations, sort_order, copied_from_id)
     SELECT :s, :y, v."to", sb.name, sb.name_translations, sb.sort_order, sb.id
     FROM jsonb_to_recordset(CAST(:pairs AS jsonb)) AS v("from" int, "to" int) JOIN subjects sb ON sb.class_section_id = v."from" AND sb.school_id = :s
     RETURNING id, copied_from_id AS "from", class_section_id AS "sectionId"`,
    args,
    transaction,
  );
  if (!syllabus || !subjects.length) return { subjects, topics: 0 };
  const [, topics] = await run(
    `INSERT INTO topics (school_id, subject_id, month, content, sort_order, copied_from_id)
     SELECT :s, v.id, t.month, t.content, t.sort_order, t.id
     FROM jsonb_to_recordset(CAST(:rows AS jsonb)) AS v(id int, "from" int) JOIN topics t ON t.subject_id = v."from"`,
    { rows: JSON.stringify(subjects), s: schoolId },
    transaction,
  );
  return { subjects, topics };
}

module.exports = { progress, glance, plan, subjectPlan, save, topicsToTick, markTaught, unmark, copySubjects, monthsOf, monthNow, percentOf };
