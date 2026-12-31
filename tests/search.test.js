const { as, reset, close, makeSchool, m } = require('./helpers');

let A;
let B;
beforeAll(async () => {
  await reset();
  A = await makeSchool('A');
  B = await makeSchool('B');
  await A.students[0].student.update({ name: 'Zoya Khan', guardianPhone: '9876543210' });
  await A.students[1].student.update({ name: 'Rozina Zoyab', status: 'left' });
  await A.topic.update({ content: 'Photosynthesis' });
  await m.Holiday.bulkCreate(
    ['01', '02', '03']
      .map((d) => ({ schoolId: A.school.id, date: `${A.year.startDate.slice(0, 5)}${A.year.startDate.slice(5, 7)}-${d}`, name: 'Diwali vacation' }))
      .filter((h) => h.date >= A.year.startDate),
  );
});
afterAll(close);

const search = async (who, q) =>
  (
    await as(who)
      .get(`/search?q=${encodeURIComponent(q)}`)
      .expect(200)
  ).body.data;

test('finds children by name, with those whose name starts so first and those who left last', async () => {
  const found = await search(A.teacher, 'zoya');
  expect(found.students.map((s) => s.name)).toEqual(['Zoya Khan', 'Rozina Zoyab']);
  expect(found.students[0]).toMatchObject({ sectionName: A.s1.name, status: 'active' });
  expect((await search(A.admin, '98765 43210')).students.map((s) => s.name)).toEqual(['Zoya Khan']);
  expect(JSON.stringify(found)).not.toMatch(/9876543210|hone/);
});

test('finds classes, subjects, topics and holidays, and a word of the class narrows them', async () => {
  expect((await search(A.admin, A.s1.name)).sections.map((s) => s.id)).toContain(A.s1.id);
  const [topic] = (await search(A.teacher, 'photo')).topics;
  expect(topic).toMatchObject({
    id: A.topic.id,
    name: 'Photosynthesis',
    subjectId: A.maths.id,
    subjectName: A.maths.name,
    sectionName: A.s1.name,
    month: A.topic.month,
  });
  expect((await search(A.teacher, `${A.maths.name} ${A.s1.name}`)).subjects.map((s) => s.id)).toEqual([A.maths.id]);
  expect((await search(A.admin, A.s1.name.replace(/(\d) /, '$1').split(' ').at(-1))).sections.map((s) => s.id)).toContain(A.s1.id); // "1A"
  // The name of a class alone does not bring all its subjects and topics.
  expect(await search(A.admin, A.s1.name)).toMatchObject({ subjects: [], topics: [] });
});

test("subjects and topics of a person's own classes come first, the others in the order of the classes", async () => {
  for (const section of [A.s1, A.s2]) {
    const common = { schoolId: A.school.id };
    const subject = await m.Subject.create({ ...common, academicYearId: A.year.id, classSectionId: section.id, name: 'Origami' });
    await m.Topic.create({ ...common, subjectId: subject.id, month: 6, content: 'Cranes' });
  }
  const classes = async (who) => [(await search(who, 'origami')).subjects, (await search(who, 'cranes')).topics].map((l) => l.map((x) => x.sectionName));
  const [s1, s2] = [A.s1.name, A.s2.name];
  expect(await classes(A.admin)).toEqual(Array(2).fill([s1, s2]));
  const own = await m.TeacherAssignment.create({
    schoolId: A.school.id,
    academicYearId: A.year.id,
    userId: A.admin.user.id,
    classSectionId: A.s2.id,
    role: 'class_teacher',
  });
  expect(await classes(A.admin)).toEqual(Array(2).fill([s2, s1]));
  await own.destroy();
});

test('of a topic that comes back in several months, the one of this month comes first', async () => {
  const now = A.topic.month;
  const months = [(now % 12) + 1, now, ((now + 1) % 12) + 1];
  await m.Topic.bulkCreate(months.map((month, sortOrder) => ({ schoolId: A.school.id, subjectId: A.maths.id, month, content: 'Reading aloud', sortOrder })));
  expect((await search(A.teacher, 'reading al')).topics.map((t) => t.month)).toEqual([now, months[0], months[2]]);
});

test('people, activities and years are found by the office only', async () => {
  const name = A.teacher.user.name;
  expect((await search(A.admin, name)).staff.map((u) => u.id)).toContain(A.teacher.user.id);
  const teacher = await search(A.teacher, name);
  expect(teacher.staff).toEqual([]);
  expect(teacher).not.toHaveProperty('years');
  expect((await search(A.admin, A.year.name)).years[0]).toMatchObject({ id: A.year.id });
});

test('nothing of another school is found, and signs of the search language are ordinary letters', async () => {
  const found = await search(B.admin, 'zoya');
  expect(Object.values(found).flat()).toEqual([]);
  expect((await search(A.admin, '%')).students).toEqual([]);
  expect((await search(A.admin, "o'x _")).students).toEqual([]);
  expect((await as(A.admin).get('/search?q=')).status).toBe(400);
});
