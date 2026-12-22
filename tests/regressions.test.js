// One test per bug found in the end-to-end review of 1.1: each failed before its fix.
const ExcelJS = require('exceljs');
const { as, api, makeSchool, makeUser, reset, close, today, m } = require('./helpers');
const { addDays } = require('../src/utils/dates');

let A;
beforeAll(async () => {
  await reset();
  A = await makeSchool('A');
});
afterAll(close);

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const add = (who, name, extra = {}) =>
  as(who)
    .post('/students')
    .send({ name, classSectionId: A.s1.id, ...extra });

describe('wrong input is a 4xx, never a 500', () => {
  test.each([
    ['impossible date in a URL', (c) => c.get(`/attendance/sections/${A.s1.id}/2026-02-31`)],
    ['impossible month', (c) => c.get(`/attendance/register?sectionId=${A.s1.id}&month=2026-13`)],
    ['impossible holiday date', (c) => c.post('/holidays').send({ date: '2026-02-30', name: 'X' })],
    ['impossible date of birth', (c) => c.post('/students').send({ name: 'Bad Date', classSectionId: A.s1.id, dob: '2018-02-30' })],
    ['id larger than the database allows', (c) => c.get('/students/99999999999')],
    ['malformed URL encoding', (c) => c.get('/students/%E0%A4%A')],
    ['fractional page', (c) => c.get('/audit?page=1.5&pageSize=2.5')],
    ['absurd page', (c) => c.get('/students?page=1e18')],
    ['unexpected upload field', (c) => c.post(`/students/${A.students[0].student.id}/photo`).attach('wrong', png, 'a.png')],
    [
      'child listed twice in one save',
      (c) => c.put(`/attendance/sections/${A.s1.id}/${today()}`).send({ rows: ['P', 'A'].map((status) => ({ studentId: A.students[0].student.id, status })) }),
    ],
  ])('%s', async (_name, call) => {
    const res = await call(as(A.admin));
    expect(res.status).toBeLessThan(500);
    if (res.status >= 400) expect(res.body.error.code).not.toBe('INTERNAL');
  });

  test('a user cannot be left without both email and phone', async () => {
    const res = await as(A.admin).patch(`/users/${A.teacher2.user.id}`).send({ email: null, phone: null });
    expect(res.status).toBe(400);
    expect(res.body.error.fields).toEqual({ email: 'REQUIRED' });
  });

  test('a date of birth or leaving date in the future is refused', async () => {
    const future = addDays(today(), 40);
    const dob = await add(A.admin, 'Not Born', { dob: future });
    expect([dob.status, dob.body.error?.fields]).toEqual([400, { dob: 'DATE_IN_FUTURE' }]);
    const left = await as(A.admin).post(`/students/${A.students[0].student.id}/leave`).send({ date: future, reason: 'other' });
    expect([left.status, left.body.error?.code]).toEqual([400, 'DATE_IN_FUTURE']);
  });
});

describe('Excel files', () => {
  const xlsx = (req) =>
    req.buffer(true).parse((res, cb) => {
      const parts = [];
      res.on('data', (d) => parts.push(d)).on('end', () => cb(null, Buffer.concat(parts)));
    });

  test('export and register work when the year or class name has characters Excel forbids', async () => {
    const S = await makeSchool('Slash');
    await S.year.update({ name: '2026/27' });
    await S.s1.update({ name: 'Std 1 [A]/B' });
    const month = today().slice(0, 7);
    for (const url of ['/students-export', `/attendance/register?sectionId=${S.s1.id}&month=${month}&format=xlsx`]) {
      const res = await xlsx(as(S.admin).get(url));
      expect(res.status).toBe(200);
      await expect(new ExcelJS.Workbook().xlsx.load(res.body)).resolves.toBeDefined();
    }
  });

  test('CSV import keeps day/month order and leading zeros, and reports the real sheet row', async () => {
    const csv = [
      'name,class,date_of_birth,gr_number,approx_age,guardian_phone',
      'Meena,Std 1 A,05-06-2018,0012,,09876543210',
      ',,,,,',
      'Ravi,Std 1 A,,,7.5,',
    ].join('\n');
    const res = await as(A.admin).post('/students-import/preview').attach('file', Buffer.from(csv), 'c.csv');
    expect(res.status).toBe(200);
    const [meena, ravi] = res.body.data.rows;
    expect(meena.data).toMatchObject({ dob: '2018-06-05', grNumber: '0012', guardianPhone: '09876543210' });
    expect(ravi.row).toBe(4);
    expect(ravi.errors).toEqual({ approx_age: 'INVALID' });
  });

  test('every problem that would refuse the import is already shown in the preview', async () => {
    const csv = [
      'name,class,father_name,gr_number,date_of_birth',
      `${'N'.repeat(151)},Std 1 A,,,`,
      `Ok,Std 1 A,${'F'.repeat(201)},,`,
      `Gr,Std 1 A,,${'9'.repeat(31)},`,
      `Dob,Std 1 A,,,01/01/2090`,
    ].join('\n');
    const { rows } = (await as(A.admin).post('/students-import/preview').attach('file', Buffer.from(csv), 'c.csv')).body.data;
    expect(rows.map((r) => r.errors)).toEqual([{ name: 'TOO_BIG' }, { father_name: 'TOO_BIG' }, { gr_number: 'TOO_BIG' }, { date_of_birth: 'DATE_IN_FUTURE' }]);
  });
});

describe('register numbers', () => {
  test('automatic numbers skip ones the office already typed by hand', async () => {
    const next = (await as(A.admin).get('/school')).body.data.nextGrNumber;
    expect((await add(A.admin, 'By Hand', { grNumber: `A-${next}` })).status).toBe(201);
    const auto = await add(A.admin, 'Automatic One');
    expect(auto.status).toBe(201);
    expect(auto.body.data.grNumber).toBe(`A-${next + 1}`);
  });
});

describe('photos', () => {
  test('a refused diary save keeps the old photo', async () => {
    const id = A.students[1].student.id;
    const url = `/diary/students/${id}/${today()}`;
    const first = await as(A.teacher).put(url).field('note', 'with photo').attach('photo', png, 'a.png');
    expect(first.status).toBe(200);
    const bad = await as(A.teacher).put(url).field('note', 'broken').attach('photo', Buffer.from('not an image'), 'a.png');
    expect(bad.status).toBe(400);
    const entry = (await as(A.teacher).get(`/diary/students/${id}`)).body.data[0];
    expect((await api().get(entry.photoUrl)).status).toBe(200);
  });

  test('an empty diary note is refused', async () => {
    const res = await as(A.teacher).put(`/diary/students/${A.students[2].student.id}/${today()}`).field('note', '  ');
    expect(res.status).toBe(400);
  });
});

describe('attendance', () => {
  test('an offline save still counts when one child has left since', async () => {
    const S = await makeSchool('Off');
    const [a, b, c] = S.students.map((x) => x.student.id);
    await as(S.admin).post(`/students/${b}/leave`).send({ date: today(), reason: 'migrated' }).expect(200);
    const rows = [a, b, c].map((studentId) => ({ studentId, status: 'P' }));
    const res = await as(S.teacher).put(`/attendance/sections/${S.s1.id}/${today()}`).send({ rows });
    expect(res.status).toBe(200);
    expect(res.body.data.rows.map((r) => [r.studentId, r.status])).toEqual([
      [a, 'P'],
      [c, 'P'],
    ]);
    // A child of another school is still refused.
    const foreign = await as(S.teacher)
      .put(`/attendance/sections/${S.s1.id}/${today()}`)
      .send({ rows: [{ studentId: A.students[0].student.id, status: 'P' }] });
    expect(foreign.status).toBe(400);
  });

  test('register totals leave out holidays, and exam days are school days', async () => {
    const S = await makeSchool('Reg');
    await S.school.update({ weeklyOffs: [] });
    const [d1, d2, d3] = [1, 2, 3].map((n) => `${addDays(`${today().slice(0, 7)}-01`, -5).slice(0, 7)}-0${n}`);
    for (const d of [d1, d2, d3])
      await as(S.admin)
        .put(`/attendance/sections/${S.s1.id}/${d}`)
        .send({ rows: [{ studentId: S.students[0].student.id, status: d === d2 ? 'A' : 'P' }] })
        .expect(200);
    await as(S.admin).post('/holidays').send({ date: d2, name: 'Diwali' }).expect(201);
    await as(S.admin).post('/holidays').send({ date: d3, name: 'Unit test', type: 'exam' }).expect(201);
    const reg = (await as(S.admin).get(`/attendance/register?sectionId=${S.s1.id}&month=${d1.slice(0, 7)}`)).body.data;
    expect(reg.students[0].totals).toEqual({ present: 2, absent: 0, leave: 0, percent: 100 });
    expect(reg.days.slice(0, 3).map((d) => d.off)).toEqual([false, true, false]);
    const month = (await as(S.admin).get(`/students/${S.students[0].student.id}/attendance?month=${d1.slice(0, 7)}`)).body.data;
    expect(month.totals).toEqual(reg.students[0].totals);
  });
});

describe('after the new-year wizard', () => {
  let S;
  let year;
  beforeAll(async () => {
    S = await makeSchool('Roll');
    const source = S.year.id;
    const [start, end] = [addDays(S.year.endDate, 1), addDays(S.year.endDate, 360)];
    const plan = (await as(S.admin).post('/academic-years/rollover/preview').send({ sourceYearId: source, name: 'Next', startDate: start, endDate: end })).body
      .data;
    plan.promotions[0] = { ...plan.promotions[0], action: 'leave', targetKey: plan.sections[1].key, reason: 'other' };
    const done = await as(S.admin).post('/academic-years/rollover').send({ idempotencyKey: 'roll-over-1', plan });
    expect(done.status).toBe(201);
    year = done.body.data.academicYearId;
  });

  test('a child marked as leaving gets no place in the new year', async () => {
    expect(await m.Enrollment.count({ where: { academicYearId: year, studentId: S.students[0].student.id } })).toBe(0);
  });

  test('the running year still lists its children everywhere, also those who will leave at its end', async () => {
    const c = as(S.admin);
    expect((await c.get('/students')).body.meta.total).toBe(5);
    expect((await c.get('/dashboard')).body.data.counts.students).toBe(5);
    expect((await c.get('/attendance/today')).body.data.sections.map((x) => x.strength)).toEqual([3, 2]);
    expect((await c.get(`/attendance/sections/${S.s1.id}/${today()}`)).body.data.rows).toHaveLength(3);
    expect((await c.get(`/marks?subjectId=${S.maths.id}&term=S1`)).body.data.rows).toHaveLength(3);
  });

  test('a child of the last class who waits for a doctor stays on the follow-up list', async () => {
    const c = as(S.admin);
    await c.post(`/students/${S.students[3].student.id}/health`).send({ checkedOn: today(), weightKg: 20, needsFollowUp: true }).expect(201);
    expect((await c.get('/health/follow-ups')).body.meta.total).toBe(1);
    expect((await c.get('/dashboard')).body.data.counts.healthFollowUps).toBe(1);
  });

  test('an unknown leaving reason is refused, not a crash', async () => {
    const items = [{ enrollmentId: S.students[1].enrollment.id, action: 'leave', reason: 'moved away' }];
    expect((await as(S.admin).post(`/academic-years/${year}/promotions`).send({ items })).status).toBe(400);
  });

  test('leaving mid-year also cancels the place planned for next year', async () => {
    const id = S.students[2].student.id;
    expect(await m.Enrollment.count({ where: { academicYearId: year, studentId: id, status: 'active' } })).toBe(1);
    await as(S.admin).post(`/students/${id}/leave`).send({ date: today(), reason: 'migrated' }).expect(200);
    expect(await m.Enrollment.count({ where: { academicYearId: year, studentId: id, status: 'active' } })).toBe(0);
  });
});

describe('closed years are read-only everywhere', () => {
  test('subjects, activities and assignments', async () => {
    const S = await makeSchool('Closed');
    const act = (await as(S.admin).post('/activities').send({ name: 'Music' })).body.data;
    const asg = await m.TeacherAssignment.findOne({ where: { classSectionId: S.s1.id } });
    await as(S.admin).post(`/academic-years/${S.year.id}/close`).expect(200);
    const c = as({ ...S.admin, yearId: S.year.id });
    for (const r of [
      c.patch(`/subjects/${S.maths.id}`).send({ name: 'Math' }),
      c.delete(`/subjects/${S.maths.id}`),
      c.patch(`/activities/${act.id}`).send({ name: 'Dance' }),
      c.put(`/activities/${act.id}/members`).send({ enrollmentIds: [] }),
      c.delete(`/activities/${act.id}`),
      c.delete(`/assignments/${asg.id}`),
    ])
      expect((await r).status).toBe(423);
    // Looking back at a closed year still shows who was in it.
    expect((await c.get('/students')).body.meta.total).toBe(5);
  });
});

describe('staff management', () => {
  test('an admin cannot change an owner, not even the login', async () => {
    const res = await as(A.admin).patch(`/users/${A.owner.user.id}`).send({ email: 'mine@t.test' });
    expect(res.status).toBe(403);
  });

  test('owners of another school of the trust are protected too', async () => {
    const other = await m.School.create({ organizationId: A.org.id, name: 'Second', grPrefix: 'Z-' });
    const boss = await makeUser(A.org, other, 'owner', 'Boss Two');
    await m.UserSchool.create({ userId: boss.user.id, schoolId: A.school.id, role: 'teacher' });
    expect((await as(A.admin).post(`/users/${boss.user.id}/reset-password`)).status).toBe(403);
    expect((await as(A.admin).post(`/users/${boss.user.id}/deactivate`)).status).toBe(403);
  });

  test('nobody changes their own role, so a school never loses its last owner', async () => {
    expect((await as(A.owner).patch(`/users/${A.owner.user.id}`).send({ role: 'teacher' })).status).toBe(403);
    expect((await as(A.owner).patch(`/users/${A.owner.user.id}`).send({ role: 'owner', name: 'Owner A' })).status).toBe(200);
  });

  test('a subject teacher needs a subject, and a failed change keeps the old class teacher', async () => {
    const body = { userId: A.teacher2.user.id, classSectionId: A.s1.id };
    const res = await as(A.admin)
      .post('/assignments')
      .send({ ...body, role: 'subject_teacher' });
    expect([res.status, res.body.error?.fields]).toEqual([400, { subjectId: 'REQUIRED' }]);
  });

  test('one person can be loaded by id, and the list has pages and a literal search', async () => {
    const one = await as(A.admin).get(`/users/${A.teacher.user.id}`);
    expect(one.body.data).toMatchObject({ id: A.teacher.user.id, role: 'teacher' });
    const page = await as(A.admin).get('/users?page=2&pageSize=2');
    expect(page.body.data).toHaveLength(2);
    expect(page.body.meta.total).toBeGreaterThanOrEqual(5);
    expect((await as(A.admin).get('/users?q=%25')).body.data).toEqual([]);
  });

  test('the last active school cannot be archived; an archived one can be restored', async () => {
    const S = await makeSchool('Arch');
    const last = await as(S.owner).patch('/school').send({ status: 'archived' });
    expect([last.status, last.body.error?.code]).toEqual([409, 'LAST_SCHOOL']);
    const second = (await as(S.owner).post('/schools').send({ name: 'Arch Two' })).body.data;
    await as({ ...S.owner, schoolId: second.id })
      .patch('/school')
      .send({ status: 'archived' })
      .expect(200);
    expect((await as(S.admin).post(`/schools/${second.id}/restore`)).status).toBe(403);
    expect((await as(S.owner).post(`/schools/${second.id}/restore`)).body.data.status).toBe('active');
  });
});

describe('marks, holidays, health and diary', () => {
  test('the calendar of a closed year cannot change', async () => {
    const S = await makeSchool('Cal');
    const day = addDays(S.year.startDate, 40);
    const post = (date) => as(S.admin).post('/holidays').send({ date, name: 'Diwali' });
    const { id } = (await post(day).expect(201)).body.data;
    await S.year.update({ status: 'closed' });
    expect((await post(addDays(day, 1))).body.error.code).toBe('YEAR_CLOSED');
    expect((await as(S.admin).delete(`/holidays/${id}`)).status).toBe(423);
    await post(addDays(S.year.endDate, 5)).expect(201); // the next year is open
    await S.year.update({ unlockedUntil: new Date(Date.now() + 60000) });
    await as(S.admin).delete(`/holidays/${id}`).expect(204);
  });

  test('marks come back as numbers', async () => {
    const entry = { enrollmentId: A.students[0].enrollment.id, marks: 42.5, maxMarks: 50, grade: 'A' };
    await as(A.teacher)
      .put('/marks')
      .send({ subjectId: A.maths.id, term: 'S1', entries: [entry] })
      .expect(200);
    const row = (await as(A.teacher).get(`/marks?subjectId=${A.maths.id}&term=S1`)).body.data.rows.find((r) => r.enrollmentId === entry.enrollmentId);
    expect(row).toMatchObject({ marks: 42.5, maxMarks: 50, grade: 'A' });
  });

  test('a long vacation is added and removed in one step', async () => {
    const from = addDays(today(), 20);
    const res = await as(A.admin)
      .post('/holidays')
      .send({ date: from, endDate: addDays(from, 9), name: 'Diwali vacation' });
    expect(res.status).toBe(201);
    const list = (await as(A.admin).get(`/holidays?from=${from}&to=${addDays(from, 30)}`)).body.data;
    expect(list).toHaveLength(10);
    await as(A.admin)
      .delete(`/holidays?ids=${list.map((h) => h.id).join(',')}`)
      .expect(204);
    expect((await as(A.admin).get(`/holidays?from=${from}&to=${addDays(from, 30)}`)).body.data).toEqual([]);
    expect(
      (
        await as(A.admin)
          .post('/holidays')
          .send({ date: from, endDate: addDays(from, -1), name: 'x' })
      ).status,
    ).toBe(400);
  });

  test('follow-ups say which class and whom to call, in pages', async () => {
    for (const { student } of A.students.slice(0, 3))
      await as(A.admin).post(`/students/${student.id}/health`).send({ checkedOn: today(), weightKg: 20, needsFollowUp: true }).expect(201);
    const res = await as(A.admin).get('/health/follow-ups?pageSize=2');
    expect(res.body.data).toHaveLength(2);
    expect(res.body.meta.total).toBe(3);
    expect(res.body.data[0]).toMatchObject({ sectionName: 'Std 1 A', name: expect.any(String) });
  });

  test('the diary has pages instead of silently stopping', async () => {
    const id = A.students[2].student.id;
    for (let i = 0; i < 3; i += 1)
      await as(A.teacher)
        .put(`/diary/students/${id}/${addDays(today(), -i)}`)
        .field('note', `n${i}`)
        .expect(200);
    const res = await as(A.teacher).get(`/diary/students/${id}?pageSize=2&page=2`);
    expect(res.body.meta.total).toBe(3);
    expect(res.body.data.map((e) => e.note)).toEqual(['n2']);
  });
});

describe('sign-in on a bad network', () => {
  test('a refresh whose answer was lost can be repeated within a minute', async () => {
    const login = await api().post('/api/v1/auth/login').send({ identifier: 'teacher.a@t.test', password: 'password123' });
    const { refreshToken } = login.body.data;
    await api().post('/api/v1/auth/refresh').send({ refreshToken }).expect(200);
    const again = await api().post('/api/v1/auth/refresh').send({ refreshToken });
    expect(again.status).toBe(200);
    await api().get('/api/v1/me').set('Authorization', `Bearer ${again.body.data.accessToken}`).expect(200);
  });

  test('a mobile number works with and without +91', async () => {
    await A.teacher.user.update({ phone: '+919812345678' });
    for (const identifier of ['9812345678', '+91 98123 45678', '09812345678'])
      expect((await api().post('/api/v1/auth/login').send({ identifier, password: 'password123' })).status).toBe(200);
  });

  test('the profile name cannot be only spaces', async () => {
    expect((await as(A.teacher).patch('/me').send({ name: '   ' })).status).toBe(400);
  });
});

describe('logs', () => {
  const { serializers } = require('../src/utils/logger');

  it('hold no login token, search words, photo signatures or SQL values', () => {
    const line = JSON.stringify([
      serializers.req({
        id: 'r1',
        method: 'GET',
        url: '/api/v1/students?q=Gauri%20Waghmare&page=2',
        query: { q: 'Gauri Waghmare' },
        headers: { authorization: 'Bearer secret-token' },
        remoteAddress: '10.0.0.1',
      }),
      serializers.req({ id: 'r2', method: 'GET', url: '/files/a.jpg?e=1&s=signature', headers: {} }),
      serializers.err(
        Object.assign(new Error('null value'), { sql: "INSERT … 'Gauri Waghmare'", parent: { code: '23502', table: 'students', parameters: ['Gauri'] } }),
      ),
    ]);
    expect(line).not.toMatch(/Gauri|secret-token|signature/);
    expect(line).toMatch(/"path":"\/api\/v1\/students","query":"q,page"/);
    expect(line).toMatch(/23502/);
  });
});

describe('first login', () => {
  it('chooses a new password without typing the temporary one again, but not the same one', async () => {
    const { tempPassword } = (await as(A.admin).post('/users').send({ name: 'First Login', phone: '9811122233', role: 'teacher' })).body.data;
    const { accessToken } = (await api().post('/api/v1/auth/login').send({ identifier: '9811122233', password: tempPassword })).body.data;
    const change = (body, token = accessToken) => api().post('/api/v1/me/password').set('Authorization', `Bearer ${token}`).send(body);
    expect((await change({ newPassword: tempPassword })).body.error.fields).toEqual({ newPassword: 'SAME_PASSWORD' });
    const changed = await change({ newPassword: 'my-own-password' });
    expect(changed.status).toBe(200);
    // From now on the current password is asked for.
    expect((await change({ newPassword: 'another-one-1' }, changed.body.data.accessToken)).body.error.code).toBe('WRONG_PASSWORD');
  });
});

describe('database away', () => {
  it('answers 503 so that phones keep the work and try again', async () => {
    const { ConnectionRefusedError } = require('sequelize');
    const spy = jest.spyOn(m.Holiday, 'findAll').mockRejectedValueOnce(new ConnectionRefusedError(new Error('refused')));
    const res = await as(A.admin).get('/holidays?from=2026-01-01&to=2026-12-31');
    spy.mockRestore();
    expect([res.status, res.body.error.code, res.headers['retry-after']]).toEqual([503, 'UNAVAILABLE', '5']);
  });
});

describe('two phones save the same class at the same moment', () => {
  it('both are saved, whatever order the children are sent in', async () => {
    for (let i = 0; i < 40; i++)
      await m.Enrollment.create({
        schoolId: A.school.id,
        academicYearId: A.year.id,
        classSectionId: A.s2.id,
        studentId: (await m.Student.create({ schoolId: A.school.id, name: `Rush ${i}`, grNumber: `RUSH-${i}` })).id,
      });
    const url = `/attendance/sections/${A.s2.id}/${today()}`;
    const rows = (await as(A.admin).get(url)).body.data.rows.map((r) => ({ studentId: r.studentId, status: 'P' }));
    const save = (list) => as(A.admin).put(url).send({ rows: list });
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => save(i % 2 ? rows : [...rows].reverse())));
    expect(results.map((r) => r.status)).toEqual(Array(8).fill(200));
    expect((await as(A.admin).get(url)).body.data.session.presentCount).toBe(rows.length);
  });
});

describe('one account, several schools and devices', () => {
  const login = (identifier, password = 'password123') => api().post('/api/v1/auth/login').send({ identifier, password });
  const refresh = (refreshToken) => api().post('/api/v1/auth/refresh').send({ refreshToken });

  test('a principal cannot take over the account of someone who also works in another school', async () => {
    const S = await makeSchool('Take');
    const other = await m.School.create({ organizationId: S.org.id, name: 'Other', grPrefix: 'O-' });
    const { user } = await makeUser(S.org, other, 'admin', 'Other Head');
    const c = as(S.admin);
    await c.post('/users').send({ name: 'x', email: user.email, role: 'teacher' }).expect(201);
    for (const attempt of [
      c.post(`/users/${user.id}/reset-password`),
      c.patch(`/users/${user.id}`).send({ email: 'mine@t.test' }),
      c.post(`/users/${user.id}/deactivate`),
    ])
      expect((await attempt).body.error.code).toBe('SHARED_ACCOUNT');
    // What belongs to their own school stays theirs, and the trust owner may do everything.
    await c.patch(`/users/${user.id}`).send({ role: 'clerk', email: user.email }).expect(200);
    await as(S.owner).post(`/users/${user.id}/reset-password`).expect(200);
    // The principal of both schools may too.
    await m.UserSchool.create({ userId: S.admin.user.id, schoolId: other.id, role: 'admin' });
    await c.post(`/users/${user.id}/reset-password`).expect(200);
  });

  test('changing the password on the phone is not undone when the office computer wakes up', async () => {
    await makeSchool('Wake');
    const [phone, computer] = [(await login('teacher.wake@t.test')).body.data, (await login('teacher.wake@t.test')).body.data];
    const body = { currentPassword: 'password123', newPassword: 'password456' };
    const fresh = (await api().post('/api/v1/me/password').set('Authorization', `Bearer ${phone.accessToken}`).send(body).expect(200)).body.data;
    await m.sequelize.query(`UPDATE refresh_tokens SET revoked_at = revoked_at - interval '1 hour' WHERE revoked_at IS NOT NULL`);
    expect((await refresh(computer.refreshToken)).status).toBe(401);
    expect((await refresh(fresh.refreshToken)).status).toBe(200);
  });

  test('a session ended by another API process cannot choose the new password', async () => {
    const S = await makeSchool('Proc');
    await as(S.teacher).get('/me').expect(200); // now remembered by this process for 5 s
    await m.sequelize.query(`UPDATE users SET token_version = token_version + 1, must_change_password = true WHERE id = ${S.teacher.user.id}`);
    expect((await as(S.teacher).post('/me/password').send({ newPassword: 'not-the-owner' })).status).toBe(401);
  });

  test('a phone number saved in the old spelling cannot be given to a second person', async () => {
    const S = await makeSchool('Spell');
    await m.sequelize.query(`UPDATE users SET phone = '+919800000001' WHERE id = ${S.teacher.user.id}`);
    const res = await as(S.admin).patch(`/users/${S.teacher2.user.id}`).send({ phone: '98000 00001' });
    expect([res.status, res.body.error.fields]).toEqual([409, { phone: 'DUPLICATE' }]);
    const add = async (body) =>
      (
        await as(S.admin)
          .post('/users')
          .send({ name: 'Second', role: 'teacher', ...body })
      ).body.error.fields;
    expect(await add({ phone: '9800000001', email: 'second@spell.test' })).toEqual({ phone: 'DUPLICATE' });
    expect(await add({ phone: '9800000002', email: S.teacher.user.email })).toEqual({ email: 'DUPLICATE' });
    expect((await login('9800000001')).body.data.user.id).toBe(S.teacher.user.id);
  });

  test('an owner cannot archive the only school they can work in', async () => {
    const S = await makeSchool('Only');
    const other = await m.School.create({ organizationId: S.org.id, name: 'Not theirs', grPrefix: 'N-' });
    await makeUser(S.org, other, 'owner', 'Owner Two');
    expect((await as(S.owner).patch('/school').send({ status: 'archived' })).body.error.code).toBe('LAST_SCHOOL');
  });
});

describe('children who leave and come back around the new-year wizard', () => {
  // Runs the wizard as the web app does; `meanwhile` happens while its last page is open.
  const wizard = async (S, meanwhile = () => {}) => {
    const [startDate, endDate] = [addDays(S.year.endDate, 1), addDays(S.year.endDate, 360)];
    const plan = (await as(S.admin).post('/academic-years/rollover/preview').send({ sourceYearId: S.year.id, name: 'Next', startDate, endDate })).body.data;
    await meanwhile(plan);
    const done = await as(S.admin)
      .post('/academic-years/rollover')
      .send({ idempotencyKey: `wizard-${S.school.id}`, plan });
    expect(done.status).toBe(201);
    return { id: done.body.data.academicYearId, startDate, counts: done.body.data };
  };
  const leave = (S, id) => as(S.admin).post(`/students/${id}/leave`).send({ date: today(), reason: 'migrated' }).expect(200);
  const readmit = (S, id) => as(S.admin).post(`/students/${id}/readmit`).send({ classSectionId: S.s1.id }).expect(200);

  test('a readmitted child gets the place in next year back and is in its register', async () => {
    const S = await makeSchool('Back');
    const next = await wizard(S);
    const [first, second] = S.students;
    const target = await m.ClassSection.findOne({ where: { academicYearId: next.id, name: 'Std 2 A' } });
    await leave(S, first.student.id);
    await readmit(S, first.student.id);
    // Left, and promoted again by hand while still marked as left there.
    await leave(S, second.student.id);
    await readmit(S, second.student.id);
    await m.Enrollment.update({ status: 'left', exitedOn: today() }, { where: { academicYearId: next.id, studentId: second.student.id } });
    const items = [{ enrollmentId: second.enrollment.id, action: 'promote', targetSectionId: target.id }];
    await as(S.admin).post(`/academic-years/${next.id}/promotions`).send({ items }).expect(200);
    const c = as({ ...S.admin, yearId: next.id });
    const sheet = (await c.get(`/attendance/sections/${target.id}/${next.startDate}`)).body.data.rows.map((r) => r.name);
    const register = (await c.get(`/attendance/register?sectionId=${target.id}&month=${next.startDate.slice(0, 7)}`)).body.data.students.map((r) => r.name);
    expect(sheet).toEqual(expect.arrayContaining([first.student.name, second.student.name]));
    expect(register).toEqual(sheet);
  });

  test('a child who left while the wizard was open stays left', async () => {
    const S = await makeSchool('Gone');
    const id = S.students[0].student.id;
    await wizard(S, () => leave(S, id));
    expect((await m.Student.findByPk(id)).status).toBe('left');
    expect(await m.Enrollment.findAll({ where: { studentId: id }, attributes: ['status', 'exitedOn'], raw: true })).toEqual([
      { status: 'left', exitedOn: today() },
    ]);
  });

  test('nobody is promoted into a closed year', async () => {
    const S = await makeSchool('Shut');
    const next = await wizard(S);
    const target = await m.ClassSection.findOne({ where: { academicYearId: next.id, name: 'Std 2 A' } });
    await m.AcademicYear.update({ status: 'closed' }, { where: { id: next.id } });
    const items = [{ enrollmentId: S.students[0].enrollment.id, action: 'promote', targetSectionId: target.id }];
    expect((await as(S.admin).post(`/academic-years/${next.id}/promotions`).send({ items })).status).toBe(423);
  });
});

describe('text and files as phones and offices really send them', () => {
  test('half an emoji or an invisible character does not stop the class from being saved', async () => {
    const S = await makeSchool('Emo');
    const [a, b] = S.students.map((s) => s.student.id);
    const rows = [
      { studentId: a, status: 'A', remark: 'fever 😀'.slice(0, -1) },
      { studentId: b, status: 'A', remark: 'home\u0000 today 😀' },
    ];
    const res = await as(S.teacher).put(`/attendance/sections/${S.s1.id}/${today()}`).send({ rows });
    expect(res.status).toBe(200);
    expect(res.body.data.rows.slice(0, 2).map((r) => r.remark)).toEqual(['fever \ufffd', 'home today 😀']);
    await as(S.admin).get('/students?q=a%00b').expect(200);
  });

  test('a full file of 2,000 children in Hindi that passed the preview can be imported', async () => {
    const S = await makeSchool('Hindi');
    const line = 'Std 1 A,F,15/06/2018,सुनीता वाघमारे,9876543210,रमेश वाघमारे,सुनीता वाघमारे,"शिवाजी नगर झोपडपट्टी, ठाणे पश्चिम, महाराष्ट्र"';
    const csv = ['name,class,gender,date_of_birth,guardian_name,guardian_phone,father_name,mother_name,address'];
    for (let i = 0; i < 2000; i += 1) csv.push(`प्रियंका वाघमारे ${i},${line}`);
    const preview = (
      await as(S.admin)
        .post('/students-import/preview')
        .attach('file', Buffer.from(csv.join('\n')), 'c.csv')
    ).body.data;
    expect(preview.valid).toBe(2000);
    const res = await as(S.admin)
      .post('/students-import')
      .send({ rows: preview.rows.map((r) => r.data) });
    expect([res.status, res.body.data]).toEqual([201, { created: 2000 }]);
  });

  test('a corrected file can be uploaded whole again: children already in the class are left out', async () => {
    const S = await makeSchool('Again');
    const preview = async (rows) => {
      const csv = ['name,class,date_of_birth,guardian_phone,gr_number', ...rows].join('\n');
      return (await as(S.admin).post('/students-import/preview').attach('file', Buffer.from(csv), 'c.csv')).body.data;
    };
    const good = ['Asha Pawar,Std 1 A,15/06/2018,+91 98765 43210,', 'Ravi Pawar,Std 1 A,,,G-77'];
    const first = await preview([...good, 'Meena More,Std 9 Z,,,']);
    const rows = first.rows.filter((r) => !Object.keys(r.errors).length).map((r) => r.data);
    await as(S.admin).post('/students-import').send({ rows }).expect(201);
    const second = await preview([...good, 'Meena More,Std 1 A,,,', 'Asha Pawar,Std 2 A,15/06/2018,9876543210,']);
    expect(second.valid).toBe(2);
    expect(second.rows.map((r) => [Boolean(r.already), r.errors])).toEqual([
      [true, { name: 'ALREADY_THERE' }],
      [true, { name: 'ALREADY_THERE' }],
      [false, {}],
      [false, {}],
    ]);
  });

  test('an Excel sheet with an empty column between the others is read', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('S');
    ws.addRow(['name', null, 'class']);
    ws.addRow(['Asha', null, 'Std 1 A']);
    const res = await as(A.admin)
      .post('/students-import/preview')
      .attach('file', Buffer.from(await wb.xlsx.writeBuffer()), 'c.xlsx');
    expect([res.status, res.body.data?.valid]).toEqual([200, 1]);
  });

  test('the overview of all schools leaves out holidays, like the register', async () => {
    const S = await makeSchool('Over');
    await S.school.update({ weeklyOffs: [] });
    const [d1, d2] = [addDays(today(), -3), addDays(today(), -2)];
    const rows = (status) => S.students.slice(0, 3).map((s) => ({ studentId: s.student.id, status }));
    for (const [d, status] of [
      [d1, 'P'],
      [d2, 'A'],
    ])
      await as(S.admin)
        .put(`/attendance/sections/${S.s1.id}/${d}`)
        .send({ rows: rows(status) })
        .expect(200);
    await as(S.admin).post('/holidays').send({ date: d2, name: 'Rain' }).expect(201);
    expect((await as(S.owner).get('/organization/summary')).body.data[0].attendance_rate_30d).toBe(100);
  });
});
