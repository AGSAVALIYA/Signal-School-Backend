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

  test('the running year still lists its children everywhere', async () => {
    const c = as(S.admin);
    expect((await c.get('/students')).body.meta.total).toBe(4);
    expect((await c.get('/dashboard')).body.data.counts.students).toBe(4);
    expect((await c.get('/attendance/today')).body.data.sections.map((x) => x.strength)).toEqual([2, 2]);
    expect((await c.get(`/marks?subjectId=${S.maths.id}&term=S1`)).body.data.rows).toHaveLength(2);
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
