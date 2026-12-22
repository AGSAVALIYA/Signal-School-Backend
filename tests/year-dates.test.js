// The dates decide which academic year is the current one: a prepared year starts and the old one closes by themselves.
const { as, reset, close, makeSchool, today, m } = require('./helpers');
const { addDays } = require('../src/utils/dates');
const { startDueYears } = require('../src/jobs');

beforeAll(reset);
afterAll(close);

let n = 0;
// A school whose year runs until `ends` days from today and, if asked, a next year prepared with the wizard.
async function schoolWith({ ends = 30, starts = null, edit = () => {} } = {}) {
  const S = await makeSchool(`Y${(n += 1)}`);
  await S.year.update({ startDate: addDays(today(), ends - 330), endDate: addDays(today(), ends) });
  await m.Enrollment.update({ enrolledOn: S.year.startDate }, { where: { academicYearId: S.year.id } });
  if (starts === null) return S;
  const body = { sourceYearId: S.year.id, name: 'Next', startDate: addDays(today(), starts), endDate: addDays(today(), starts + 330) };
  const plan = (await as(S.admin).post('/academic-years/rollover/preview').send(body)).body.data;
  edit(plan, S);
  const done = await as(S.admin)
    .post('/academic-years/rollover')
    .send({ idempotencyKey: `year-dates-${S.school.id}`, plan });
  expect(done.status).toBe(201);
  S.next = await m.AcademicYear.findByPk(done.body.data.academicYearId);
  S.done = done.body.data;
  S.n1 = await m.ClassSection.findOne({ where: { academicYearId: S.next.id, gradeId: S.g1.id } });
  S.n2 = await m.ClassSection.findOne({ where: { academicYearId: S.next.id, gradeId: S.g2.id } });
  return S;
}
// The calendar moves on: both years lie `days` earlier.
async function daysPass(S, days) {
  for (const y of [S.year, S.next].filter(Boolean)) {
    await y.reload();
    await y.update({ startDate: addDays(y.startDate, -days), endDate: addDays(y.endDate, -days) });
  }
  await m.sequelize.query(`UPDATE enrollments SET enrolled_on = enrolled_on - ${days}, exited_on = exited_on - ${days} WHERE school_id = ${S.school.id}`);
}
const statuses = async (S) => {
  const rows = await m.AcademicYear.findAll({ where: { schoolId: S.school.id }, order: [['startDate', 'ASC']] });
  return rows.map((y) => y.status);
};
const placeIn = (yearId, studentId) => m.Enrollment.findOne({ where: { academicYearId: yearId, studentId }, raw: true });
const admit = (S, section, body = {}) =>
  as(S.admin)
    .post('/students')
    .send({ name: `New ${(n += 1)}`, classSectionId: section.id, ...body })
    .then((r) => {
      expect(r.status).toBe(201);
      return r.body.data.id;
    });

describe('the year starts by itself', () => {
  test('a prepared year waits for its first day, then becomes the current one', async () => {
    const S = await schoolWith({ ends: 5, starts: 10 });
    expect(S.done.activated).toBe(false);
    await startDueYears();
    expect(await statuses(S)).toEqual(['active', 'planned']);
    await daysPass(S, 10);
    await startDueYears();
    expect(await statuses(S)).toEqual(['closed', 'active']);
    expect((await as(S.teacher).get('/today')).body.data.year.id).toBe(S.next.id);
    const log = await m.AuditLog.findOne({ where: { schoolId: S.school.id, action: 'year.start' } });
    expect(log).toMatchObject({ entityId: S.next.id, userId: null });
  });

  test('a year prepared after its first day is current at once', async () => {
    const S = await schoolWith({ ends: -20, starts: -3 });
    expect(S.done.activated).toBe(true);
    expect(await statuses(S)).toEqual(['closed', 'active']);
  });

  test('a year without classes does not take the place of the one people work in', async () => {
    const S = await schoolWith({ ends: -1 });
    const body = { name: 'Empty', startDate: today(), endDate: addDays(today(), 300) };
    const empty = (await as(S.admin).post('/academic-years').send(body).expect(201)).body.data;
    await startDueYears();
    expect(await statuses(S)).toEqual(['active', 'planned']);
    await as({ ...S.admin, yearId: empty.id })
      .post('/sections')
      .send({ gradeId: S.g1.id, name: 'Std 1 A' })
      .expect(201);
    await startDueYears();
    expect(await statuses(S)).toEqual(['closed', 'active']);
  });

  test('the first year of a school is the current one, whatever its dates; a corrected one takes over', async () => {
    const S = await makeSchool(`Y${(n += 1)}`);
    const other = (await as(S.owner).post('/schools').send({ name: 'Fresh' })).body.data;
    const c = as({ ...S.owner, schoolId: other.id });
    const old = { name: 'Typing mistake', startDate: addDays(today(), -700), endDate: addDays(today(), -400) };
    expect((await c.post('/academic-years').send(old)).body.data.status).toBe('active');
    const right = { name: 'Right', startDate: addDays(today(), -20), endDate: addDays(today(), 300) };
    expect((await c.post('/academic-years').send(right)).body.data.status).toBe('active');
    expect((await c.get('/academic-years')).body.data.map((y) => y.status)).toEqual(['active', 'closed']);
  });

  test('nobody can close the running year or make another one current by hand', async () => {
    const S = await schoolWith({ ends: 40, starts: 60 });
    for (const verb of ['close', 'activate']) expect((await as(S.admin).post(`/academic-years/${S.next.id}/${verb}`)).status).toBe(404);
    expect((await as(S.admin).post(`/academic-years/${S.year.id}/lock`)).status).toBe(400);
    expect(await statuses(S)).toEqual(['active', 'planned']);
  });

  test('two years entered at the same moment cannot overlap', async () => {
    const S = await schoolWith({ ends: 5 });
    const body = (name) => ({ name, startDate: addDays(today(), 20), endDate: addDays(today(), 300) });
    const names = ['One', 'Two', 'Three', 'Four', 'Five', 'Six'];
    const done = await Promise.all(names.map((name) => as(S.admin).post('/academic-years').send(body(name))));
    expect(done.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409, 409]);
  });
});

describe('the old year', () => {
  test('its results and last attendance can still be entered for a month, then it is locked', async () => {
    const S = await schoolWith({ ends: 0, starts: 1 });
    await daysPass(S, 1);
    await startDueYears();
    const sheet = `/attendance/sections/${S.s1.id}/${addDays(today(), -1)}`;
    const rows = [{ studentId: S.students[0].student.id, status: 'P' }];
    // Taken on the last day without a connection, sent on the first day of the new year.
    await as(S.teacher).put(sheet).send({ rows }).expect(200);
    const marks = { subjectId: S.maths.id, term: 'S2', entries: [{ enrollmentId: S.students[0].enrollment.id, grade: 'A' }] };
    await as(S.teacher).put('/marks').send(marks).expect(200);
    await as(S.admin).post(`/academic-years/${S.year.id}/lock`).expect(200);
    expect((await as(S.teacher).put('/marks').send(marks)).status).toBe(423);
    expect((await as(S.teacher).put(sheet).send({ rows })).status).toBe(423);
  });

  test('a child who leaves when the year ends is in class on the last day too', async () => {
    const S = await schoolWith({ ends: 0, starts: 30, edit: (plan) => Object.assign(plan.promotions[0], { action: 'leave', targetKey: null }) });
    const names = async (date) => (await as(S.teacher).get(`/attendance/sections/${S.s1.id}/${date}`)).body.data.rows.map((r) => r.studentId);
    expect(await names(today())).toContain(S.students[0].student.id);
    expect((await m.Student.findByPk(S.students[0].student.id)).leftOn).toBe(S.year.endDate);
  });
});

describe('children who came after the new year was prepared', () => {
  test('they move up with their class on the first day', async () => {
    const S = await schoolWith({ ends: 5, starts: 10 });
    const late = await admit(S, S.s1);
    const back = S.students[1].student.id;
    await as(S.admin).post(`/students/${back}/leave`).send({ date: today(), reason: 'migrated' }).expect(200);
    await as(S.admin).post(`/students/${back}/readmit`).send({ classSectionId: S.s1.id }).expect(200);
    await daysPass(S, 10);
    await startDueYears();
    await S.next.reload();
    expect(await placeIn(S.next.id, late)).toMatchObject({ classSectionId: S.n2.id, status: 'active', enrolledOn: S.next.startDate });
    expect(await placeIn(S.year.id, late)).toMatchObject({ status: 'promoted' });
    // The place given back on re-admission stays, and the old year is finished for this child as well.
    expect(await placeIn(S.next.id, back)).toMatchObject({ classSectionId: S.n2.id, status: 'active' });
    expect(await placeIn(S.year.id, back)).toMatchObject({ status: 'promoted' });
  });

  test('admitted between the two years, a child keeps the class it was admitted to', async () => {
    const S = await schoolWith({ ends: -10, starts: 10 });
    const child = await admit(S, S.s1);
    await daysPass(S, 10);
    await startDueYears();
    expect(await placeIn(S.next.id, child)).toMatchObject({ classSectionId: S.n1.id, status: 'active' });
    expect(await placeIn(S.year.id, child)).toBeNull();
  });

  test('a child whose next class is not clear waits for the principal, who is told', async () => {
    const S = await schoolWith({ ends: 5, starts: 10 });
    const last = await admit(S, S.s2); // the last class of the school
    await daysPass(S, 10);
    await startDueYears();
    expect(await placeIn(S.next.id, last)).toBeNull();
    expect((await as(S.admin).get('/dashboard')).body.data.counts.withoutClass).toBe(1);
    const { data } = (await as(S.admin).get(`/academic-years/${S.next.id}/unplaced`)).body;
    expect(data.sections.map((s) => s.name)).toEqual(['Std 1 A', 'Std 2 A']);
    expect(data.promotions).toEqual([
      expect.objectContaining({ studentId: last, fromSectionName: 'Std 2 A', action: 'graduate', targetKey: null, stayKey: String(S.n2.id) }),
    ]);
    const items = [{ enrollmentId: data.promotions[0].enrollmentId, action: 'detain', targetSectionId: S.n2.id }];
    await as(S.admin).post(`/academic-years/${S.next.id}/promotions`).send({ items }).expect(200);
    expect((await as(S.admin).get('/dashboard')).body.data.counts.withoutClass).toBe(0);
    expect((await as(S.teacher).get(`/academic-years/${S.next.id}/unplaced`)).status).toBe(403);
  });

  test('before the start the list names who is missing in the prepared year, with a suggestion', async () => {
    const S = await schoolWith({ ends: 5, starts: 10 });
    const list = async () => (await as(S.admin).get(`/academic-years/${S.next.id}/unplaced`)).body.data.promotions;
    expect(await list()).toEqual([]);
    const late = await admit(S, S.s1);
    expect(await list()).toEqual([expect.objectContaining({ studentId: late, action: 'promote', targetKey: String(S.n2.id), stayKey: String(S.n1.id) })]);
    // Admitted straight into the prepared year: nothing to decide there.
    await admit(S, S.n1);
    expect(await list()).toHaveLength(1);
    expect((await as(S.admin).get('/dashboard')).body.data.counts.withoutClass).toBe(0);
  });
});

describe('changing dates', () => {
  const patch = (S, year, body) =>
    as(S.admin)
      .patch(`/academic-years/${year.id}`)
      .send({ name: year.name, startDate: year.startDate, endDate: year.endDate, ...body });

  test('children are in class from the new first day', async () => {
    const S = await schoolWith({ ends: 5, starts: 20 });
    await patch(S, S.next, { startDate: addDays(today(), 12) }).expect(200);
    const place = await placeIn(S.next.id, S.students[0].student.id);
    expect(place.enrolledOn).toBe(addDays(today(), 12));
  });

  test('a longer year keeps the children who leave at its end', async () => {
    const S = await schoolWith({ ends: 0, starts: 30, edit: (plan) => Object.assign(plan.promotions[0], { action: 'leave', targetKey: null }) });
    await patch(S, S.year, { endDate: addDays(today(), 6) }).expect(200);
    const child = S.students[0].student.id;
    expect((await placeIn(S.year.id, child)).exitedOn).toBe(addDays(today(), 7));
    expect((await m.Student.findByPk(child)).leftOn).toBe(addDays(today(), 6));
  });

  test('attendance already taken stays inside the year', async () => {
    const S = await schoolWith({ ends: 40 });
    const rows = [{ studentId: S.students[0].student.id, status: 'P' }];
    await as(S.teacher).put(`/attendance/sections/${S.s1.id}/${today()}`).send({ rows }).expect(200);
    const res = await patch(S, S.year, { endDate: addDays(today(), -1) });
    expect([res.status, res.body.error?.code, res.body.error?.params]).toEqual([409, 'YEAR_DATES_IN_USE', { from: today(), to: today() }]);
    await patch(S, S.year, { endDate: today() }).expect(200);
  });

  test('a year moved to today starts, moved back it waits again', async () => {
    const S = await schoolWith({ ends: -2, starts: 20 });
    await patch(S, S.next, { startDate: today() }).expect(200);
    expect(await statuses(S)).toEqual(['closed', 'active']);
    await patch(S, S.next, { startDate: addDays(today(), 9) }).expect(200);
    expect(await statuses(S)).toEqual(['active', 'planned']);
  });

  test('a locked year keeps its dates', async () => {
    const S = await schoolWith({ ends: -20, starts: -3 });
    await as(S.admin).post(`/academic-years/${S.year.id}/lock`).expect(200);
    await S.year.reload();
    expect((await patch(S, S.year, { name: 'Other' })).status).toBe(423);
  });
});

describe('a prepared year can be thrown away', () => {
  const discard = (S) => as(S.admin).delete(`/academic-years/${S.next.id}`);

  test('everybody is back where they were, and the wizard can run again', async () => {
    const S = await schoolWith({
      ends: 5,
      starts: 10,
      edit: (plan, { s1 }) => {
        Object.assign(plan.promotions[0], { action: 'leave', targetKey: null, reason: 'migrated' });
        Object.assign(plan.promotions[1], { action: 'detain', targetKey: `src-${s1.id}` });
      },
    });
    // Really gone meanwhile: stays gone.
    const gone = S.students[2].student.id;
    await as(S.admin).post(`/students/${gone}/leave`).send({ date: today(), reason: 'transferred' }).expect(200);
    await discard(S).expect(204);
    expect(await statuses(S)).toEqual(['active']);
    const kids = await m.Student.findAll({ where: { schoolId: S.school.id }, order: [['id', 'ASC']], raw: true });
    expect(kids.map((k) => k.status)).toEqual(['active', 'active', 'left', 'active', 'active']);
    expect(kids[0]).toMatchObject({ leftOn: null, leftReason: null });
    const places = await m.Enrollment.findAll({ where: { schoolId: S.school.id }, order: [['studentId', 'ASC']], raw: true });
    expect(places.map((e) => [e.status, e.exitedOn])).toEqual([
      ['active', null],
      ['active', null],
      ['left', today()],
      ['active', null],
      ['active', null],
    ]);
    const again = (
      await as(S.admin)
        .post('/academic-years/rollover/preview')
        .send({ sourceYearId: S.year.id, name: 'Next', startDate: S.next.startDate, endDate: S.next.endDate })
    ).body.data;
    expect(again.promotions).toHaveLength(4);
  });

  test('not when children were admitted into it, and never a year that has begun', async () => {
    const S = await schoolWith({ ends: 5, starts: 10 });
    await admit(S, S.n1);
    expect((await discard(S)).body.error.code).toBe('YEAR_HAS_DATA');
    const T = await schoolWith({ ends: -20, starts: -3 });
    expect((await discard(T)).body.error.code).toBe('YEAR_HAS_DATA');
  });
});

test('a child written down later is in the register from the first day at school', async () => {
  const S = await schoolWith({ ends: 100 });
  const day = (back) => addDays(today(), -back);
  const from = async (body) => (await placeIn(S.year.id, await admit(S, S.s1, body))).enrolledOn;
  expect(await from({ admissionDate: day(3) })).toBe(day(3));
  expect(await from({ admissionDate: day(900) })).toBe(S.year.startDate);
  expect(await from({ admissionDate: addDays(today(), 5) })).toBe(today());
  expect(await from({})).toBe(today());
  const rows = [{ name: 'Imported', classSectionId: S.s1.id, admissionDate: day(900) }];
  await as(S.admin).post('/students-import').send({ rows }).expect(201);
  const imported = await m.Student.findOne({ where: { schoolId: S.school.id, name: 'Imported' } });
  expect((await placeIn(S.year.id, imported.id)).enrolledOn).toBe(S.year.startDate);
});
