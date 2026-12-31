const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { reset, close, makeSchool, m } = require('./helpers');
const migrator = require('../src/db/migrator');

const dir = path.join(__dirname, '../src/db/migrations');
afterAll(close);

// Live databases have run these files. Changing one does nothing there, so their tables would differ from new ones: add a new
// migration instead, and its line here.
const RELEASED = {
  '0001-init': 'a694e700296ca753',
  '0002-performance': 'bbffcc3776eb1d31',
  '0003-school-theme': '7534ce133db0bdc9',
  '0004-attendance-cover': 'c46593edfc931589',
  '0005-refresh-rotation': 'b1ee880456ce5959',
  '0006-attendance-vacuum': '74edfe00a63526a9',
  '0007-request-keys': '473a6d6e0f43aead',
  '0008-guardian-relation': '1e06c24df4c149e6',
  '0009-cascade-indexes': '311f3d4c7280b478',
  '0010-no-guardian-language': 'f8380b81d575879d',
  '0011-look': '970b96a915ffe5d1',
  '0012-plan-by-month': 'be9b5599ecdace57',
  '0013-books': '2428c2b2c89f919d',
  '0014-report-forms': 'e8d68662b78d6ad1',
  '0015-staff-roles': 'db723f5ccf2d2d99',
  '0016-health-files': '7ea67bf8e6720cf1',
  '0017-role-names': '520a19f53461205a',
  '0018-aadhaar': 'c162365bf4a7aaf2',
  '0019-child-names-documents': '71522c8a66e2eaa2',
  '0020-staff-machines': 'e4ce42c7b11dc7d3',
  '0021-teacher-work': '1c01a8b468b78988',
  '0022-review-points': '5f872b9f91fc1312',
};

test('released migrations are unchanged, and new ones are listed', () => {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.up.sql'));
  const sums = files.map((f) => [
    f.replace('.up.sql', ''),
    createHash('sha256')
      .update(fs.readFileSync(path.join(dir, f)))
      .digest('hex')
      .slice(0, 16),
  ]);
  expect(Object.fromEntries(sums)).toEqual(RELEASED);
});

test('0017 gives a trust that is there the role of the project head, once, and takes it back without a loss', async () => {
  await reset();
  const A = await makeSchool('A');
  while ((await migrator.down()) !== '0017-role-names');
  await migrator.up();
  const [role] = await m.StaffRole.findAll({ raw: true });
  expect(role).toMatchObject({ organizationId: A.org.id, name: 'Project Head', scope: 'trust', nameTranslations: { mr: 'प्रकल्प प्रमुख' } });
  await m.UserSchool.update({ staffRoleId: role.id }, { where: { userId: A.owner.user.id } });
  while ((await migrator.down()) !== '0017-role-names');
  await migrator.up();
  expect(await m.UserSchool.findOne({ where: { userId: A.owner.user.id }, raw: true })).toMatchObject({ role: 'owner', staffRoleId: null });
  await reset();
});

test('0021 makes a work of everything that was ticked before', async () => {
  await reset();
  const A = await makeSchool('A');
  const second = await m.Subject.create({ schoolId: A.school.id, academicYearId: A.year.id, classSectionId: A.s2.id, name: 'maths' });
  const add = (subject, content) => m.Topic.create({ schoolId: A.school.id, subjectId: subject.id, month: 6, content });
  const topics = [A.topic, await add(second, 'counting'), await add(second, 'Adding')];
  const rows = topics.map((t) => ({ schoolId: A.school.id, topicId: t.id, completedBy: A.teacher.user.id, completedOn: A.year.startDate }));
  await m.TopicCompletion.bulkCreate(rows);
  while ((await migrator.down()) !== '0021-teacher-work');
  await migrator.up();
  const works = await m.TaughtWork.findAll({ order: ['content'], raw: true });
  expect(works.map((w) => [w.content, w.classNames, w.userId, w.taughtOn])).toEqual([
    ['Adding', ['Std 2 A'], A.teacher.user.id, A.year.startDate],
    ['Counting', ['Std 1 A', 'Std 2 A'], A.teacher.user.id, A.year.startDate],
  ]);
  const ticks = await m.TopicCompletion.findAll({ order: ['topicId'], raw: true });
  expect(ticks.map((t) => t.workId)).toEqual([works[1].id, works[1].id, works[0].id]);
});

test('0022 keeps what was written about a month', async () => {
  await reset();
  const A = await makeSchool('A');
  await m.TeacherReview.create({ schoolId: A.school.id, userId: A.teacher.user.id, month: '2026-12', rating: 4, remark: 'Good' });
  while ((await migrator.down()) !== '0022-review-points');
  await migrator.up();
  expect(await m.TeacherReview.findAll({ raw: true })).toMatchObject([{ month: '2026-12', rating: 4, remark: 'Good', points: {} }]);
});

test('0012 keeps every topic and tick of a school that planned by chapters', async () => {
  await reset();
  const A = await makeSchool('A');
  await m.TopicCompletion.create({ schoolId: A.school.id, topicId: A.topic.id, completedBy: A.teacher.user.id, completedOn: A.year.startDate });
  while ((await migrator.down()) !== '0012-plan-by-month');
  try {
    const [[chapter]] = await m.sequelize.query(`SELECT id, school_id FROM chapters LIMIT 1`);
    await m.sequelize.query(
      `UPDATE chapters SET name = 'Numbers'; INSERT INTO topics (school_id, chapter_id, content) VALUES (${chapter.school_id}, ${chapter.id}, 'Adding')`,
    );
  } finally {
    await migrator.up();
  }
  const topics = await m.Topic.findAll({ order: ['id'] });
  expect(topics.map((t) => [t.subjectId, t.content.replace(/^Numbers\W+/, '')])).toEqual([
    [A.maths.id, 'Counting'],
    [A.maths.id, 'Adding'],
  ]);
  expect(await m.TopicCompletion.findAll({ raw: true, attributes: ['topicId', 'completedBy'] })).toEqual([
    { topicId: A.topic.id, completedBy: A.teacher.user.id },
  ]);
});
