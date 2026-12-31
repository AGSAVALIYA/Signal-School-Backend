// The school's own printed card (गुणपत्रिका): which class has which, filling it in, and what is printed.
const { as, reset, close, makeSchool, m } = require('./helpers');
const { formOf } = require('../src/modules/marks/forms');

let A;
let B;
let asha;
beforeAll(async () => {
  await reset();
  A = await makeSchool('A');
  B = await makeSchool('B');
  await A.g1.update({ name: 'Senior KG' });
  asha = A.students[0];
});
afterAll(close);

const put = (who, enrollmentId, answers) => as(who).put('/report-forms').send({ enrollmentId, answers });

test('the name of the level decides which card a class has', () => {
  for (const name of ['Senior KG', 'Sr. KG', 'UKG', 'Balwadi', 'मोठा शिशु']) expect([name, formOf(name)]).toEqual([name, 'kg']);
  for (const name of ['Std 8', 'Std 9', 'Std 10', 'Class 8', 'इयत्ता ८', 'Std. 10']) expect([name, formOf(name)]).toEqual([name, 'high']);
  for (const name of ['Junior KG', 'Jr. KG', 'LKG', 'छोटा शिशु', 'Nursery', 'नर्सरी']) expect([name, formOf(name)]).toEqual([name, 'jkg']);
  for (const name of ['Std 1', 'Std 4', 'Class 2', 'इयत्ता ३', 'Std. 1 ']) expect([name, formOf(name)]).toEqual([name, 'low']);
  for (const name of ['Std 5', 'Std 7', 'Class 6', 'इयत्ता ७']) expect([name, formOf(name)]).toEqual([name, 'mid']);
  for (const name of ['Std 11', 'Std 12', 'Std 50', 'Std 80', 'Std 100', 'इयत्ता १२', 'Bridge class', '', undefined])
    expect([name, formOf(name)]).toEqual([name, null]);
});

test('classes and their children say which card they have', async () => {
  const sections = (await as(A.admin).get('/sections')).body.data;
  expect(sections.map((s) => s.reportForm)).toEqual(['kg', 'low']);
  const { data } = (await as(A.teacher).get(`/report-forms?sectionId=${A.s1.id}`).expect(200)).body;
  expect(data.form).toBe('kg');
  expect(data.children.map((c) => [c.name, c.answers])).toEqual([
    ['Asha A', {}],
    ['Bala A', {}],
    ['Chitra A', {}],
  ]);
  // A class with another name has none.
  const { gradeId } = await m.ClassSection.findByPk(A.s2.id);
  await m.Grade.update({ name: 'Bridge class' }, { where: { id: gradeId } });
  expect((await as(A.teacher).get(`/report-forms?sectionId=${A.s2.id}`)).body.data.form).toBeNull();
});

test('a save changes only the places it names, also when two teachers save at once', async () => {
  const id = A.students[1].enrollment.id;
  await put(A.teacher, id, { '1.1.1': 'A', '1.2.1': 'B', 'about.1': '  शांत मूल  ' }).expect(200);
  const both = await Promise.all([put(A.teacher, id, { '1.3.1': 'C' }), put(A.admin, id, { 'nature.4.2': 'Y', '1.2.1': null })]);
  expect(both.map((r) => r.status)).toEqual([200, 200]);
  const { children } = (await as(A.teacher).get(`/report-forms?sectionId=${A.s1.id}`)).body.data;
  expect(children[1].answers).toEqual({ '1.1.1': 'A', '1.3.1': 'C', 'nature.4.2': 'Y', 'about.1': 'शांत मूल' });
  expect((await put(A.teacher, id, { 'about.1': '' })).body.data.answers['about.1']).toBeUndefined();
});

test('only places and values of the card are taken', async () => {
  const wrong = [
    { '1.1.5': 'A' },
    { '1.1.1': 'D' },
    { 'nature.1.1': 'A' },
    { 'meet.4.topic': 'x' },
    { 'meet.1.who': 'aunt' },
    { 'about.1': 'x'.repeat(181) },
    { other: 'A' },
    { '1.1.1': 3 },
  ];
  for (const answers of wrong) expect([answers, (await put(A.admin, asha.enrollment.id, answers)).status]).toEqual([answers, 400]);
});

test('teachers fill in their own classes; other schools and closed years are out of reach', async () => {
  await put(A.teacher2, asha.enrollment.id, { '1.1.1': 'A' }).expect(403);
  await put(B.admin, asha.enrollment.id, { '1.1.1': 'A' }).expect(404);
  await as(B.admin).get(`/report-forms?sectionId=${A.s1.id}`).expect(404);
  await A.year.update({ status: 'closed' });
  await put(A.admin, asha.enrollment.id, { '1.1.1': 'A' }).expect(423);
  await A.year.update({ status: 'active' });
});

test('the card brings attendance, weight and height by month, and the photo', async () => {
  const y = Number(A.year.startDate.slice(0, 4));
  const { id: studentId } = asha.student;
  // The n-th weekday of a month, counted from its first Monday: Sundays do not count.
  const on = (month, n) => {
    const first = new Date(Date.UTC(y, month - 1, 1));
    return new Date(Date.UTC(y, month - 1, 1 + ((8 - first.getUTCDay()) % 7) + n)).toISOString().slice(0, 10);
  };
  const day = (date, status) => ({
    schoolId: A.school.id,
    academicYearId: A.year.id,
    enrollmentId: asha.enrollment.id,
    studentId,
    classSectionId: A.s1.id,
    date,
    status,
  });
  await m.Holiday.create({ schoolId: A.school.id, date: on(7, 3), name: 'Rain' });
  await m.Attendance.bulkCreate([day(on(7, 0), 'P'), day(on(7, 1), 'LATE'), day(on(7, 2), 'A'), day(on(7, 3), 'A'), day(on(8, 0), 'L')]);
  const check = (checkedOn, weightKg, heightCm) => ({ schoolId: A.school.id, studentId, checkedOn, weightKg, heightCm });
  await m.HealthCheck.bulkCreate([check(`${y}-07-02`, 15, 101), check(`${y}-07-20`, 15.5, null), check(`${y - 1}-08-01`, 9, 80)]);
  await put(A.teacher, asha.enrollment.id, { '2.1.2': 'B' }).expect(200);
  const one = (await as(A.teacher).get(`/report-cards/${studentId}?term=YEAR`).expect(200)).body.data;
  expect(one).toMatchObject({ form: 'kg', photoUrl: null, answers: { '2.1.2': 'B' }, year: { startDate: A.year.startDate } });
  expect(one.months).toEqual({ 7: { present: 2, absent: 1, weight: 15.5, height: 101 }, 8: { present: 0, absent: 1 } });
  const all = (await as(A.teacher).get(`/report-cards?sectionId=${A.s1.id}&term=YEAR`)).body.data;
  expect(all.cards.map((c) => c.months)[0]).toEqual(one.months);
  expect(all.cards[2]).toMatchObject({ months: {}, answers: {} });
  const other = (await as(A.teacher).get(`/report-cards?sectionId=${A.s2.id}&term=YEAR`)).body.data;
  expect(other.form).toBeNull();
  expect(other.cards[0].answers).toBeUndefined();
});
