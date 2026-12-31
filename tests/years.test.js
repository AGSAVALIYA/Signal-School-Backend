const { as, reset, close, makeSchool, today, m } = require('./helpers');
const { addDays } = require('../src/utils/dates');

let A;
beforeEach(async () => {
  await reset();
  A = await makeSchool('A');
  await m.TopicCompletion.create({ schoolId: A.school.id, topicId: A.topic.id, completedBy: A.teacher.user.id, completedOn: A.year.startDate });
});
afterAll(close);

const next = () => {
  const y = Number(A.year.endDate.slice(0, 4));
  return { name: `${y}-${y + 1}`, startDate: `${y}-06-01`, endDate: `${y + 1}-04-30` };
};
const preview = () =>
  as(A.admin)
    .post('/academic-years/rollover/preview')
    .send({ sourceYearId: A.year.id, ...next() });

test('validates dates and overlap; cannot delete a year with data', async () => {
  expect((await as(A.admin).post('/academic-years').send({ name: 'x', startDate: '2030-06-01', endDate: '2030-01-01' })).status).toBe(400);
  expect((await as(A.admin).post('/academic-years').send({ name: 'x', startDate: A.year.startDate, endDate: A.year.endDate })).body.error.code).toBe(
    'YEAR_OVERLAP',
  );
  expect((await as(A.admin).delete(`/academic-years/${A.year.id}`)).body.error.code).toBe('YEAR_HAS_DATA');
  expect((await as(A.teacher).post('/academic-years').send(next())).status).toBe(403);
});

test('preview maps Std 1 A → Std 2 A and graduates the final grade', async () => {
  const { data } = (await preview()).body;
  const asha = data.promotions.find((p) => p.studentName === 'Asha A');
  const dev = data.promotions.find((p) => p.studentName === 'Dev A');
  expect(asha).toMatchObject({ action: 'promote', targetKey: `src-${A.s2.id}` });
  expect(dev).toMatchObject({ action: 'graduate', targetKey: null });
});

test('preview lists classes and students by class level, not alphabetically', async () => {
  await A.s1.update({ name: 'Zeta' }); // would sort last by name
  const { data } = (await preview()).body;
  expect(data.sections.map((s) => s.sourceId)).toEqual([A.s1.id, A.s2.id]);
  const order = data.promotions.map((p) => p.fromSectionId);
  expect(order).toEqual([...order].sort((x, y) => (x === A.s1.id ? 0 : 1) - (y === A.s1.id ? 0 : 1)));
  expect(order[0]).toBe(A.s1.id);
});

test('rollover copies structure without completions and promotes students in one go', async () => {
  await A.year.update({ endDate: addDays(today(), -1) });
  const plan = { ...(await preview()).body.data, startDate: today(), endDate: addDays(today(), 300) };
  plan.promotions.find((p) => p.studentName === 'Bala A').action = 'detain';
  plan.promotions.find((p) => p.studentName === 'Bala A').targetKey = `src-${A.s1.id}`;
  plan.promotions.find((p) => p.studentName === 'Chitra A').action = 'leave';
  const res = await as(A.admin).post('/academic-years/rollover').send({ idempotencyKey: 'key-12345', plan });
  expect(res.status).toBe(201);
  expect(res.body.data).toMatchObject({ sections: 2, subjects: 1, topics: 1, assignments: 1, promotions: { promote: 1, detain: 1, leave: 1, graduate: 2 } });

  const newYear = await m.AcademicYear.findByPk(res.body.data.academicYearId);
  expect(newYear.status).toBe('active');
  expect((await A.year.reload()).status).toBe('closed');
  expect(await m.TopicCompletion.count()).toBe(1);
  const asha = A.students[0].student;
  expect(await m.Student.count({ where: { name: 'Asha A' } })).toBe(1);
  expect(await m.Enrollment.count({ where: { studentId: asha.id } })).toBe(2);
  expect(await m.Student.findOne({ where: { name: 'Chitra A' } })).toMatchObject({ status: 'left', leftOn: A.year.endDate, leftReason: 'other' });
  const bala = A.students[1];
  expect(await m.Enrollment.findByPk(bala.enrollment.id)).toMatchObject({ status: 'detained', exitedOn: A.year.endDate });
  const balaNew = await m.Enrollment.findOne({ where: { studentId: bala.student.id, academicYearId: res.body.data.academicYearId } });
  expect(balaNew).toMatchObject({ status: 'active', previousEnrollmentId: bala.enrollment.id, enrolledOn: newYear.startDate });
  expect((await m.ClassSection.findByPk(balaNew.classSectionId)).name).toBe('Std 1 A');
  expect((await m.Student.findOne({ where: { name: 'Dev A' } })).status).toBe('graduated');

  const hist = await as(A.admin).get(`/students/${asha.id}/history`);
  expect(hist.body.data.map((h) => h.sectionName)).toEqual(['Std 2 A', 'Std 1 A']);
  // Past year stays viewable and read-only.
  const past = await as({ ...A.admin, yearId: A.year.id }).get('/sections');
  expect(past.body.data).toHaveLength(2);
  await as(A.admin).post(`/academic-years/${A.year.id}/lock`).expect(200);
  expect((await as(A.admin).put(`/attendance/sections/${A.s1.id}/${A.year.startDate}`).send({ rows: [] })).body.error.code).toBe('YEAR_CLOSED');
});

test('repeating the same request returns the first result, even concurrently', async () => {
  const plan = (await preview()).body.data;
  const send = () => as(A.admin).post('/academic-years/rollover').send({ idempotencyKey: 'same-key-1', plan });
  const [a, b] = await Promise.all([send(), send()]);
  expect(a.body.data.academicYearId).toBe(b.body.data.academicYearId);
  expect(await m.AcademicYear.count()).toBe(2);
});

test('a repeated request that starts just before the first one is done gets the result too', async () => {
  const plan = (await preview()).body.data;
  const send = () => as(A.admin).post('/academic-years/rollover').send({ idempotencyKey: 'same-key-2', plan });
  const first = await send();
  // The repeat looked for a result a moment too early; by the time it creates the year, the first one is there.
  jest.spyOn(m.RolloverRun, 'findOne').mockResolvedValueOnce(null);
  const again = await send();
  expect(again.body.data?.academicYearId).toBe(first.body.data.academicYearId);
  expect(await m.AcademicYear.count()).toBe(2);
});

test('the plan says how each child came and learnt, activities go along, and the new classes get roll numbers', async () => {
  const [asha, bala] = A.students;
  const [subjectId, enrollmentId] = [A.maths.id, asha.enrollment.id];
  for (const [term, marks] of [
    ['S1', 30],
    ['S2', 40],
  ])
    await as(A.admin)
      .put('/marks')
      .send({ subjectId, term, entries: [{ enrollmentId, marks, maxMarks: 50 }] })
      .expect(200);
  const common = { schoolId: A.school.id, academicYearId: A.year.id };
  const day = { ...common, enrollmentId, studentId: asha.student.id, classSectionId: A.s1.id, markedBy: A.teacher.user.id, markedAt: new Date() };
  await A.school.update({ weeklyOffs: [] });
  await m.Attendance.bulkCreate(['P', 'A'].map((status, i) => ({ ...day, status, date: addDays(A.year.startDate, i) })));
  await m.ActivityGroup.create({ ...common, name: 'Kho-kho' });

  await A.year.update({ endDate: addDays(today(), -1) });
  const plan = { ...(await preview()).body.data, startDate: today(), endDate: addDays(today(), 300) };
  expect(plan.promotions.find((p) => p.enrollmentId === enrollmentId)).toMatchObject({ attendance: 50, result: 70 });
  expect(plan.promotions.find((p) => p.enrollmentId === bala.enrollment.id)).toMatchObject({ attendance: null, result: null });

  const year = (await as(A.admin).post('/academic-years/rollover').send({ idempotencyKey: 'numbers-1', plan })).body.data.academicYearId;
  expect(await m.ActivityGroup.count({ where: { academicYearId: year, name: 'Kho-kho' } })).toBe(1);
  const rows = await m.Enrollment.findAll({ where: { academicYearId: year }, include: [m.Student], order: [['rollNumber', 'ASC']] });
  expect(rows.map((e) => [e.Student.name, e.rollNumber])).toEqual([
    ['Asha A', 1],
    ['Bala A', 2],
    ['Chitra A', 3],
  ]);
});

test('an invalid plan creates nothing', async () => {
  const plan = (await preview()).body.data;
  plan.promotions[0].targetKey = 'missing';
  const res = await as(A.admin).post('/academic-years/rollover').send({ idempotencyKey: 'bad-plan-1', plan });
  expect(res.status).toBe(400);
  expect(await m.AcademicYear.count()).toBe(1);
  expect(await m.ClassSection.count()).toBe(2);
});

test('later promotions for students added after the wizard', async () => {
  const plan = (await preview()).body.data;
  plan.promotions = [];
  const { body } = await as(A.admin).post('/academic-years/rollover').send({ idempotencyKey: 'no-promos-1', plan });
  const target = await m.ClassSection.findOne({ where: { academicYearId: body.data.academicYearId, name: 'Std 2 A' } });
  const res = await as(A.admin)
    .post(`/academic-years/${body.data.academicYearId}/promotions`)
    .send({ items: [{ enrollmentId: A.students[0].enrollment.id, action: 'promote', targetSectionId: target.id }] });
  expect(res.status).toBe(200);
  expect(await m.Enrollment.count({ where: { academicYearId: body.data.academicYearId } })).toBe(1);
});
