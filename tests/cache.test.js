// Response cache: enabled here (it is off by default in tests).
process.env.CACHE_TTL = '60';
const cache = require('../src/utils/cache');
const { as, reset, close, makeSchool, today, photoIds } = require('./helpers');

let A;
let B;
beforeEach(async () => {
  await reset();
  cache.clear();
  A = await makeSchool('A');
  B = await makeSchool('B');
});
afterAll(close);

const sheet = (status) => ({ rows: A.students.slice(0, 3).map((s) => ({ studentId: s.student.id, status })) });

test('a saved attendance sheet shows on the next dashboard read', async () => {
  const first = await as(A.admin).get('/dashboard');
  expect(first.headers['x-cache']).toBe('MISS');
  const again = await as(A.admin).get('/dashboard');
  expect(again.headers['x-cache']).toBe('HIT');
  expect(again.body).toEqual(first.body);

  expect((await as(A.teacher).put(`/attendance/sections/${A.s1.id}/${today()}`).send(sheet('A'))).status).toBe(200);
  const after = await as(A.admin).get('/attendance/today');
  expect(after.headers['x-cache']).toBe('MISS');
  expect(after.body.data.absentees).toHaveLength(3);
});

test('a refused write does not clear the cache', async () => {
  await as(A.admin).get('/sections');
  expect((await as(A.admin).post('/sections').send({})).status).toBe(400);
  expect((await as(A.admin).get('/sections')).headers['x-cache']).toBe('HIT');
});

test('answers that depend on the user and school are cached separately', async () => {
  const mine = await as(A.teacher).get('/today');
  const other = await as(A.teacher2).get('/today');
  expect(other.headers['x-cache']).toBe('MISS');
  expect(other.body).not.toEqual(mine.body);
  expect((await as(A.teacher).get('/today')).headers['x-cache']).toBe('HIT');

  await as(A.admin).get('/sections');
  const b = await as(B.admin).get('/sections');
  expect(b.headers['x-cache']).toBe('MISS');
  expect(b.body.data[0].id).not.toBe((await as(A.admin).get('/sections')).body.data[0].id);
});

test('a tick shows on the next look at the plan, the progress and the dashboard, to everybody', async () => {
  const reads = [
    [A.teacher, '/syllabus/plan', (d) => d.subjects[0].topics[0].completedOn],
    [A.admin, `/syllabus/plan?sectionId=${A.s1.id}`, (d) => d.subjects[0].topics[0].completedOn],
    [A.admin, '/syllabus/progress', (d) => d[0].monthDone],
    [A.admin, '/dashboard', (d) => d.syllabus[0].done],
    [A.teacher, '/today', (d) => d.subjects[0].monthDone],
  ];
  const look = async () => {
    const out = [];
    for (const [who, path, of] of reads) out.push(of((await as(who).get(path).expect(200)).body.data));
    return out;
  };
  expect(await look()).toEqual([null, null, 0, 0, 0]);
  expect((await as(A.teacher).get('/syllabus/plan')).headers['x-cache']).toBe('HIT');
  // The plan of somebody else is not theirs.
  expect((await as(A.teacher2).get('/syllabus/plan')).body.data.subjects).toEqual([]);
  const topicIds = [A.topic.id];
  await as(A.teacher)
    .post('/syllabus/taught')
    .send({ topicIds, photoIds: await photoIds(A.teacher) })
    .expect(200);
  expect(await look()).toEqual([today(), today(), 1, 1, 1]);
  await as(A.teacher).post('/syllabus/not-taught').send({ topicIds }).expect(200);
  expect(await look()).toEqual([null, null, 0, 0, 0]);
});

test('a write in one school leaves the other school cached', async () => {
  await as(B.admin).get('/syllabus/progress');
  await as(A.teacher).put(`/attendance/sections/${A.s1.id}/${today()}`).send(sheet('P'));
  expect((await as(B.admin).get('/syllabus/progress')).headers['x-cache']).toBe('HIT');
});
