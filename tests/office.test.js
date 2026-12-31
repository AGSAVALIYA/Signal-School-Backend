// Slips of the office and of a new school that hand tests found: what the server refuses, notices or puts right.
const sharp = require('sharp');
const { api, as, reset, close, makeSchool, today, m, photoIds } = require('./helpers');
const { addDays } = require('../src/utils/dates');

beforeAll(reset);
afterAll(close);

const lastLog = (S, action) => m.AuditLog.findOne({ where: { schoolId: S.school.id, action }, order: [['id', 'DESC']], raw: true });

describe('children', () => {
  let S;
  beforeAll(async () => {
    S = await makeSchool('Kids');
  });
  const add = (body) =>
    as(S.admin)
      .post('/students')
      .send({ name: 'New Child', classSectionId: S.s1.id, ...body });

  test('a roll number that another child of the class has is refused with their name', async () => {
    const res = await add({ rollNumber: 1 });
    expect([res.status, res.body.error.code, res.body.error.params, res.body.error.fields]).toEqual([
      409,
      'ROLL_TAKEN',
      { roll: 1, name: 'Asha Kids' },
      { rollNumber: 'DUPLICATE' },
    ]);
    const bala = S.students[1].student.id;
    expect((await as(S.admin).patch(`/students/${bala}`).send({ rollNumber: 1 })).status).toBe(409);
    await as(S.admin).patch(`/students/${bala}`).send({ rollNumber: 2 }).expect(200);
  });

  test('a child who changes the class gets the next roll number when the old one is taken there', async () => {
    const [, , chitra, dev] = S.students;
    await dev.enrollment.update({ rollNumber: 3 });
    const moved = await as(S.admin).patch(`/students/${chitra.student.id}`).send({ classSectionId: S.s2.id, rollNumber: 3 });
    expect([moved.status, moved.body.data.enrollment.rollNumber]).toEqual([200, 6]);
    await as(S.admin).patch(`/students/${chitra.student.id}`).send({ classSectionId: S.s1.id, rollNumber: 3 }).expect(200);
    await dev.enrollment.update({ rollNumber: 4 });
  });

  test('dates that cannot be right are refused', async () => {
    const year = Number(today().slice(0, 4));
    const fields = async (body) => (await add(body)).body.error?.fields;
    expect(await fields({ dob: `${year - 70}-05-05` })).toEqual({ dob: 'INVALID' });
    expect(await fields({ admissionDate: `${year + 3}-01-01` })).toEqual({ admissionDate: 'INVALID' });
    expect(await fields({ dob: `${year - 5}-05-05`, admissionDate: `${year - 6}-01-01` })).toEqual({ admissionDate: 'INVALID' });
    expect(await fields({ guardianPhone: '1234567890' })).toEqual({ guardianPhone: expect.any(String) });
    // An old mistake does not stand in the way of another change.
    const [asha] = S.students;
    await asha.student.update({ dob: `${year - 70}-05-05` });
    await as(S.admin)
      .patch(`/students/${asha.student.id}`)
      .send({ dob: `${year - 70}-05-05`, address: 'Thane' })
      .expect(200);
    await asha.student.update({ dob: null });
  });

  test('nobody leaves before the day they came', async () => {
    const id = (await add({ dob: '2018-01-01', admissionDate: addDays(today(), -10) }).expect(201)).body.data.id;
    const leave = (date) => as(S.admin).post(`/students/${id}/leave`).send({ date, reason: 'migrated' });
    expect((await leave(addDays(today(), -11))).body.error.fields).toEqual({ date: 'BEFORE_ADMISSION' });
    await leave(addDays(today(), -10)).expect(200);
    const later = (await add({ admissionDate: addDays(today(), 90) }).expect(201)).body.data.id;
    await as(S.admin).post(`/students/${later}/leave`).send({ date: today(), reason: 'other' }).expect(200);
  });

  test('search finds a child however the words and the phone number are typed', async () => {
    const T = await makeSchool('Find');
    await T.students[0].student.update({ name: 'Anjali Naik', guardianPhone: '98765 43210', guardianPhone2: '+91 91234 56789' });
    const names = async (q) => (await as(T.admin).get(`/students?q=${encodeURIComponent(q)}`)).body.data.map((s) => s.name);
    for (const q of ['Naik Anjali', 'anjali   naik', '+91 98765', '9876543210', '098765-43210', '919876543210', '56789'])
      expect([q, await names(q)]).toEqual([q, ['Anjali Naik']]);
    expect(await names('Naik Bala')).toEqual([]);
    await T.teacher.user.update({ name: 'Sunita Pawar', phone: '9988776655' });
    const staff = async (q) => (await as(T.admin).get(`/users?q=${encodeURIComponent(q)}`)).body.data.map((u) => u.name);
    expect([await staff('Pawar  Sunita'), await staff('+91 99887')]).toEqual([['Sunita Pawar'], ['Sunita Pawar']]);
  });

  test('the Excel file holds what the list shows', async () => {
    const T = await makeSchool('Xls');
    await as(T.admin).post(`/students/${T.students[0].student.id}/leave`).send({ date: today(), reason: 'migrated' }).expect(200);
    const rows = async (query) => {
      const buffer = (await as(T.admin).get(`/students-export?${query}`).responseType('blob')).body;
      const wb = new (require('exceljs').Workbook)();
      await wb.xlsx.load(buffer);
      return wb.worksheets[0].getColumn(2).values.slice(2);
    };
    expect(await rows('status=left')).toEqual(['Asha Xls']);
    expect(await rows('status=active&q=bala')).toEqual(['Bala Xls']);
    expect(await rows('')).toHaveLength(5);
  });
});

describe('import', () => {
  const preview = async (S, lines) =>
    as(S.admin)
      .post('/students-import/preview')
      .attach('file', Buffer.from(lines.join('\n')), 'c.csv');

  test('children the school knows, and the same child twice in the file, are not added again', async () => {
    const S = await makeSchool('Known');
    const [asha, bala, chitra] = S.students.map((x) => x.student);
    await asha.update({ dob: '2018-06-15', guardianPhone: '98765 43210' });
    await bala.update({ guardianPhone: '9123456789' });
    await as(S.admin).post(`/students/${bala.id}/leave`).send({ date: today(), reason: 'migrated' }).expect(200);
    const res = await preview(S, [
      'name,class,date_of_birth,guardian_phone',
      'asha  known,Std 1 A,,', // birth date and phone left out this time
      'Asha Known,Std 1 A,01/01/2017,', // another Asha
      'Bala Known,Std 1 A,,+91 91234 56789', // left the school
      'Asha Known,Std 2 A,15/06/2018,', // is in Std 1 A
      `${chitra.name},Std 2 A,,`, // only the name is the same: another child
      'Dina More,Std 1 A,,',
      'Dina More,Std 1 A,,9876500000',
    ]);
    expect(res.body.data.rows.map((r) => r.errors.name ?? 'ok')).toEqual(['ALREADY_THERE', 'ok', 'KNOWN_CHILD', 'KNOWN_CHILD', 'ok', 'ok', 'TWICE_IN_FILE']);
  });

  test('a file without the headings of the template says so once', async () => {
    const S = await makeSchool('Heads');
    const res = await preview(S, ['Student,Standard', 'Asha,Std 1 A']);
    expect([res.status, res.body.error.code, res.body.error.params]).toEqual([400, 'IMPORT_HEADINGS', { missing: 'name, class' }]);
  });
});

describe('a new school', () => {
  let S;
  beforeAll(async () => {
    S = await makeSchool('Setup');
  });

  test('a school or a person saved twice after a lost answer is there once, and the first password is known', async () => {
    const key = { 'Idempotency-Key': 'setup-key-000001' };
    const school = () => as(S.owner).post('/schools').set(key).send({ name: 'Branch' });
    const [one, two] = [await school(), await school()];
    expect([one.status, two.status, one.body.data.id === two.body.data.id]).toEqual([201, 201, true]);
    const person = () =>
      as(S.admin).post('/users').set({ 'Idempotency-Key': 'setup-key-000002' }).send({ name: 'Meena', role: 'teacher', phone: '98200 11223' });
    const [first, again] = [await person(), await person()];
    expect([first.status, again.status, first.body.data.user.id === again.body.data.user.id]).toEqual([201, 201, true]);
    const login = (password) => as({}).post('/auth/login').send({ identifier: '9820011223', password });
    expect((await login(again.body.data.tempPassword)).status).toBe(200);
    await m.User.update({ mustChangePassword: false }, { where: { id: first.body.data.user.id } });
    expect((await person()).body.data.tempPassword).toBeNull(); // in use: nobody else gets into the account
  });

  test('levels are not typed twice or led in a circle', async () => {
    const grade = await as(S.admin).post('/grades').send({ name: ' std 1 ' });
    expect([grade.status, grade.body.error.fields]).toEqual([409, { name: 'DUPLICATE' }]);
    expect((await as(S.admin).post('/sections').send({ gradeId: S.g1.id, name: 'STD 1 a' })).status).toBe(409);
    expect((await as(S.admin).post('/subjects').send({ classSectionId: S.s1.id, name: 'maths' })).status).toBe(409);
    await as(S.admin).patch(`/grades/${S.g1.id}`).send({ name: 'STD 1' }).expect(200); // its own name in other letters
    const circle = await as(S.admin).patch(`/grades/${S.g2.id}`).send({ isFinal: false, nextGradeId: S.g1.id });
    expect([circle.status, circle.body.error.code]).toEqual([400, 'GRADE_CIRCLE']);
  });

  test('a class or subject added later stands with its sisters', async () => {
    const T = await makeSchool('Order');
    await T.s1.update({ sortOrder: 4 });
    await T.s2.update({ sortOrder: 5 });
    await T.maths.update({ sortOrder: 3 });
    await as(T.admin).post('/sections').send({ gradeId: T.g1.id, name: 'Std 1 B' }).expect(201);
    await as(T.admin).post('/subjects').send({ classSectionId: T.s1.id, name: 'Songs' }).expect(201);
    const { data } = (await as(T.admin).get('/sections')).body;
    expect(data.map((x) => x.name)).toEqual(['Std 1 A', 'Std 1 B', 'Std 2 A']);
    expect(data[0].Subjects.map((x) => x.name)).toEqual(['Maths', 'Songs']);
  });

  test('settings that make no sense are refused', async () => {
    const fields = async (body) => Object.keys((await as(S.admin).patch('/school').send(body)).body.error?.fields ?? {});
    expect(await fields({ weeklyOffs: [0, 1, 2, 3, 4, 5, 6] })).toEqual(['weeklyOffs']);
    expect(await fields({ contactNumber: '12', udiseCode: 'abc' })).toEqual(['contactNumber', 'udiseCode']);
    const ok = await as(S.admin).patch('/school').send({ contactNumber: '022 2500 0001', udiseCode: '27210100101' });
    expect(ok.status).toBe(200);
    expect((await as(S.admin).patch('/school').send({ contactNumber: '' })).body.data.contactNumber).toBeNull();
  });

  test('the dashboard says how many classes have no class teacher or no subjects', async () => {
    const { data } = (await as(S.admin).get('/dashboard')).body;
    expect([data.counts.withoutTeacher, data.counts.withoutSubjects, data.setup.classTeacher]).toEqual([1, 1, true]);
    await S.teacher.user.update({ status: 'inactive' });
    expect((await as(S.admin).get('/dashboard')).body.data).toMatchObject({ counts: { withoutTeacher: 2 }, setup: { classTeacher: false } });
    await S.teacher.user.update({ status: 'active' });
  });

  test('a prepared year says whether it can still be taken back', async () => {
    const yy = Number(S.year.endDate.slice(0, 4)) + 1;
    const next = (
      await as(S.admin)
        .post('/academic-years')
        .send({ name: 'Next', startDate: `${yy}-06-01`, endDate: `${yy + 1}-04-30` })
        .expect(201)
    ).body.data;
    const can = async () => (await as(S.admin).get('/academic-years')).body.data.map((y) => [y.name, y.canDiscard]);
    expect(await can()).toEqual([
      ['Next', true],
      [S.year.name, false],
    ]);
    const cs = await m.ClassSection.create({ schoolId: S.school.id, academicYearId: next.id, gradeId: S.g1.id, name: 'Std 1 A' });
    await as(S.admin).post('/students').send({ name: 'Early', classSectionId: cs.id }).expect(201);
    expect((await can())[0]).toEqual(['Next', false]);
  });
});

describe('numbers and notes', () => {
  let S;
  beforeAll(async () => {
    S = await makeSchool('Sums');
    await S.school.update({ weeklyOffs: [] });
  });

  test('topics count once for a class teacher who also teaches the subject', async () => {
    await m.TeacherAssignment.create({
      schoolId: S.school.id,
      academicYearId: S.year.id,
      userId: S.teacher.user.id,
      classSectionId: S.s1.id,
      subjectId: S.maths.id,
      role: 'subject_teacher',
    });
    expect((await as(S.teacher).get('/today')).body.data.subjects).toMatchObject([{ subjectName: 'Maths', monthTotal: 1, monthDone: 0 }]);
    expect((await as(S.teacher).get('/syllabus/plan')).body.data).toMatchObject({ subjects: [{ name: 'Maths', topics: [{ content: 'Counting' }] }] });
  });

  test('a teacher only looks at the attendance of a class that is not theirs', async () => {
    const other = (await as(S.teacher).get(`/attendance/sections/${S.s2.id}/${today()}`)).body.data;
    expect([other.editable, other.lockReason]).toEqual([false, 'OTHER_CLASS']);
    expect((await as(S.teacher).get(`/attendance/sections/${S.s1.id}/${today()}`)).body.data.editable).toBe(true);
  });

  test('a day that becomes a holiday is left out of the chart and of the days in a row, and whoever adds it is told', async () => {
    const days = [-4, -3, -2, -1].map((n) => addDays(today(), n));
    const save = (d, status) =>
      as(S.admin)
        .put(`/attendance/sections/${S.s1.id}/${d}`)
        .send({ rows: S.students.slice(0, 3).map((x) => ({ studentId: x.student.id, status })) })
        .expect(200);
    for (const d of days) await save(d, d === days[1] ? 'P' : 'A');
    const board = async () => (await as(S.admin).get('/dashboard')).body.data;
    expect((await board()).consecutiveAbsences).toEqual([]);
    const res = await as(S.admin).post('/holidays').send({ date: days[1], name: 'Rain' });
    expect(res.body.meta).toEqual({ created: 1, attendanceTaken: 1 });
    const { trend, consecutiveAbsences } = await board();
    expect(trend.map((d) => d.date)).toEqual([days[0], days[2], days[3]]);
    expect(consecutiveAbsences.map((c) => c.days)).toEqual([3, 3, 3]);
  });

  test('the diary of a new child begins with their first day', async () => {
    const note = (d) => as(S.teacher).put(`/diary/sections/${S.s1.id}/${d}`).field('note', `Note of ${d}`).expect(200);
    await note(addDays(today(), -2));
    await note(today());
    const id = (await as(S.admin).post('/students').send({ name: 'Newcomer', classSectionId: S.s1.id }).expect(201)).body.data.id;
    expect((await as(S.teacher).get(`/diary/students/${id}`)).body.data.map((e) => e.date)).toEqual([today()]);
  });

  test('a topic is taught within the school year', async () => {
    const ids = await photoIds(S.teacher);
    const taught = (date) =>
      as(S.teacher)
        .post('/syllabus/taught')
        .send({ topicIds: [S.topic.id], date, photoIds: ids });
    expect((await taught('2001-01-01')).body.error.code).toBe('DATE_OUTSIDE_YEAR');
    await taught(today()).expect(200);
  });

  test('the activity log names whom or what, and keeps the rest as data that every language can say', async () => {
    const [asha, bala] = S.students;
    await as(S.admin).patch(`/students/${asha.student.id}`).send({ address: 'Thane' }).expect(200);
    await as(S.admin).post(`/students/${bala.student.id}/leave`).send({ date: today(), reason: 'transferred' }).expect(200);
    await as(S.teacher)
      .put('/marks')
      .send({ subjectId: S.maths.id, term: 'S1', entries: [{ enrollmentId: asha.enrollment.id, marks: 5 }] })
      .expect(200);
    await as(S.admin).post('/users').send({ name: 'Ravi', role: 'clerk', email: 'ravi@t.test' }).expect(201);
    expect(await lastLog(S, 'student.update')).toMatchObject({ summary: 'Asha Sums' });
    expect(await lastLog(S, 'student.leave')).toMatchObject({ summary: 'Bala Sums', after: { reason: 'transferred' } });
    expect(await lastLog(S, 'marks.save')).toMatchObject({ summary: 'Maths, Std 1 A', after: { term: 'S1' } });
    expect(await lastLog(S, 'attendance.save')).toMatchObject({ summary: 'Std 1 A', after: { date: addDays(today(), -1), present: 0, absent: 3 } });
    expect(await lastLog(S, 'user.create')).toMatchObject({ summary: 'Ravi', after: { role: 'clerk' } });
  });

  test('everybody sees the logo of the school, and a report card has a birth year and a parent when that is all there is', async () => {
    const png = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#c00' } })
      .png()
      .toBuffer();
    expect((await as(S.teacher).get('/me')).body.data.schools[0].logoUrl).toBeNull();
    await as(S.admin).post('/school/logo').attach('logo', png, 'a.png').expect(200);
    expect((await as(S.teacher).get('/me')).body.data.schools[0].logoUrl).toMatch(/^\/files\/schools\//);
    // A see-through logo gets white behind it, not black.
    const clear = await sharp({ create: { width: 40, height: 40, channels: 4, background: '#0000' } })
      .png()
      .toBuffer();
    const { logoUrl } = (await as(S.admin).post('/school/logo').attach('logo', clear, 'b.png').expect(200)).body.data;
    const saved = await api().get(logoUrl).buffer().expect(200);
    expect((await sharp(saved.body).stats()).channels.map((c) => Math.round(c.mean))).toEqual([255, 255, 255]);
    const [asha] = S.students;
    await asha.student.update({ dob: null, estimatedBirthYear: 2018, guardianName: null, fatherName: 'Ram' });
    const card = (await as(S.teacher).get(`/report-cards/${asha.student.id}?term=S1`)).body.data.student;
    expect(card).toMatchObject({ dob: null, estimatedBirthYear: 2018, guardianName: 'Ram' });
  });
});
