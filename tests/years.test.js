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
  const copied = await m.Topic.findAll({ where: { copiedFromId: A.topic.id }, include: [m.Subject] });
  expect(copied.map((t) => [t.content, t.month, t.Subject.name, t.Subject.academicYearId])).toEqual([['Counting', A.topic.month, 'Maths', newYear.id]]);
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

test('a level without a class gets one, with the subjects and the plan of the class its children come from', async () => {
  // Std 1 A → Std 2 A → Std 3, which nobody was in this year.
  const g3 = await m.Grade.create({ schoolId: A.school.id, name: 'Std 3', sortOrder: 2, isFinal: true });
  await A.g2.update({ isFinal: false, nextGradeId: g3.id });
  const common = { schoolId: A.school.id, academicYearId: A.year.id };
  const maths2 = await m.Subject.create({ ...common, classSectionId: A.s2.id, name: 'Maths', sortOrder: 1 });
  const hindi = await m.Subject.create({ ...common, classSectionId: A.s2.id, name: 'Hindi', sortOrder: 0 });
  await m.Topic.bulkCreate(
    [
      [maths2, 7, 'Division'],
      [maths2, 6, 'Large numbers'],
      [hindi, 6, 'संज्ञा'],
    ].map(([subject, month, content], sortOrder) => ({ schoolId: A.school.id, subjectId: subject.id, month, content, sortOrder })),
  );
  await m.TeacherAssignment.bulkCreate([
    { ...common, userId: A.teacher2.user.id, classSectionId: A.s2.id, role: 'class_teacher' },
    { ...common, userId: A.teacher.user.id, classSectionId: A.s2.id, subjectId: hindi.id, role: 'subject_teacher' },
  ]);

  const plan = (await preview()).body.data;
  expect(plan.sections.map((s) => [s.key, s.sourceId, s.likeId ?? null, s.name, s.include])).toEqual([
    [`src-${A.s1.id}`, A.s1.id, null, 'Std 1 A', true],
    [`src-${A.s2.id}`, A.s2.id, null, 'Std 2 A', true],
    [`new-${g3.id}`, null, A.s2.id, 'Std 3', true],
  ]);
  expect(plan.promotions.find((p) => p.studentName === 'Dev A')).toMatchObject({ action: 'promote', targetKey: `new-${g3.id}` });

  const { data } = (await as(A.admin).post('/academic-years/rollover').send({ idempotencyKey: 'new-level-1', plan }).expect(201)).body;
  expect(data).toMatchObject({ sections: 3, subjects: 5, topics: 7, assignments: 3, promotions: { promote: 5, graduate: 0 } });
  const year = { academicYearId: data.academicYearId };
  const sections = await m.ClassSection.findAll({ where: year, order: ['sortOrder'] });
  const planOf = async (section) =>
    (await m.Subject.findAll({ where: { classSectionId: section.id }, include: [m.Topic], order: ['sortOrder', [m.Topic, 'sortOrder']] })).map((s) => [
      s.name,
      s.Topics.map((t) => `${t.month} ${t.content}`),
    ]);
  const second = [
    ['Hindi', ['6 संज्ञा']],
    ['Maths', ['7 Division', '6 Large numbers']],
  ];
  expect(await planOf(sections[1])).toEqual(second);
  expect(await planOf(sections[2])).toEqual(second);
  expect(sections[2]).toMatchObject({ gradeId: g3.id, name: 'Std 3', copiedFromId: null });
  expect(await m.Enrollment.count({ where: { ...year, classSectionId: sections[2].id } })).toBe(2);
  // Teachers go with their class, each to the subject in the new year; who teaches the new class is for the principal to say.
  const teachers = await m.TeacherAssignment.findAll({ where: year, include: [m.Subject], order: ['classSectionId', 'role'] });
  expect(teachers.map((t) => [t.classSectionId, t.userId, t.role, t.Subject?.name, t.Subject?.classSectionId])).toEqual([
    [sections[0].id, A.teacher.user.id, 'class_teacher', undefined, undefined],
    [sections[1].id, A.teacher2.user.id, 'class_teacher', undefined, undefined],
    [sections[1].id, A.teacher.user.id, 'subject_teacher', 'Hindi', sections[1].id],
  ]);
});

test('subjects without their plan, when the syllabus is not taken over; no class for a level nobody moves into', async () => {
  const g3 = await m.Grade.create({ schoolId: A.school.id, name: 'Std 3', sortOrder: 2, isFinal: true });
  await A.g2.update({ isFinal: false, nextGradeId: g3.id });
  await m.Enrollment.update({ status: 'left', exitedOn: A.year.startDate }, { where: { classSectionId: A.s2.id } });
  const plan = (await preview()).body.data;
  expect(plan.sections.map((s) => s.sourceId)).toEqual([A.s1.id, A.s2.id]);
  plan.copy.syllabus = false;
  const { data } = (await as(A.admin).post('/academic-years/rollover').send({ idempotencyKey: 'bare-subjects-1', plan }).expect(201)).body;
  expect(data).toMatchObject({ subjects: 1, topics: 0, assignments: 1 });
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
