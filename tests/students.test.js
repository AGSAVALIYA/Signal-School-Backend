const ExcelJS = require('exceljs');
const { api, as, reset, close, makeSchool, makeUser, today, m } = require('./helpers');

let A;
beforeEach(async () => {
  await reset();
  A = await makeSchool('A');
});
afterAll(close);

test('creates a student with essentials only and an automatic GR number', async () => {
  const res = await as(A.teacher).post('/students').send({ name: 'Kavya', classSectionId: A.s1.id, guardianPhone: '9876543210' });
  expect(res.status).toBe(201);
  expect(res.body.data).toMatchObject({ grNumber: 'A-6', enrollment: { classSectionId: A.s1.id } });
});

test('the relation of the guardian is one of a fixed list, readable in every language', async () => {
  const child = { name: 'Relation', classSectionId: A.s1.id };
  const ok = await as(A.admin)
    .post('/students')
    .send({ ...child, guardianRelation: 'father' });
  expect(ok.body.data.guardianRelation).toBe('father');
  const typed = await as(A.admin)
    .post('/students')
    .send({ ...child, guardianRelation: 'Papa' });
  expect(typed.status).toBe(400);
  expect(typed.body.error.fields.guardianRelation).toBeDefined();
  // The other tests count the children of this class.
  await m.Enrollment.destroy({ where: { studentId: ok.body.data.id } });
  await m.Student.destroy({ where: { id: ok.body.data.id } });
});

test('parallel admissions never share a GR number', async () => {
  const results = await Promise.all(
    [1, 2, 3, 4, 5].map((i) =>
      as(A.admin)
        .post('/students')
        .send({ name: `Kid ${i}`, classSectionId: A.s1.id }),
    ),
  );
  const grs = results.map((r) => r.body.data.grNumber);
  expect(new Set(grs).size).toBe(5);
});

test('duplicate manual GR is refused with the owner name', async () => {
  const res = await as(A.admin).post('/students').send({ name: 'X', classSectionId: A.s1.id, grNumber: 'A-1' });
  expect(res.status).toBe(409);
  expect(res.body.error).toMatchObject({ code: 'GR_DUPLICATE', params: { gr: 'A-1' } });
});

test('unknown DOB with approximate age is accepted and age is derived', async () => {
  const year = new Date().getUTCFullYear();
  const res = await as(A.admin)
    .post('/students')
    .send({ name: 'Y', classSectionId: A.s1.id, dobIsApproximate: true, estimatedBirthYear: year - 8 });
  expect(res.body.data.age).toBe(8);
});

test('the office (clerk) admits and updates children in any class, but cannot take attendance', async () => {
  const clerk = await makeUser(A.org, A.school, 'clerk', 'Office A');
  const res = await as(clerk).post('/students').send({ name: 'Naina', classSectionId: A.s2.id });
  expect(res.status).toBe(201);
  expect((await as(clerk).patch(`/students/${res.body.data.id}`).send({ guardianPhone: '9876500000' })).status).toBe(200);
  const png = await require('sharp')({ create: { width: 300, height: 300, channels: 3, background: '#888' } })
    .png()
    .toBuffer();
  const photo = await as(clerk).post(`/students/${res.body.data.id}/photo`).attach('photo', png, { filename: 'p.png', contentType: 'image/png' });
  expect(photo.status).toBe(200);
  expect((await as(clerk).put(`/attendance/sections/${A.s2.id}/${today()}`).send({ rows: [] })).status).toBe(403);
});

test('teacher cannot add to an unassigned section', async () => {
  expect((await as(A.teacher).post('/students').send({ name: 'Z', classSectionId: A.s2.id })).status).toBe(403);
});

test('list shows not-marked today status and filters by exact section', async () => {
  const res = await as(A.admin).get(`/students?sectionId=${A.s1.id}`);
  expect(res.body.meta.total).toBe(3);
  expect(res.body.data.every((s) => s.todayStatus === null)).toBe(true);
});

test('leave and re-admit keep history instead of deleting', async () => {
  const id = A.students[0].student.id;
  expect((await as(A.admin).post(`/students/${id}/leave`).send({ date: today(), reason: 'migrated' })).status).toBe(200);
  expect((await as(A.admin).get('/students')).body.meta.total).toBe(4);
  expect((await as(A.admin).get('/students?status=left&allYears=true')).body.meta.total).toBe(1);
  expect((await as(A.admin).post(`/students/${id}/readmit`).send({ classSectionId: A.s2.id })).status).toBe(200);
  const hist = await as(A.admin).get(`/students/${id}/history`);
  expect(hist.body.data[0]).toMatchObject({ sectionName: 'Std 2 A', status: 'active' });
});

test('teacher edits a student of own class; profile update is audited', async () => {
  const id = A.students[0].student.id;
  const res = await as(A.teacher).patch(`/students/${id}`).send({ guardianName: 'Mother', rollNumber: 9 });
  expect(res.status).toBe(200);
  expect(res.body.data).toMatchObject({ guardianName: 'Mother', enrollment: { rollNumber: 9 } });
  expect(await m.AuditLog.count({ where: { action: 'student.update' } })).toBe(1);
});

test('import preview flags bad rows and import assigns unique GR numbers', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('S');
  ws.addRow(['name*', 'class*', 'gender', 'date_of_birth', 'approx_age', 'gr_number']);
  ws.addRow(['Row One', 'Std 1 A', 'Girl', '15/06/2018', '', '']);
  ws.addRow(['Row Two', 'std 1 a', 'M', '', '7', '']);
  ws.addRow(['', 'Std 9', 'X', '31/31/2020', '', 'A-1']);
  const buf = Buffer.from(await wb.xlsx.writeBuffer());
  const prev = await as(A.admin)
    .post('/students-import/preview')
    .attach('file', buf, { filename: 's.xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  expect(prev.status).toBe(200);
  expect(prev.body.data).toMatchObject({ total: 3, valid: 2 });
  expect(prev.body.data.rows[2].errors).toMatchObject({
    name: 'REQUIRED',
    class: 'UNKNOWN_CLASS',
    gender: 'INVALID',
    date_of_birth: 'INVALID_DATE',
    gr_number: 'DUPLICATE',
  });
  const rows = prev.body.data.rows.filter((r) => !Object.keys(r.errors).length).map(({ data: { className: _c, ...d } }) => d);
  const res = await as(A.admin).post('/students-import').send({ rows });
  expect(res.body.data.created).toBe(2);
  const grs = (await m.Student.findAll({ where: { name: ['Row One', 'Row Two'] } })).map((s) => s.grNumber);
  expect(new Set(grs).size).toBe(2);
});

test('import accepts a sheet sent as a generic file type, and refuses files that are not sheets', async () => {
  const wb = new ExcelJS.Workbook();
  wb.addWorksheet('S').addRow(['name*', 'class*']);
  wb.getWorksheet('S').addRow(['Row One', 'Std 1 A']);
  const buf = Buffer.from(await wb.xlsx.writeBuffer());
  const generic = await as(A.admin)
    .post('/students-import/preview')
    .attach('file', buf, { filename: 'from-whatsapp.xlsx', contentType: 'application/octet-stream' });
  expect(generic.body.data).toMatchObject({ total: 1, valid: 1 });
  const pdf = await as(A.admin).post('/students-import/preview').attach('file', Buffer.from('%PDF-1.4'), { filename: 'a.pdf', contentType: 'application/pdf' });
  expect(pdf.body.error.code).toBe('FILE_TYPE');
  const renamed = await as(A.admin)
    .post('/students-import/preview')
    .attach('file', Buffer.from('not a zip'), { filename: 'a.xlsx', contentType: 'application/octet-stream' });
  expect(renamed.status).toBe(400);
  expect(renamed.body.error.code).toBe('FILE_TYPE');
});

test('import enrolls every child and refuses duplicate GR numbers without saving anything', async () => {
  const row = (name, extra = {}) => ({ name, classSectionId: A.s2.id, ...extra });
  const dupInFile = await as(A.admin)
    .post('/students-import')
    .send({ rows: [row('P', { grNumber: 'X-1' }), row('Q', { grNumber: 'X-1' })] });
  expect(dupInFile.status).toBe(409);
  expect(dupInFile.body.error).toMatchObject({ code: 'GR_DUPLICATE', params: { gr: 'X-1' } });
  const taken = await as(A.admin)
    .post('/students-import')
    .send({ rows: [row('P'), row('Q', { grNumber: 'A-2' })] });
  expect(taken.body.error).toMatchObject({ code: 'GR_DUPLICATE', params: { gr: 'A-2', name: 'Bala A' } });
  expect(await m.Student.count()).toBe(5);

  const rows = Array.from({ length: 30 }, (_, i) => row(`Kid ${i}`, { rollNumber: i + 1, ...(i === 0 ? { grNumber: 'OLD-7' } : {}) }));
  const res = await as(A.admin).post('/students-import').send({ rows });
  expect(res.body.data.created).toBe(30);
  const kids = await m.Student.findAll({ where: { name: rows.map((r) => r.name) }, include: [m.Enrollment] });
  expect(kids.every((k) => k.Enrollments.length === 1 && k.Enrollments[0].classSectionId === A.s2.id)).toBe(true);
  expect(kids.find((k) => k.name === 'Kid 0').grNumber).toBe('OLD-7');
  expect(kids.find((k) => k.name === 'Kid 29').Enrollments[0].rollNumber).toBe(30);
  expect(new Set(kids.map((k) => k.grNumber)).size).toBe(30);
});

test('exports an Excel file', async () => {
  const res = await as(A.admin)
    .get('/students-export')
    .buffer(true)
    .parse((r, cb) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => cb(null, Buffer.concat(chunks)));
    });
  expect(res.status).toBe(200);
  expect(res.headers['content-type']).toMatch(/spreadsheet/);
});

describe('student list', () => {
  const names = (res) => res.body.data.map((s) => s.name.split(' ')[0]);

  test('is ordered like the register: class level, class, roll number', async () => {
    await A.s1.update({ name: 'Zeta' }); // Std 1 still comes before Std 2 whatever the class is called
    await A.students[3].enrollment.update({ rollNumber: 1 });
    await A.students[4].enrollment.update({ rollNumber: 2 });
    expect(names(await as(A.admin).get('/students'))).toEqual(['Asha', 'Bala', 'Chitra', 'Dev', 'Esha']);
  });

  test('status filter applies within the year too', async () => {
    await as(A.admin).post(`/students/${A.students[0].student.id}/leave`).send({ date: today(), reason: 'migrated' });
    const left = await as(A.admin).get('/students?status=left');
    expect(left.body.meta.total).toBe(1);
    expect(left.body.data[0]).toMatchObject({ status: 'left', enrollment: { sectionName: 'Std 1 A' } });
    expect((await as(A.admin).get('/students?status=all')).body.meta.total).toBe(5);
  });

  test('search treats % and _ literally and pages report the full total', async () => {
    expect((await as(A.admin).get('/students?q=%25')).body.meta.total).toBe(0);
    expect(names(await as(A.admin).get('/students?q=sha'))).toEqual(['Asha', 'Esha']);
    const first = await as(A.admin).get('/students?pageSize=2');
    expect(first.body).toMatchObject({ meta: { total: 5 } });
    expect(first.body.data).toHaveLength(2);
    expect((await as(A.admin).get('/students?pageSize=2&page=9')).body).toMatchObject({ data: [], meta: { total: 5 } });
  });

  test("shows today's mark and the latest class across years", async () => {
    const rows = A.students.slice(0, 3).map((s) => ({ studentId: s.student.id, status: 'A' }));
    expect((await as(A.teacher).put(`/attendance/sections/${A.s1.id}/${today()}`).send({ rows })).status).toBe(200);
    const res = await as(A.admin).get(`/students?sectionId=${A.s1.id}`);
    expect(res.body.data.map((s) => s.todayStatus)).toEqual(['A', 'A', 'A']);
    const all = await as(A.admin).get('/students?allYears=true');
    expect(all.body.data[0]).toMatchObject({ todayStatus: null, enrollment: { sectionName: 'Std 1 A' } });
  });
});

test('a student photo gets a small square thumbnail for lists', async () => {
  const sharp = require('sharp');
  const png = await sharp({ create: { width: 1200, height: 900, channels: 3, background: '#3a7' } })
    .png()
    .toBuffer();
  const id = A.students[0].student.id;
  const up = await as(A.admin).post(`/students/${id}/photo`).attach('photo', png, { filename: 'p.png', contentType: 'image/png' });
  expect(up.status).toBe(200);
  const [row] = (await as(A.admin).get(`/students?sectionId=${A.s1.id}`)).body.data;
  expect(row.thumbUrl).toMatch(/\.thumb\.jpg\?/);
  expect(row.photoUrl).toBeUndefined();
  const thumb = await api().get(row.thumbUrl).buffer(true);
  expect(thumb.status).toBe(200);
  expect(await sharp(thumb.body).metadata()).toMatchObject({ format: 'jpeg', width: 160, height: 160 });
  const full = (await as(A.admin).get(`/students/${id}`)).body.data;
  expect(await sharp((await api().get(full.photoUrl).buffer(true)).body).metadata()).toMatchObject({ width: 1024 });
  // Replacing the photo removes the old photo and its thumbnail.
  await as(A.admin).post(`/students/${id}/photo`).attach('photo', png, { filename: 'p.png', contentType: 'image/png' });
  expect((await api().get(row.thumbUrl)).status).toBe(404);
  expect((await api().get(full.photoUrl)).status).toBe(404);
});

test('the list can be ordered by class, name or register number, both ways', async () => {
  await A.students[0].student.update({ name: 'Zoya', grNumber: 'A-10', guardianName: 'Sita' });
  await A.students[1].student.update({ name: 'Aman', grNumber: 'A-9' });
  const list = async (query) => (await as(A.admin).get(`/students?${query}`).expect(200)).body.data;
  const names = (await list('sort=name')).map((s) => s.name);
  expect(names[0]).toBe('Aman');
  expect(names.at(-1)).toBe('Zoya');
  expect((await list('sort=name&dir=desc'))[0]).toMatchObject({ name: 'Zoya', guardianName: 'Sita' });
  const gr = (await list('sort=gr')).map((s) => s.grNumber);
  expect(gr.indexOf('A-9')).toBe(gr.indexOf('A-10') - 1); // by size, not letter by letter
  expect(await list('sort=class')).toEqual(await list(''));
  expect((await list('allYears=true&sort=gr&dir=desc'))[0].grNumber).toBe('A-10');
  // The pages of a sorted list fit together.
  const pages = await Promise.all([1, 2, 3].map((p) => list(`sort=name&page=${p}&pageSize=2`)));
  expect(pages.flat().map((s) => s.name)).toEqual(names);
  expect((await as(A.admin).get('/students?sort=phone')).status).toBe(400);
});

test('the register number: changed by the office, refused when another child has it, a right that the trust can give', async () => {
  const clerk = await makeUser(A.org, A.school, 'clerk', 'Clerk GR');
  const [one, two] = A.students.map((x) => x.student);
  const change = (who, grNumber) => as(who).patch(`/students/${one.id}`).send({ name: one.name, grNumber });
  expect((await change(clerk, 'A-77').expect(200)).body.data.grNumber).toBe('A-77');
  for (const taken of [two.grNumber, two.grNumber.toLowerCase(), ` ${two.grNumber} `]) {
    const { error } = (await change(clerk, taken).expect(409)).body;
    expect(error).toMatchObject({ code: 'GR_DUPLICATE', params: { gr: two.grNumber, name: two.name }, fields: { grNumber: 'DUPLICATE' } });
  }
  expect((await m.Student.findByPk(one.id)).grNumber).toBe('A-77');
  // A teacher changes the rest; the same number, which older apps send along, is no change.
  await change(A.teacher, 'A-78').expect(403);
  await change(A.teacher, 'A-77').expect(200);
  const { roles } = (await as(A.owner).get('/roles')).body.data;
  const permissions = [...roles.find((r) => r.role === 'teacher').permissions, 'students.gr'];
  await as(A.owner).put('/roles/teacher').send({ permissions }).expect(200);
  await change(A.teacher, 'A-78').expect(200);
});
