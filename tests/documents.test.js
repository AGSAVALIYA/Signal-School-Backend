const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');
const { as, reset, close, makeSchool, makeUser, m } = require('./helpers');
const storage = require('../src/utils/storage');

let A;
let photo;
let id;
const PDF = Buffer.from('%PDF-1.4 made up');
beforeAll(async () => {
  photo = await sharp({ create: { width: 900, height: 600, channels: 3, background: '#8ac' } })
    .jpeg()
    .toBuffer();
});
beforeEach(async () => {
  await reset();
  A = await makeSchool('A');
  A.clerk = await makeUser(A.org, A.school, 'clerk', 'Clerk');
  id = A.students[0].student.id;
});
afterAll(close);

const send = (who, type, { file = photo, name = 'card.jpg', title, child = id } = {}) => {
  const r = as(who).post(`/students/${child}/documents`).field('type', type).attach('file', file, name);
  return title ? r.field('title', title) : r;
};
const list = async (who) => (await as(who).get(`/students/${id}/documents`).expect(200)).body.data;
const there = (key) => fs.existsSync(path.join(storage.localDir, key));

test('a paper is added, listed without a link, opened one by one and deleted with its file', async () => {
  const added = (await send(A.clerk, 'birth_certificate', { file: PDF, name: 'जन्म दाखला.pdf' }).expect(201)).body.data;
  expect(added).toMatchObject({ type: 'birth_certificate', kind: 'pdf', name: 'जन्म दाखला.pdf', canOpen: true, canDelete: true });
  const [row] = await list(A.clerk);
  expect(row).toMatchObject({ id: added.id, author: A.clerk.user.name });
  expect(JSON.stringify(row)).not.toMatch(/url|key/i);
  const open = await as(A.clerk).get(`/documents/${added.id}`).expect(200);
  expect(open.body.data.url).toContain('/files/documents/');
  expect(open.headers['cache-control']).toContain('no-store');
  const { key } = await m.StudentDocument.findByPk(added.id);
  expect(there(key)).toBe(true);
  await as(A.clerk).delete(`/documents/${added.id}`).expect(204);
  expect(there(key)).toBe(false);
  expect(await list(A.clerk)).toEqual([]);
  const actions = (await m.AuditLog.findAll({ where: { entityId: id }, raw: true })).map((a) => a.action);
  expect(actions).toEqual(expect.arrayContaining(['student.add_document', 'student.open_document', 'student.delete_document']));
});

test('a teacher adds papers for their own class; an Aadhaar card is opened only by those who may see the number', async () => {
  const card = (await send(A.teacher, 'aadhaar').expect(201)).body.data;
  const paper = (await send(A.teacher, 'ration_card').expect(201)).body.data;
  expect([card.canOpen, paper.canOpen]).toEqual([false, true]);
  await as(A.teacher).get(`/documents/${card.id}`).expect(403);
  await as(A.teacher).get(`/documents/${paper.id}`).expect(200);
  await as(A.clerk).get(`/documents/${card.id}`).expect(200);
  // Another class: they see that there is something, no more.
  expect((await list(A.teacher2)).map((d) => [d.canOpen, d.canDelete])).toEqual([
    [false, false],
    [false, false],
  ]);
  await as(A.teacher2).get(`/documents/${paper.id}`).expect(403);
  await as(A.teacher2).delete(`/documents/${paper.id}`).expect(403);
  await send(A.teacher2, 'ration_card').expect(403);
  // A wrong photo is taken back by who added it; what the office added stays.
  await as(A.teacher).delete(`/documents/${card.id}`).expect(204);
  const office = (await send(A.clerk, 'bank_passbook')).body.data;
  await as(A.teacher).delete(`/documents/${office.id}`).expect(403);
});

test('another school finds nothing', async () => {
  const B = await makeSchool('B');
  const { id: doc } = (await send(A.clerk, 'ration_card')).body.data;
  await as(B.owner).get(`/students/${id}/documents`).expect(404);
  await as(B.owner).get(`/documents/${doc}`).expect(404);
  await as(B.owner).delete(`/documents/${doc}`).expect(404);
  await send(B.owner, 'ration_card').expect(404);
});

test('refused: an unknown type, another paper without a title, something that is no paper, more than 30', async () => {
  await send(A.clerk, 'passport').expect(400);
  expect((await send(A.clerk, 'other').expect(400)).body.error.fields).toEqual({ title: 'REQUIRED' });
  expect((await send(A.clerk, 'other', { title: 'Hostel letter' }).expect(201)).body.data.title).toBe('Hostel letter');
  await send(A.clerk, 'ration_card', { file: Buffer.from('hello'), name: 'x.txt' }).expect(400);
  await send(A.clerk, 'ration_card', { file: Buffer.from('no picture') }).expect(400);
  await m.StudentDocument.bulkCreate(
    Array.from({ length: 29 }, (_, i) => ({ schoolId: A.school.id, studentId: id, type: 'other', kind: 'pdf', name: 'x', key: `k${i}` })),
  );
  expect((await send(A.clerk, 'ration_card').expect(400)).body.error.code).toBe('TOO_MANY_FILES');
});
