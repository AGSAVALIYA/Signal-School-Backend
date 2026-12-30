const { as, reset, close, makeSchool, makeUser, today, m } = require('./helpers');
const { todayIn, addDays } = require('../src/utils/dates');

let A;
let rows;
beforeEach(async () => {
  await reset();
  A = await makeSchool('A');
  rows = A.students.slice(0, 3).map(({ student }, i) => ({ studentId: student.id, status: i === 1 ? 'A' : 'P' }));
});
afterAll(close);

const url = (date = today(), section = A.s1.id) => `/attendance/sections/${section}/${date}`;

test('teacher saves the whole class in one call and gets counts back', async () => {
  const res = await as(A.teacher).put(url()).send({ rows });
  expect(res.status).toBe(200);
  expect(res.body.data.session).toMatchObject({ presentCount: 2, absentCount: 1 });
  expect(res.body.data.rows.map((r) => r.status)).toEqual(['P', 'A', 'P']);
});

test('saving again updates instead of duplicating', async () => {
  await as(A.teacher).put(url()).send({ rows });
  rows[1].status = 'P';
  await as(A.teacher).put(url()).send({ rows });
  expect(await m.Attendance.count()).toBe(3);
  expect((await m.AttendanceSession.findOne()).absentCount).toBe(0);
});

test('future dates are refused', async () => {
  const res = await as(A.teacher)
    .put(url(addDays(today(), 1)))
    .send({ rows });
  expect(res.body.error.code).toBe('DATE_IN_FUTURE');
});

test('the office sees the sheet as view-only and cannot save it', async () => {
  const clerk = await makeUser(A.org, A.school, 'clerk', 'Office A');
  const sheet = (await as(clerk).get(url())).body.data;
  expect(sheet).toMatchObject({ editable: false, lockReason: 'VIEW_ONLY' });
  expect(sheet.rows.length).toBeGreaterThan(0);
  expect((await as(clerk).put(url()).send({ rows })).status).toBe(403);
  expect((await as(A.teacher).get(url())).body.data).toMatchObject({ editable: true, lockReason: null });
});

test('teacher edit window is enforced, admin may still correct', async () => {
  const old = addDays(today(), -10);
  expect((await as(A.teacher).put(url(old)).send({ rows })).body.error.code).toBe('ATTENDANCE_LOCKED');
  expect((await as(A.admin).put(url(old)).send({ rows })).status).toBe(200);
});

test('a stale offline save does not overwrite a newer one', async () => {
  await as(A.teacher).put(url()).send({ rows });
  const stale = rows.map((r) => ({ ...r, status: 'L' }));
  await as(A.teacher)
    .put(url())
    .send({ rows: stale, clientMarkedAt: new Date(Date.now() - 3600000).toISOString() });
  expect((await m.Attendance.findAll({ order: [['studentId', 'ASC']] })).map((a) => a.status)).toEqual(['P', 'A', 'P']);
});

test('closed years are read-only until unlocked', async () => {
  await A.year.update({ status: 'closed' });
  expect((await as(A.admin).put(url()).send({ rows })).status).toBe(423);
  await as(A.admin).post(`/academic-years/${A.year.id}/unlock`).send({ minutes: 30, reason: 'late correction' });
  expect((await as(A.admin).put(url()).send({ rows })).status).toBe(200);
});

test('monthly register returns totals and excludes nothing marked', async () => {
  await as(A.teacher).put(url()).send({ rows });
  const res = await as(A.admin).get(`/attendance/register?sectionId=${A.s1.id}&month=${today().slice(0, 7)}`);
  expect(res.status).toBe(200);
  expect(res.body.data.students[1].totals).toMatchObject({ absent: 1, percent: 0 });
  expect(res.body.data.dayTotals[today()]).toBe(2);
});

// Writes down that attendance was taken: [days ago, present, absent].
const taken = (...days) =>
  m.AttendanceSession.bulkCreate(
    days.map(([ago, presentCount, absentCount]) => ({
      schoolId: A.school.id,
      academicYearId: A.year.id,
      classSectionId: A.s1.id,
      date: addDays(today(), -ago),
      submittedAt: new Date(),
      presentCount,
      absentCount,
      leaveCount: 0,
      lateCount: 1,
    })),
  );

test('the month of a class says how many came and which school days were forgotten', async () => {
  // A month in the past, without weekly offs, so that the test does not depend on today.
  await A.school.update({ weeklyOffs: [] });
  await A.year.update({ startDate: addDays(today(), -80) });
  const month = addDays(today(), -45).slice(0, 7);
  const ago = (day) => Math.round((new Date(today()) - new Date(`${month}-${day}`)) / 86400000);
  await taken([ago('03'), 20, 2], [ago('06'), 22, 0]);
  await m.Holiday.create({ schoolId: A.school.id, date: `${month}-05`, name: 'Diwali', type: 'holiday' });
  await m.Holiday.create({ schoolId: A.school.id, date: `${month}-07`, name: 'Exam', type: 'exam' });
  const get = (section, who = A.teacher) => as(who).get(`/attendance/calendar?sectionId=${section}&month=${month}`);
  const { data } = (await get(A.s1.id)).body;
  const day = (d) => data.days.find((x) => x.date === `${month}-${d}`);
  expect(data).toMatchObject({ month, section: { id: A.s1.id, name: 'Std 1 A' } });
  expect(day('02').state).toBe('none'); // before the class ever took attendance
  expect(day('03')).toMatchObject({ state: 'taken', present: 21, absent: 2, leave: 0 });
  expect(day('04')).toEqual({ date: `${month}-04`, state: 'missing', holiday: null });
  expect(day('05')).toMatchObject({ state: 'off', holiday: 'Diwali' });
  expect(day('07')).toMatchObject({ state: 'missing', holiday: 'Exam' });
  const now = (await as(A.teacher).get(`/attendance/calendar?sectionId=${A.s1.id}&month=${today().slice(0, 7)}`)).body.data.days;
  expect(now.find((d) => d.date === today()).state).toBe('today');
  expect((await as(A.teacher).get(`/attendance/calendar?sectionId=${A.s1.id}&month=${addDays(today(), -120).slice(0, 7)}`)).body.data.days[0].state).toBe(
    'outside',
  );
  const B = await makeSchool('B');
  expect((await get(A.s1.id, B.teacher)).status).toBe(404);
  expect((await as(A.teacher).get(`/attendance/calendar?sectionId=${A.s1.id}&month=2026-13`)).status).toBe(400);
});

test('forgotten days of the last week are named for the teacher and the office', async () => {
  await A.school.update({ weeklyOffs: [] });
  await m.Holiday.create({ schoolId: A.school.id, date: addDays(today(), -2), name: 'Holi', type: 'holiday' });
  const missed = async (path, who) => (await as(who).get(path)).body.data.sections.find((s) => s.id === A.s1.id).missed;
  expect(await missed('/today', A.teacher)).toEqual([]);
  await taken([20, 3, 0], [4, 3, 0], [3, 3, 0]);
  const days = [7, 6, 5, 1].map((n) => addDays(today(), -n));
  expect(await missed('/today', A.teacher)).toEqual(days);
  expect(await missed('/attendance/today', A.admin)).toEqual(days);
  await A.year.update({ startDate: addDays(today(), -5) });
  expect(await missed('/today', A.teacher)).toEqual(days.slice(2));
});

test("a child's month carries the remark and class of every mark", async () => {
  await as(A.teacher)
    .put(url())
    .send({ rows: [{ ...rows[0], status: 'LATE', remark: 'Bus' }] })
    .expect(200);
  const { data } = (await as(A.teacher).get(`/students/${rows[0].studentId}/attendance?month=${today().slice(0, 7)}`)).body;
  expect(data.days.find((d) => d.date === today())).toMatchObject({ status: 'LATE', remark: 'Bus', sectionId: A.s1.id });
});

test('today summary lists pending and done sections with absentees', async () => {
  await as(A.teacher).put(url()).send({ rows });
  const res = await as(A.admin).get('/attendance/today');
  expect(res.body.data.sections.find((s) => s.id === A.s1.id).absent).toBe(1);
  expect(res.body.data.sections.find((s) => s.id === A.s2.id).submittedAt).toBeNull();
  // Whom the office asks about a class that is still missing.
  expect(res.body.data.sections.map((s) => s.teacherName)).toEqual(['Teacher A', null]);
  expect(res.body.data.absentees).toHaveLength(1);
});

test('school calendar date does not depend on server timezone', () => {
  expect(todayIn('Asia/Kolkata', new Date('2026-10-01T18:45:00Z'))).toBe('2026-10-02');
  expect(todayIn('Asia/Kolkata', new Date('2026-10-01T18:15:00Z'))).toBe('2026-10-01');
});

test('holidays are listed on the sheet', async () => {
  await as(A.admin).post('/holidays').send({ date: today(), name: 'Diwali' });
  expect((await as(A.teacher).get(url())).body.data.holiday).toMatchObject({ name: 'Diwali' });
});

describe('the register for any time', () => {
  const ExcelJS = require('exceljs');
  const file = async (path) => {
    const res = await as(A.admin)
      .get(path)
      .buffer(true)
      .parse((r, done) => {
        const parts = [];
        r.on('data', (d) => parts.push(d)).on('end', () => done(null, Buffer.concat(parts)));
      });
    expect(res.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.body);
    return { wb, name: res.headers['content-disposition'] };
  };
  const days = (from, to) => `from=${addDays(today(), from)}&to=${addDays(today(), to)}`;
  beforeEach(async () => {
    await A.school.update({ weeklyOffs: [] });
    await as(A.teacher).put(url()).send({ rows });
  });

  test('a day, a week or any dates of a class', async () => {
    const day = (await as(A.admin).get(`/attendance/register?sectionId=${A.s1.id}&${days(0, 0)}`)).body.data;
    expect(day).toMatchObject({ from: today(), to: today(), month: null });
    expect(day.days).toHaveLength(1);
    expect(day.students[1].statuses[today()]).toBe('A');
    const week = (await as(A.admin).get(`/attendance/register?sectionId=${A.s1.id}&${days(-6, 0)}`)).body.data;
    expect(week.days).toHaveLength(7);
    expect(week.students[1].totals).toMatchObject({ absent: 1 });
  });

  test('refuses dates that are missing, turned round, or longer than a year', async () => {
    for (const q of ['', `from=${today()}`, days(0, -1), days(-400, 0), 'from=2026-02-31&to=2026-03-01'])
      expect((await as(A.admin).get(`/attendance/register?sectionId=${A.s1.id}&${q}`)).status).toBe(400);
  });

  test('without a class: every class in one line, holidays left out', async () => {
    const { sections } = (await as(A.admin).get(`/attendance/register?${days(-3, 0)}`)).body.data;
    expect(sections.find((s) => s.id === A.s1.id)).toMatchObject({ name: A.s1.name, children: 3, days: 1, present: 2, absent: 1, percent: 67 });
    expect(sections.find((s) => s.id === A.s2.id)).toMatchObject({ days: 0, percent: null });
    await m.Holiday.create({ schoolId: A.school.id, date: today(), name: 'Rain', type: 'holiday' });
    const after = (await as(A.admin).get(`/attendance/register?${days(-3, 0)}`)).body.data;
    expect(after.sections.find((s) => s.id === A.s1.id)).toMatchObject({ days: 0, present: 0 });
  });

  test('Excel: one day says the word, the whole school has all classes, all children and a sheet per class', async () => {
    const day = await file(`/attendance/register?sectionId=${A.s1.id}&${days(0, 0)}&format=xlsx`);
    expect(day.name).toContain(`${today()}.xlsx`);
    expect(day.wb.worksheets[0].getColumn(4).values.slice(2)).toEqual(['Present', 'Absent', 'Present']);
    const all = await file(`/attendance/register?${days(-6, 0)}&format=xlsx`);
    expect(all.wb.worksheets.map((w) => w.name).slice(0, 3)).toEqual(['Classes', 'Children', A.s1.name]);
    expect(all.wb.getWorksheet('Children').rowCount).toBe(6);
    const long = await file(`/attendance/register?${days(-60, 0)}&format=xlsx`);
    expect(long.wb.worksheets.map((w) => w.name)).toEqual(['Classes', 'Children']);
  });

  test('files asked for at the same moment: each gets its own', async () => {
    const files = await Promise.all([0, -1, -2, -40].map((from) => file(`/attendance/register?${days(from, 0)}&format=xlsx`)));
    expect(files.map(({ name }) => name.includes(`${today()}.xlsx`))).toEqual([true, true, true, true]);
    const daysOf = ({ wb }) => (wb.worksheets[2] ? wb.worksheets[2].columnCount : null);
    expect(files.map(daysOf)).toEqual([4, 3 + 2 + 4, 3 + 3 + 4, null]);
  });

  test('another school sees nothing of it', async () => {
    const B = await makeSchool('B');
    expect((await as(B.admin).get(`/attendance/register?sectionId=${A.s1.id}&${days(0, 0)}`)).status).toBe(404);
    expect((await as(B.admin).get(`/attendance/register?${days(0, 0)}`)).body.data.sections.map((s) => s.id)).not.toContain(A.s1.id);
  });
});
