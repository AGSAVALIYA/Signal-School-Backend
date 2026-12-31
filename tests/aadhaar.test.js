const ExcelJS = require('exceljs');
const { as, reset, close, makeSchool, makeUser, m } = require('./helpers');
const { isAadhaar, columnsOf } = require('../src/utils/aadhaar');

// Made-up numbers whose last digit is right.
const N1 = '234123412346';
const N2 = '999941057058';
let A;
let id;
beforeEach(async () => {
  await reset();
  A = await makeSchool('A');
  A.clerk = await makeUser(A.org, A.school, 'clerk', 'Clerk');
  const sent = { name: 'Asha', classSectionId: A.s1.id, aadhaar: '2341 2341 2346' };
  id = (await as(A.clerk).post('/students').send(sent).expect(201)).body.data.id;
});
afterAll(close);

const read = (who, child = id) => as(who).get(`/students/${child}/aadhaar`);
const patch = (body, who = A.clerk) => as(who).patch(`/students/${id}`).send(body);
const row = () => m.Student.findByPk(id, { raw: true });

test('the last digit checks the others', () => {
  expect([N1, N2, '2341-2341-2346'].every(isAadhaar)).toBe(true);
  for (const wrong of ['234123412345', '243123412346', '134123412346', '23412341234', '2341234123461', 'abcd', '']) expect(isAadhaar(wrong)).toBe(false);
});

test('the whole number is kept encrypted, and read by the office only', async () => {
  const shown = (await as(A.clerk).get(`/students/${id}`)).body.data;
  expect(shown).toMatchObject({ aadhaarLast4: '2346', hasAadhaar: true });
  const res = await read(A.clerk).expect(200);
  expect(res.body.data).toEqual({ aadhaar: N1 });
  expect(res.headers['cache-control']).toContain('no-store');
  await read(A.teacher).expect(403);
  // Nowhere in the database, nor in an answer about the child or the log of changes.
  await patch({ aadhaar: N2 }).expect(200);
  const [[{ all }]] = await m.sequelize.query(
    `SELECT concat((SELECT json_agg(s) FROM students s), (SELECT json_agg(a) FROM audit_logs a), (SELECT json_agg(k) FROM request_keys k)) AS all`,
  );
  for (const n of [N1, N2]) expect(all + JSON.stringify(shown)).not.toContain(n);
  expect(JSON.stringify(shown)).not.toMatch(/Encrypted|Lookup/);
  const logs = await m.AuditLog.findAll({ where: { entityId: id }, raw: true });
  expect(JSON.stringify(logs)).not.toMatch(/Encrypted|Lookup/i);
  expect(logs.map((l) => l.action)).toEqual(expect.arrayContaining(['student.aadhaar', 'student.update']));
  expect(logs.find((l) => l.action === 'student.update').after).toEqual({ aadhaarLast4: '7058' });
});

test('a teacher enters it for their own class, and reads it when the trust allows that', async () => {
  await patch({ aadhaar: N2 }, A.teacher).expect(200);
  await read(A.teacher).expect(403);
  const { roles } = (await as(A.owner).get('/roles')).body.data;
  const permissions = [...roles.find((r) => r.role === 'teacher').permissions, 'students.aadhaar'];
  await as(A.owner).put('/roles/teacher').send({ permissions }).expect(200);
  expect((await read(A.teacher).expect(200)).body.data.aadhaar).toBe(N2);
  await read(A.teacher2).expect(403); // another class
});

test('another school does not find it', async () => {
  const B = await makeSchool('B');
  await read(B.owner).expect(404);
  // The same child may go to a school of another trust.
  await as(B.owner).post('/students').send({ name: 'Asha', classSectionId: B.s1.id, aadhaar: N1 }).expect(201);
});

test('a typing mistake and a number that another child has are refused, before anything is saved', async () => {
  const wrong = await patch({ aadhaar: '234123412345', name: 'Other' }).expect(400);
  expect(wrong.body.error.fields).toEqual({ aadhaar: 'AADHAAR' });
  const twice = await as(A.clerk).post('/students').send({ name: 'Second', classSectionId: A.s1.id, aadhaar: N1 }).expect(409);
  expect(twice.body.error).toMatchObject({ code: 'AADHAAR_TAKEN', params: { name: 'Asha' }, fields: { aadhaar: 'DUPLICATE' } });
  expect(await m.Student.count({ where: { name: ['Second', 'Other'] } })).toBe(0);
  await patch({ aadhaar: N1 }).expect(200); // their own
});

test('it stays when other things change, and goes when it is taken away', async () => {
  await patch({ name: 'Asha P' }).expect(200);
  await patch({ name: 'Asha P', aadhaarLast4: '2346' }).expect(200); // as phones with yesterday's web app send it
  expect((await read(A.clerk)).body.data.aadhaar).toBe(N1);
  await patch({ aadhaar: '' }).expect(200);
  expect(await row()).toMatchObject({ aadhaarLast4: null, aadhaarEncrypted: null, aadhaarLookup: null });
  await read(A.clerk).expect(404);
});

test('yesterday’s web app still saves the last 4 digits; other ones than those of the whole number replace it', async () => {
  await patch({ aadhaarLast4: '1111' }).expect(200);
  expect(await row()).toMatchObject({ aadhaarLast4: '1111', aadhaarEncrypted: null });
  const old = (await as(A.clerk).post('/students').send({ name: 'Old', classSectionId: A.s1.id, aadhaarLast4: '4321' }).expect(201)).body.data;
  expect(old).toMatchObject({ aadhaarLast4: '4321', hasAadhaar: false });
});

test('with another key of the server it says so, and the last 4 digits are still there', async () => {
  const { aadhaarEncrypted } = columnsOf(A.school.id, N1);
  const bytes = Buffer.from(aadhaarEncrypted.slice(3), 'base64');
  bytes[bytes.length - 1] ^= 1;
  await m.Student.update({ aadhaarEncrypted: `v1.${bytes.toString('base64')}` }, { where: { id } });
  expect((await read(A.clerk).expect(409)).body.error.code).toBe('AADHAAR_UNREADABLE');
  expect((await as(A.clerk).get(`/students/${id}`).expect(200)).body.data.aadhaarLast4).toBe('2346');
  await patch({ aadhaar: N1 }).expect(200);
  await read(A.clerk).expect(200);
});

test('from an Excel file: checked row by row, then saved like one typed by hand', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Students');
  ws.addRow(['name', 'class', 'Aadhaar']);
  // As a number too, which Excel makes of it.
  [
    ['Good', Number(N2)],
    ['Wrong', '234123412345'],
    ['Known', N1],
    ['Again', '9999 4105 7058'],
    ['Without', ''],
  ].forEach(([n, a]) => ws.addRow([n, A.s1.name, a]));
  const file = Buffer.from(await wb.xlsx.writeBuffer());
  const { rows } = (await as(A.clerk).post('/students-import/preview').attach('file', file, 'a.xlsx').expect(200)).body.data;
  expect(rows.map((r) => r.errors.aadhaar)).toEqual([undefined, 'AADHAAR', undefined, 'DUPLICATE', undefined].map((e, i) => (i === 2 ? 'DUPLICATE' : e)));
  const good = rows.filter((r) => !Object.keys(r.errors).length).map((r) => r.data);
  await as(A.clerk).post('/students-import').send({ rows: good }).expect(201);
  const child = await m.Student.findOne({ where: { name: 'Good' } });
  expect((await read(A.clerk, child.id)).body.data.aadhaar).toBe(N2);
  const again = { name: 'X', classSectionId: A.s1.id, aadhaar: N2 };
  await as(A.clerk)
    .post('/students-import')
    .send({ rows: [again] })
    .expect(409);
  const other = [
    { ...again, aadhaar: '234567890124' },
    { ...again, name: 'Y', aadhaar: '234567890124' },
  ];
  await as(A.clerk).post('/students-import').send({ rows: other }).expect(400);
});
