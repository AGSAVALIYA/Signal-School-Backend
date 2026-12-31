const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const ExcelJS = require('exceljs');
const { as, reset, close, makeSchool, today, m, photoIds } = require('./helpers');
const env = require('../src/config/env');
const { addDays } = require('../src/utils/dates');
const { runMaintenance } = require('../src/jobs');

let A;
let picture;
beforeAll(async () => {
  picture = await sharp({ create: { width: 2000, height: 1500, channels: 3, background: '#8ac' } })
    .jpeg()
    .toBuffer();
});
beforeEach(async () => {
  await reset();
  A = await makeSchool('A');
});
afterAll(close);

const upload = async (who) => (await as(who).post('/syllabus/photos').attach('photo', picture, 'class.jpg').expect(201)).body.data;
const taught = (who, topics, more) =>
  as(who)
    .post('/syllabus/taught')
    .send({ topicIds: topics.map((t) => t.id), ...more });
const month = () => today().slice(0, 7);
const mine = async (who) => (await as(who).get(`/my-work?month=${month()}`).expect(200)).body;
const report = async (who = A.admin, query = `month=${month()}`) => (await as(who).get(`/teacher-work/${A.teacher.user.id}?${query}`).expect(200)).body.data;
const code = async (request) => (await request).body.error?.code;
const onDisk = async (photo) => {
  const row = await m.WorkPhoto.findByPk(photo.id);
  return fs.existsSync(path.join(path.resolve(env.UPLOAD_DIR), row.key));
};
// Counting for Std 1 A and Std 2 A, both taught by the same teacher.
async function twoClasses() {
  const subject = await m.Subject.create({ schoolId: A.school.id, academicYearId: A.year.id, classSectionId: A.s2.id, name: 'Maths' });
  await m.TeacherAssignment.create({
    schoolId: A.school.id,
    academicYearId: A.year.id,
    userId: A.teacher.user.id,
    classSectionId: A.s2.id,
    subjectId: subject.id,
    role: 'subject_teacher',
  });
  return m.Topic.create({ schoolId: A.school.id, subjectId: subject.id, month: A.topic.month, content: 'counting', sortOrder: 0 });
}

describe('marking a topic as taught', () => {
  test('needs one to three photos of the teacher, for one activity at a time', async () => {
    expect(await code(taught(A.teacher, [A.topic]))).toBe('PHOTOS_NEEDED');
    expect(await code(taught(A.teacher, [A.topic], { photoIds: await photoIds(A.teacher, 4) }))).toBe('VALIDATION');
    // Somebody else's photo, and one that does not exist.
    expect(await code(taught(A.teacher, [A.topic], { photoIds: await photoIds(A.teacher2) }))).toBe('VALIDATION');
    expect(await code(taught(A.teacher, [A.topic], { photoIds: [999999] }))).toBe('VALIDATION');
    const other = await m.Topic.create({ schoolId: A.school.id, subjectId: A.maths.id, month: A.topic.month, content: 'Adding' });
    expect(await code(taught(A.teacher, [A.topic, other], { photoIds: await photoIds(A.teacher) }))).toBe('VALIDATION');
    expect([await m.TopicCompletion.count(), await m.TaughtWork.count()]).toEqual([0, 0]);
    const ids = await photoIds(A.teacher, 3);
    await taught(A.teacher, [A.topic], { photoIds: ids }).expect(200);
    // A photo shows one activity.
    expect(await code(taught(A.teacher, [other], { photoIds: ids.slice(0, 1) }))).toBe('VALIDATION');
  });

  test('is one work for all classes at once, with photos made smaller, and a note', async () => {
    const second = await twoClasses();
    const photo = await upload(A.teacher);
    expect(photo).toEqual({ id: expect.any(Number), url: expect.stringContaining('/files/work/'), thumbUrl: expect.stringContaining('.thumb.jpg') });
    const file = await sharp(path.join(path.resolve(env.UPLOAD_DIR), (await m.WorkPhoto.findByPk(photo.id)).key)).metadata();
    expect([file.width, file.height]).toEqual([1280, 960]);
    await taught(A.teacher, [A.topic, second], { photoIds: [photo.id], note: ' With beads ' }).expect(200);
    const { data, meta } = await mine(A.teacher);
    expect(meta.total).toBe(1);
    expect(data[0]).toMatchObject({ content: 'Counting', subjectName: 'Maths', classNames: ['Std 1 A', 'Std 2 A'], note: 'With beads', taughtOn: today() });
    expect(data[0].photos).toHaveLength(1);
    const plan = (await as(A.teacher).get('/syllabus/plan')).body.data.subjects.flatMap((s) => s.topics);
    expect(plan.map((t) => [t.workId, t.photos])).toEqual([[data[0].id, 1], [data[0].id, 1]]); // prettier-ignore
    expect((await as(A.teacher2).get(`/syllabus/works/${data[0].id}`).expect(200)).body.data.teacherName).toBe('Teacher A');
  });

  test('a principal who fills in for somebody may do it without photos, several topics at once', async () => {
    const second = await twoClasses();
    const other = await m.Topic.create({ schoolId: A.school.id, subjectId: A.maths.id, month: A.topic.month, content: 'Adding' });
    await taught(A.admin, [A.topic, second, other], { teacherId: A.teacher.user.id }).expect(200);
    expect((await mine(A.teacher)).data.map((w) => [w.content, w.photos.length]).sort()).toEqual([['Adding', 0], ['Counting', 0]]); // prettier-ignore
  });

  test('photos can be added up to three, and one always stays', async () => {
    await taught(A.teacher, [A.topic], { photoIds: [(await upload(A.teacher)).id] }).expect(200);
    const [work] = (await mine(A.teacher)).data;
    const change = (who, body) => as(who).patch(`/syllabus/works/${work.id}`).send(body);
    expect(await code(as(A.teacher).delete(`/syllabus/photos/${work.photos[0].id}`))).toBe('PHOTOS_NEEDED');
    const more = await upload(A.teacher);
    expect((await change(A.teacher, { photoIds: [more.id], note: 'Again' }).expect(200)).body.data).toMatchObject({ note: 'Again', photos: [{}, {}] });
    expect(await code(change(A.teacher, { photoIds: await photoIds(A.teacher, 2) }))).toBe('TOO_MANY_FILES');
    await change(A.teacher2, { note: 'x' }).expect(403);
    await as(A.teacher2).delete(`/syllabus/photos/${more.id}`).expect(403);
    await as(A.teacher).delete(`/syllabus/photos/${work.photos[0].id}`).expect(204);
    expect((await mine(A.teacher)).data[0]).toMatchObject({ note: 'Again', photos: [{ id: more.id }] });
    await A.year.update({ status: 'closed' });
    expect(await code(change(A.teacher, { note: 'x' }))).toBe('YEAR_CLOSED');
  });

  test('taken back, the work and its photos are gone; for one class of two it stays for the other', async () => {
    const second = await twoClasses();
    const photo = await upload(A.teacher);
    await taught(A.teacher, [A.topic, second], { photoIds: [photo.id] }).expect(200);
    const file = path.join(path.resolve(env.UPLOAD_DIR), (await m.WorkPhoto.findByPk(photo.id)).key);
    const back = (topics) =>
      as(A.teacher)
        .post('/syllabus/not-taught')
        .send({ topicIds: topics.map((t) => t.id) })
        .expect(200);
    await back([A.topic]);
    expect((await mine(A.teacher)).data).toMatchObject([{ classNames: ['Std 2 A'] }]);
    expect(await onDisk(photo)).toBe(true);
    await back([second]);
    expect([(await mine(A.teacher)).data, await m.WorkPhoto.count(), fs.existsSync(file)]).toEqual([[], 0, false]);
  });

  test('photos that nobody used are deleted after a day', async () => {
    const [old, fresh] = [await upload(A.teacher), await upload(A.teacher)];
    await m.sequelize.query(`UPDATE work_photos SET created_at = now() - interval '2 days' WHERE id = ${old.id}`);
    await runMaintenance();
    expect((await m.WorkPhoto.findAll({ raw: true })).map((p) => p.id)).toEqual([fresh.id]);
  });
});

// Names of the sheets of an Excel file and how many rows each has.
const sheets = async (url) => {
  const res = await as(A.admin)
    .get(url)
    .buffer()
    .parse((r, done) => {
      const parts = [];
      r.on('data', (x) => parts.push(x)).on('end', () => done(null, Buffer.concat(parts)));
    });
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(res.body);
  return book.worksheets.map((w) => [w.name, w.rowCount]);
};

describe('what the school thinks of it', () => {
  const judge = (who, work, body) => as(who).put(`/teacher-work/works/${work.id}`).send(body);
  test('is seen by the principal and never by the teacher', async () => {
    await taught(A.teacher, [A.topic], { photoIds: await photoIds(A.teacher, 2), note: 'Beads' }).expect(200);
    const [work] = (await report()).works;
    expect(work).toMatchObject({ content: 'Counting', rating: null, reviewedAt: null, withdrawn: false, photos: [{}, {}] });
    await judge(A.admin, work, { rating: 2, remark: 'SECRET blackboard only' }).expect(200);
    await as(A.admin).put(`/teacher-work/${A.teacher.user.id}/months/${month()}`).send({ rating: 3, remark: 'SECRET month' }).expect(200);
    const data = await report(A.owner);
    expect(data.works[0]).toMatchObject({ rating: 2, remark: 'SECRET blackboard only', reviewer: 'Admin A' });
    expect(data.reviews).toEqual([{ month: month(), rating: 3, remark: 'SECRET month', points: {} }]);
    await as(A.admin)
      .put(`/teacher-work/${A.teacher.user.id}/months/${month()}`)
      .send({ points: { parents: { rating: 1, remark: 'SECRET parents' } } })
      .expect(200);
    expect(data.totals).toMatchObject({ activities: 1, photos: 2, withoutPhotos: 0, toReview: 0, rating: 2, planned: 1, done: 1 });

    // Everything a teacher can open says nothing about it.
    const seen = [];
    for (const url of [
      `/my-work?month=${month()}`,
      `/syllabus/works/${work.id}`,
      '/syllabus/plan',
      `/syllabus/subjects/${A.maths.id}`,
      '/today',
      '/me',
      '/users',
    ])
      seen.push((await as(A.teacher).get(url).expect(200)).text);
    expect(seen.join()).not.toMatch(/SECRET|rating|remark|review/i);
    for (const url of ['/teacher-work?month=2026-12', `/teacher-work/${A.teacher.user.id}?month=2026-12`]) await as(A.teacher).get(url).expect(403);
    await judge(A.teacher, work, { rating: 5 }).expect(403);
    // Nor does the log of the school repeat it.
    expect(JSON.stringify(await m.AuditLog.findAll({ raw: true }))).not.toContain('SECRET');

    await judge(A.admin, work, { rating: null, remark: '' }).expect(200);
    await as(A.admin)
      .put(`/teacher-work/${A.teacher.user.id}/months/${month()}`)
      .send({ rating: null, remark: '', points: { parents: { rating: null } } })
      .expect(200);
    expect(await report()).toMatchObject({ reviews: [], totals: { toReview: 1, rating: null } });
    await judge(A.admin, work, { rating: 6 }).expect(400);
  });

  test('a month is judged on seven points, each with stars and a remark', async () => {
    const put = (body, who = A.admin) => as(who).put(`/teacher-work/${A.teacher.user.id}/months/${month()}`).send(body);
    // Two people at the same moment: nothing of either is lost.
    await Promise.all([
      put({ points: { syllabus: { rating: 5, remark: ' On time ' } } }).expect(200),
      put({ points: { goals: { rating: 4 } } }, A.owner).expect(200),
      put({ remark: 'A good month' }).expect(200),
    ]);
    const { body } = await put({ points: { parents: { rating: 2, remark: null }, children: { rating: null, remark: 'Listens' } } }).expect(200);
    const points = {
      syllabus: { rating: 5, remark: 'On time' },
      goals: { rating: 4, remark: null },
      parents: { rating: 2, remark: null },
      children: { rating: null, remark: 'Listens' },
    };
    // Their average is the rating of the month; a point without stars does not count.
    expect(body.data).toEqual({ month: month(), rating: 3.7, remark: 'A good month', points });
    expect((await report()).reviews).toEqual([body.data]);
    const [row] = (await as(A.admin).get(`/teacher-work?month=${month()}`).expect(200)).body.data.filter((r) => r.userId === A.teacher.user.id);
    expect(row).toMatchObject({ monthRating: 3.7, points: { syllabus: 5, goals: 4, parents: 2 } });
    expect(await sheets(`/teacher-work/${A.teacher.user.id}?month=${month()}&format=xlsx`)).toEqual([
      ['Summary', expect.any(Number)],
      ['Review of the month', 9],
      ['Work', 1],
    ]);

    await put({ points: { goals: { rating: null, remark: '' } } }).expect(200);
    expect((await report()).reviews[0]).toMatchObject({ rating: 3.5, points: { syllabus: {}, parents: {}, children: {} } });
    expect((await report()).reviews[0].points.goals).toBeUndefined();
    await put({ points: { syllabus: { rating: 6 } } }).expect(400);
    await put({ points: { syllabus: { rating: 5 } } }, A.teacher).expect(403);
  });

  test('the trust changes the points: add, rename, reorder, remove, and bring back', async () => {
    const points = async (who = A.owner) => (await as(who).get('/teacher-work/points').expect(200)).body.data;
    const save = (list, who = A.owner) => as(who).put('/teacher-work/points').send({ points: list });
    const judgeMonth = (body) => as(A.admin).put(`/teacher-work/${A.teacher.user.id}/months/${month()}`).send({ points: body });
    const start = await points(A.admin);
    expect(start.map((p) => p.key)).toEqual(['syllabus', 'innovation', 'teaching', 'children', 'parents', 'programmes', 'goals']);
    await judgeMonth({ parents: { rating: 2, remark: 'Calls nobody' }, syllabus: { rating: 4 } }).expect(200);

    // Without parents, with a new one in front and another name for the first.
    const rest = start.filter((p) => p.key !== 'parents').map(({ key }) => (key === 'syllabus' ? { key, name: 'Topics done' } : { key }));
    const { body } = await save([{ name: ' Comes on time ' }, ...rest]).expect(200);
    expect(body.data.map((p) => [p.name, p.removed])).toEqual([
      ['Comes on time', false],
      ['Topics done', false],
      ...Array(5).fill([null, false]),
      [null, true],
    ]);
    const [added] = body.data;
    await judgeMonth({ [added.key]: { rating: 5 } }).expect(200);
    // What was judged before is still there, and counts.
    const data = await report();
    expect(data.points).toEqual(body.data);
    expect(data.reviews[0]).toMatchObject({ rating: 3.7, points: { parents: { rating: 2, remark: 'Calls nobody' }, [added.key]: { rating: 5 } } });
    expect(await sheets(`/teacher-work/${A.teacher.user.id}?month=${month()}&format=xlsx`)).toContainEqual(['Review of the month', 10]);

    // It comes back with what belongs to it; another trust has its own list.
    const back = await save(body.data.map(({ key, name }) => ({ key, name }))).expect(200);
    expect(back.body.data.every((p) => !p.removed)).toBe(true);
    const B = await makeSchool('B');
    expect((await points(B.owner)).map((p) => p.name)).toEqual(Array(7).fill(null));
    await as(B.owner)
      .put(`/teacher-work/${B.teacher.user.id}/months/${month()}`)
      .send({ points: { [added.key]: { rating: 5 } } })
      .expect(400);
    await save([{ key: 'goals' }, { key: added.key, name: 'x' }], B.owner).expect(400);

    for (const wrong of [[], [{ name: '' }], [{}], [{ key: 'nonsense' }], [{ key: added.key }], [{ name: 'x'.repeat(121) }]]) await save(wrong).expect(400);
    expect(await code(save([{ name: 'Same' }, { name: 'same' }]))).toBe('DUPLICATE');
    expect(await code(save([{ key: 'goals' }, { key: 'goals', name: 'Twice' }]))).toBe('DUPLICATE');
    await save([{ name: 'x' }], A.admin).expect(403);
    await as(A.teacher).get('/teacher-work/points').expect(403);
  });

  test('stays when the teacher takes the tick back, without the teacher noticing', async () => {
    await taught(A.teacher, [A.topic], { photoIds: await photoIds(A.teacher) }).expect(200);
    const [work] = (await report()).works;
    await judge(A.admin, work, { rating: 1, remark: 'Old photo' }).expect(200);
    await as(A.teacher)
      .post('/syllabus/not-taught')
      .send({ topicIds: [A.topic.id] })
      .expect(200);
    expect((await mine(A.teacher)).data).toEqual([]);
    await as(A.teacher).get(`/syllabus/works/${work.id}`).expect(404);
    const data = await report();
    expect(data.works).toMatchObject([{ rating: 1, remark: 'Old photo', withdrawn: true, photos: [{}] }]);
    expect(data.totals).toMatchObject({ activities: 0, rating: null });
  });

  test('one line for each teacher, and both as Excel', async () => {
    await taught(A.teacher, [A.topic], { photoIds: await photoIds(A.teacher, 2) }).expect(200);
    await taught(A.admin, [await twoClasses()], { teacherId: A.teacher.user.id }).expect(200);
    const rows = (await as(A.admin).get(`/teacher-work?month=${month()}`).expect(200)).body.data;
    expect(rows.map((r) => r.name)).toEqual(['Teacher A', 'Teacher2 A']);
    expect(rows[0]).toMatchObject({ activities: 2, photos: 2, withoutPhotos: 1, toReview: 2, rating: null, planned: 2, done: 2 });
    expect(rows[1]).toMatchObject({ activities: 0, planned: 0 });
    expect((await as(A.admin).get('/teacher-work?month=2001-01').expect(200)).body.data[0]).toMatchObject({ activities: 0, planned: 0 });
    expect(await sheets(`/teacher-work?month=${month()}&format=xlsx`)).toEqual([['Teachers', 3]]);
    expect(await sheets(`/teacher-work/${A.teacher.user.id}?from=${addDays(today(), -9)}&to=${today()}&format=xlsx`)).toEqual([['Summary', 8], ['Work', 3]]); // prettier-ignore
  });
});
