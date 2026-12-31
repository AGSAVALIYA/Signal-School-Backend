// Results of a class and of the school, report cards of a whole class, and roll numbers.
const ExcelJS = require('exceljs');
const { api, as, reset, close, makeSchool, makeUser, m } = require('./helpers');

let A;
let clerk;
let evs;
beforeAll(async () => {
  await reset();
  A = await makeSchool('A');
  clerk = await makeUser(A.org, A.school, 'clerk', 'Clerk A');
  evs = await m.Subject.create({ schoolId: A.school.id, academicYearId: A.year.id, classSectionId: A.s1.id, name: 'EVS', sortOrder: 1 });
  await m.TeacherAssignment.create({
    schoolId: A.school.id,
    academicYearId: A.year.id,
    userId: A.teacher2.user.id,
    classSectionId: A.s1.id,
    subjectId: evs.id,
    role: 'subject_teacher',
  });
  const [asha, bala, chitra] = A.students.map((s) => s.enrollment.id);
  const save = (subject, term, entries) => as(A.admin).put('/marks').send({ subjectId: subject.id, term, entries }).expect(200);
  await save(A.maths, 'S1', [
    { enrollmentId: asha, marks: 40, maxMarks: 50 },
    { enrollmentId: bala, marks: 20.5, maxMarks: 50, remarks: 'Needs more practice' },
    { enrollmentId: chitra, grade: 'A' },
  ]);
  await save(evs, 'S1', [
    { enrollmentId: asha, marks: 30, maxMarks: 40, grade: 'B' },
    { enrollmentId: bala, remarks: 'Was ill' }, // a remark alone is no result
  ]);
  await save(A.maths, 'S2', [{ enrollmentId: asha, marks: 45, maxMarks: 50 }]);
  await m.Attendance.bulkCreate(
    ['P', 'A', 'LATE', 'P'].map((status, i) => ({
      schoolId: A.school.id,
      academicYearId: A.year.id,
      enrollmentId: asha,
      studentId: A.students[0].student.id,
      classSectionId: A.s1.id,
      date: `${A.year.startDate.slice(0, 4)}-07-0${i + 1}`,
      status,
      markedBy: A.teacher.user.id,
      markedAt: new Date(),
    })),
  );
  await A.school.update({ weeklyOffs: [] });
});
afterAll(close);

const results = (query, who = A.teacher) => as(who).get(`/results?${query}`);

describe('the results of a class', () => {
  test('children × subjects with totals, attendance and what is missing', async () => {
    const { data } = (await results(`sectionId=${A.s1.id}&term=S1`)).body;
    expect(data).toMatchObject({ section: { name: 'Std 1 A' }, term: 'S1' });
    expect(data.subjects).toMatchObject([
      { name: 'Maths', teacher: 'Teacher A', missing: 0 },
      { name: 'EVS', teacher: 'Teacher2 A', missing: 2 },
    ]);
    const [asha, bala, chitra] = data.students;
    expect(asha).toMatchObject({
      name: 'Asha A',
      rollNumber: 1,
      total: { marks: 70, maxMarks: 90, percent: 78 },
      missing: 0,
      attendance: { present: 3, total: 4, percent: 75 },
    });
    expect(asha.results[evs.id]).toMatchObject({ grade: 'B', marks: 30, maxMarks: 40 });
    expect(bala).toMatchObject({ total: { marks: 20.5, maxMarks: 50, percent: 41 }, missing: 1, attendance: { total: 0, percent: null } });
    expect(chitra).toMatchObject({ total: null, missing: 1 }); // only a grade: nothing to add up
  });

  test('the whole year adds the terms up', async () => {
    const { data } = (await results(`sectionId=${A.s1.id}&term=YEAR`)).body;
    expect(data.students[0].results[A.maths.id]).toMatchObject({ marks: 85, maxMarks: 100 });
    expect(data.students[0].total).toEqual({ marks: 115, maxMarks: 140, percent: 82 });
  });

  test('every class in one line: whose marks are missing and whom to ask', async () => {
    const { data } = (await results('term=S1', clerk)).body;
    expect(data.sections).toMatchObject([
      { name: 'Std 1 A', children: 3, subjects: 2, percent: 65, missing: [{ name: 'EVS', teacher: 'Teacher2 A', children: 2 }] },
      { name: 'Std 2 A', children: 2, subjects: 0, percent: null, missing: [] },
    ]);
  });

  test('without a term it is the latest one with a result', async () => {
    expect((await results('')).body.data.term).toBe('S2');
    expect((await results(`sectionId=${A.s1.id}`)).body.data.term).toBe('S2');
  });

  test('a child who left is not in the list any more, a closed year keeps its children', async () => {
    const { enrollment } = A.students[2];
    await enrollment.update({ status: 'left', exitedOn: A.year.startDate });
    expect((await results(`sectionId=${A.s1.id}&term=S1`)).body.data.students).toHaveLength(2);
    expect((await results('term=S1')).body.data.sections[0].missing).toMatchObject([{ name: 'EVS', children: 1 }]);
    await enrollment.update({ status: 'promoted', exitedOn: A.year.endDate });
    expect((await results(`sectionId=${A.s1.id}&term=S1`)).body.data.students).toHaveLength(3);
    await enrollment.update({ status: 'active', exitedOn: null });
  });

  test('as Excel: marks as numbers, the maximum in the header, and all classes in one file', async () => {
    const file = async (query) => {
      const res = await as(clerk)
        .get(`/results?${query}&format=xlsx`)
        .buffer()
        .parse((r, done) => {
          const parts = [];
          r.on('data', (d) => parts.push(d)).on('end', () => done(null, Buffer.concat(parts)));
        });
      expect(res.status).toBe(200);
      const book = new ExcelJS.Workbook();
      await book.xlsx.load(res.body);
      return { book, name: res.headers['content-disposition'] };
    };
    const one = await file(`sectionId=${A.s1.id}&term=S1`);
    expect(one.name).toContain(`results-Std 1 A-${A.year.name}-S1.xlsx`);
    const rows = one.book.worksheets[0]
      .getSheetValues()
      .slice(1)
      .map((r) => r.slice(1));
    expect(rows[0]).toEqual(['Roll', 'GR', 'Name', 'Maths (50)', 'EVS (40)', 'Total', 'Out of', '%', 'Attendance %']);
    expect(rows[1]).toEqual([1, 'A-1', 'Asha A', 40, 30, 70, 90, 78, 75]);
    expect(rows[3].slice(0, 4)).toEqual([3, 'A-3', 'Chitra A', 'A']);
    const all = await file('term=S1');
    expect(all.book.worksheets.map((s) => s.name)).toEqual(['Classes', 'Std 1 A', 'Std 2 A']);
  });
});

describe('report cards', () => {
  test('of a whole class, in the order of the roll numbers', async () => {
    const { data } = (await as(A.teacher).get(`/report-cards?sectionId=${A.s1.id}&term=S1`)).body;
    expect(data).toMatchObject({ school: { name: 'School A' }, year: { name: A.year.name }, term: 'S1' });
    expect(data.cards.map((c) => c.student.name)).toEqual(['Asha A', 'Bala A', 'Chitra A']);
    expect(data.cards[1]).toMatchObject({
      section: 'Std 1 A',
      rollNumber: 2,
      total: { marks: 20.5, maxMarks: 50, percent: 41 },
      subjects: [
        { subject: 'Maths', marks: 20.5, maxMarks: 50, remarks: 'Needs more practice' },
        { subject: 'EVS', marks: null, grade: null, remarks: 'Was ill' },
      ],
    });
  });

  test('of the whole year: every term beside each other', async () => {
    const { data } = (await as(A.admin).get(`/report-cards/${A.students[0].student.id}?term=YEAR`)).body;
    expect(data).toMatchObject({ terms: ['S1', 'S2'], total: { marks: 115, maxMarks: 140 }, attendance: { present: 3, total: 4 } });
    expect(data.subjects[0]).toMatchObject({ subject: 'Maths', marks: 85, terms: { S1: { marks: 40 }, S2: { marks: 45 } } });
  });

  test('another school sees none of it, nobody without a login', async () => {
    const B = await makeSchool('B');
    for (const path of [`/results?sectionId=${A.s1.id}`, `/report-cards?sectionId=${A.s1.id}&term=S1`]) {
      expect((await as(B.owner).get(path)).status).toBe(404);
      expect((await api().get(`/api/v1${path}`)).status).toBe(401);
    }
    expect((await as(B.owner).get('/results?term=S1')).body.data.sections.every((s) => s.percent === null)).toBe(true);
  });
});

describe('roll numbers', () => {
  const rolls = async (section = A.s1) =>
    (
      await m.Enrollment.findAll({ where: { classSectionId: section.id, status: 'active' }, include: [m.Student], order: [['rollNumber', 'ASC NULLS LAST']] })
    ).map((e) => [e.Student.name.split(' ')[0], e.rollNumber]);
  const give = (body, who = A.admin, section = A.s1) => as(who).post(`/sections/${section.id}/roll-numbers`).send(body);

  test('those without one get the numbers after the last, the others keep theirs', async () => {
    await A.students[0].enrollment.update({ rollNumber: null });
    const res = await give({}, A.teacher);
    expect([res.status, res.body.data]).toEqual([200, { count: 1 }]);
    expect(await rolls()).toEqual([
      ['Bala', 2],
      ['Chitra', 3],
      ['Asha', 4],
    ]);
  });

  test('or everybody anew: by the alphabet, girls or boys first', async () => {
    await A.students[2].student.update({ gender: 'F' });
    await give({ anew: true, order: 'girls' }).expect(200);
    expect((await rolls()).map(([name]) => name)).toEqual(['Chitra', 'Asha', 'Bala']);
    await give({ anew: true }, clerk).expect(200);
    expect(await rolls()).toEqual([
      ['Asha', 1],
      ['Bala', 2],
      ['Chitra', 3],
    ]);
    const log = await m.AuditLog.findOne({ where: { action: 'section.numbers' }, order: [['id', 'DESC']] });
    expect([log.summary, log.after]).toEqual(['Std 1 A', { count: 3 }]);
  });

  test('only in one’s own class, and not in a closed year', async () => {
    expect((await give({}, A.teacher, A.s2)).status).toBe(403);
    const old = await m.AcademicYear.create({ schoolId: A.school.id, name: 'Old', startDate: '2015-06-01', endDate: '2016-04-30', status: 'closed' });
    const section = await m.ClassSection.create({ schoolId: A.school.id, academicYearId: old.id, gradeId: A.g1.id, name: 'Std 1 A' });
    expect((await give({}, A.admin, section)).status).toBe(423);
    await old.destroy();
  });

  test('a new child gets the next one; in a class without numbers nobody does', async () => {
    const admit = async (section, name) => (await as(clerk).post('/students').send({ name, classSectionId: section.id })).body.data.enrollment.rollNumber;
    expect(await admit(A.s1, 'Zubin')).toBe(4);
    await m.Enrollment.update({ rollNumber: null }, { where: { classSectionId: A.s2.id } });
    expect(await admit(A.s2, 'Yash')).toBeNull();
    expect(await Promise.all(['Ek', 'Do', 'Teen'].map((n) => admit(A.s1, n)))).toHaveLength(3);
    expect((await rolls()).map(([, n]) => n)).toEqual([1, 2, 3, 4, 5, 6, 7]); // three at the same moment, no number twice
  });
});
