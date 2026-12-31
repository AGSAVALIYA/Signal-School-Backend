// Things that happen at the same moment: two phones, two clicks, two people in the office. Each failed before its fix.
const express = require('express');
const { as, api, makeSchool, reset, close, m } = require('./helpers');
const loginGuard = require('../src/middlewares/loginGuard');
const errorHandler = require('../src/middlewares/errorHandler');
const request = require('supertest');

beforeAll(reset);
afterAll(close);

const statuses = (results) => results.map((r) => r.status);
const login = (identifier, password = 'password123') => api().post('/api/v1/auth/login').send({ identifier, password });
const refresh = (refreshToken) => api().post('/api/v1/auth/refresh').send({ refreshToken });

describe('sessions', () => {
  it('no refresh or login that runs during a password reset keeps its session', async () => {
    const S = await makeSchool('Race');
    let password = 'password123';
    let survived = 0;
    for (let i = 0; i < 12; i += 1) {
      const { refreshToken } = (await login('teacher.race@t.test', password).expect(200)).body.data;
      const old = password;
      const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
      const [reset1, ...others] = await Promise.all([
        as(S.admin).post(`/users/${S.teacher.user.id}/reset-password`),
        // Around the time the reset is written: hashing the new password takes most of its time.
        ...[0, 20, 40, 60, 80].map((ms) => wait(ms + i).then(() => refresh(refreshToken))),
        login('teacher.race@t.test', old),
      ]);
      password = reset1.body.data.tempPassword;
      for (const r of others) if (r.status === 200 && (await refresh(r.body.data.refreshToken)).status === 200) survived += 1;
    }
    expect(survived).toBe(0);
  });

  it('guesses made at the same moment all count towards locking the account', async () => {
    await makeSchool('Guess');
    const results = await Promise.all(Array.from({ length: 14 }, () => login('teacher.guess@t.test', 'wrong')));
    expect(new Set(statuses(results)).has(200)).toBe(false);
    expect((await login('teacher.guess@t.test')).body.error.code).toBe('ACCOUNT_LOCKED');
  });
});

describe('login limit per address', () => {
  const app = (check) => {
    const a = express();
    a.set('trust proxy', 1);
    a.post('/login', loginGuard({ limit: 5, windowMs: 60000 }), check);
    a.use(errorHandler);
    return a.listen(0);
  };
  const burst = (server, n, ip) => Promise.all(Array.from({ length: n }, () => request(server).post('/login').set('X-Forwarded-For', ip)));

  it('lets a whole school log in at once and stops a guesser at the limit', async () => {
    let checked = 0;
    const server = app(async (req, res) => {
      checked += 1;
      await new Promise((ok) => setTimeout(ok, 5));
      res.status(req.ip === '10.0.0.1' ? 200 : 401).end();
    });
    expect(statuses(await burst(server, 40, '10.0.0.1'))).toEqual(Array(40).fill(200));
    checked = 0;
    const guesses = statuses(await burst(server, 40, '10.0.0.2'));
    expect([checked, guesses.filter((s) => s === 401).length, guesses.filter((s) => s === 429).length]).toEqual([5, 5, 35]);
    expect(statuses(await burst(server, 1, '10.0.0.1'))).toEqual([200]);
    await new Promise((ok) => server.close(ok));
  });
});

describe('two people in the office', () => {
  it('admissions with typed and automatic register numbers never fail on each other', async () => {
    const S = await makeSchool('Gr');
    const add = (name, extra) =>
      as(S.admin)
        .post('/students')
        .send({ name, classSectionId: S.s1.id, ...extra });
    for (let k = 0; k < 10; k += 1) {
      const next = (await as(S.admin).get('/school')).body.data.nextGrNumber;
      const [typed, automatic] = await Promise.all([add(`Typed ${k}`, { grNumber: `Gr-${next}` }), add(`Auto ${k}`)]);
      expect(automatic.status).toBe(201);
      // Whoever came second is told so; nobody gets a server error.
      expect([201, 409]).toContain(typed.status);
    }
  });

  it('a save that is sent again because the answer got lost adds the children once', async () => {
    const S = await makeSchool('Once');
    const key = 'import-0001-part-1';
    const post = (who, path, body, k = key) => as(who).post(path).set('Idempotency-Key', k).send(body);
    const rows = [1, 2, 3].map((n) => ({ name: `Child ${n}`, classSectionId: S.s1.id }));
    // Sent again while the first is still running, and once more later.
    const both = await Promise.all([post(S.admin, '/students-import', { rows }), post(S.admin, '/students-import', { rows })]);
    const later = await post(S.admin, '/students-import', { rows });
    expect([...both, later].map((r) => [r.status, r.body.data])).toEqual(Array(3).fill([201, { created: 3 }]));
    expect(await m.Student.count({ where: { schoolId: S.school.id, name: 'Child 1' } })).toBe(1);

    const child = { name: 'Only Once', classSectionId: S.s1.id };
    const first = await post(S.admin, '/students', child, 'admission-1');
    const again = await post(S.admin, '/students', child, 'admission-1');
    expect([again.status, again.body.data.id]).toEqual([201, first.body.data.id]);
    // The key belongs to who sent it; a refused save does not use it up.
    const other = await post(S.owner, '/students', child, 'admission-1');
    expect(other.body.data.id).not.toBe(first.body.data.id);
    await post(S.admin, '/students', { ...child, grNumber: first.body.data.grNumber }, 'admission-2').expect(409);
    await post(S.admin, '/students', child, 'admission-2').expect(201);
  });

  it('two schools archived at the same moment leave one open', async () => {
    const S = await makeSchool('Arch');
    const second = (await as(S.owner).post('/schools').send({ name: 'Second' })).body.data;
    for (let i = 0; i < 8; i += 1) {
      await m.School.update({ status: 'active' }, { where: { organizationId: S.org.id } });
      const archive = (schoolId) =>
        as({ ...S.owner, schoolId })
          .patch('/school')
          .send({ status: 'archived' });
      expect(statuses(await Promise.all([archive(S.school.id), archive(second.id)])).sort()).toEqual([200, 409]);
    }
  });

  it('a topic ticked while the plan is saved without it is refused, not lost', async () => {
    const S = await makeSchool('Tick');
    for (let i = 0; i < 10; i += 1) {
      const { month } = S.topic;
      const topic = await m.Topic.create({ schoolId: S.school.id, subjectId: S.maths.id, month, content: `T${i}` });
      const [tick, save] = await Promise.all([
        as(S.teacher)
          .post('/syllabus/taught')
          .send({ topicIds: [S.topic.id, topic.id] }),
        as(S.admin)
          .put(`/syllabus/subjects/${S.maths.id}`)
          .send({ topics: [{ id: S.topic.id, month, content: 'Counting' }] }),
      ]);
      // All of the ticks or none, also of the topic that stays.
      const kept = await m.TopicCompletion.count();
      expect([tick.status, save.status, kept]).toEqual(tick.status === 200 ? [200, 409, 2] : [404, 200, 0]);
      await m.TopicCompletion.destroy({ where: {} });
      await m.Topic.destroy({ where: { id: topic.id } });
    }
  });

  it('two people who save the plan of the same classes at the same moment never mix it, nor wait for each other', async () => {
    const S = await makeSchool('Plans');
    const { month } = S.topic;
    const second = await m.Subject.create({ schoolId: S.school.id, academicYearId: S.year.id, classSectionId: S.s2.id, name: 'Maths' });
    for (let i = 0; i < 8; i += 1) {
      const save = (who, [subject, other], name) =>
        as(who)
          .put(`/syllabus/subjects/${subject.id}`)
          .send({ topics: Array.from({ length: 20 }, (_, n) => ({ month, content: `${name} ${n}` })), alsoFor: [other.id] });
      const saves = await Promise.all([save(S.admin, [S.maths, second], 'One'), save(S.owner, [second, S.maths], 'Two')]);
      expect(statuses(saves)).toEqual([200, 200]);
      const { topics, others } = (await as(S.admin).get(`/syllabus/subjects/${S.maths.id}`)).body.data;
      expect([topics.length, new Set(topics.map((t) => t.content.split(' ')[0])).size, others[0].same]).toEqual([20, 1, true]);
    }
  });

  // The user, school and year of a request are remembered for 5 seconds. A row read while it was being changed was
  // remembered as it had been, and the next change back to that value was then taken for "nothing to do".
  it('a setting changed back while others read it is really changed back', async () => {
    const S = await makeSchool('Back');
    const lost = [];
    for (let i = 0; i < 40; i += 1) {
      const preferredLanguage = i % 2 ? 'mr' : 'hi';
      const name = i % 2 ? 'Back one' : 'Back two';
      const reads = () => Array.from({ length: 4 }, () => as(S.admin).get('/school'));
      const [me] = await Promise.all([as(S.admin).patch('/me').send({ preferredLanguage }), ...reads()]);
      const [school] = await Promise.all([as(S.admin).patch('/school').send({ name }), ...reads()]);
      const saved = [(await m.User.findByPk(S.admin.user.id)).preferredLanguage, (await m.School.findByPk(S.school.id)).name];
      if (me.body.data.preferredLanguage !== preferredLanguage || saved[0] !== preferredLanguage) lost.push(`${i}: ${preferredLanguage}`);
      if (school.body.data.name !== name || saved[1] !== name) lost.push(`${i}: ${name}`);
    }
    expect(lost).toEqual([]);
  });

  it('a change made by another copy of the API is not in the way of changing it back', async () => {
    const S = await makeSchool('Copy');
    const choose = (preferredLanguage) => as(S.admin).patch('/me').send({ preferredLanguage }).expect(200);
    await choose('en');
    await as(S.admin).get('/me').expect(200); // remembered here as English
    await m.sequelize.query("UPDATE users SET preferred_language = 'gu' WHERE id = :id", { replacements: { id: S.admin.user.id } });
    expect((await choose('en')).body.data.preferredLanguage).toBe('en');
  });
});
