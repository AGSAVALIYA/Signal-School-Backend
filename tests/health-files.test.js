// Photos and PDFs of a health check-up. Everything in these files is made up.
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');
const { api, as, reset, close, makeSchool, m } = require('./helpers');
const storage = require('../src/utils/storage');

let A;
let B;
let check;
let photo;
const pdf = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF');
const stored = (key) => fs.existsSync(path.join(storage.localDir, key));
const add = (who, id, body, name, contentType) => as(who).post(`/health/${id}/files`).attach('file', body, { filename: name, contentType });

beforeAll(async () => {
  photo = await sharp({ create: { width: 2400, height: 3000, channels: 3, background: '#eee' } })
    .jpeg()
    .toBuffer();
});
beforeEach(async () => {
  await reset();
  A = await makeSchool('A');
  B = await makeSchool('B');
  const res = await as(A.teacher).post(`/students/${A.students[0].student.id}/health`).send({ checkedOn: '2025-07-01', withFiles: true });
  expect(res.status).toBe(201);
  check = res.body.data;
});
afterAll(close);

const history = async (who = A.teacher2) => (await as(who).get(`/students/${A.students[0].student.id}/health`).expect(200)).body.data;

test('a check-up holds photos and PDFs, which everybody of the school can open', async () => {
  expect(check.files).toEqual([]);
  await add(A.teacher, check.id, photo, 'report.jpg', 'image/jpeg').expect(201);
  // From WhatsApp a PDF often comes without its type; its name can be in any script.
  await add(A.teacher, check.id, pdf, 'रक्त अहवाल.pdf', 'application/octet-stream').expect(201);
  const [{ files }] = await history();
  expect(files.map((f) => [f.kind, f.name, Boolean(f.thumbUrl)])).toEqual([
    ['photo', 'report.jpg', true],
    ['pdf', 'रक्त अहवाल.pdf', false],
  ]);
  const image = await api().get(files[0].url).expect(200);
  expect((await sharp(image.body).metadata()).height).toBe(1900); // large enough for small print
  const doc = await api().get(files[1].url).expect(200).expect('content-type', 'application/pdf');
  expect(doc.headers['x-content-type-options']).toBe('nosniff');
  await api()
    .get(files[1].url.replace(/s=[^&]+/, 's=wrong'))
    .expect(404);
});

test('something else is refused, whatever it calls itself', async () => {
  const html = Buffer.from('<script>alert(1)</script>');
  expect((await add(A.teacher, check.id, html, 'x.html', 'text/html')).body.error.code).toBe('FILE_TYPE');
  expect((await add(A.teacher, check.id, html, 'x.pdf', 'application/pdf')).body.error.code).toBe('FILE_TYPE');
  expect((await add(A.teacher, check.id, Buffer.concat([pdf, Buffer.alloc(8 * 1024 * 1024)]), 'big.pdf', 'application/pdf')).status).toBe(413);
  expect(await m.HealthFile.count()).toBe(0);
});

test('only who wrote the check-up, or a principal, adds and deletes; not another school', async () => {
  await add(A.teacher2, check.id, pdf, 'a.pdf', 'application/pdf').expect(403);
  await add(B.admin, check.id, pdf, 'a.pdf', 'application/pdf').expect(404);
  const { id } = (await add(A.admin, check.id, pdf, 'a.pdf', 'application/pdf').expect(201)).body.data;
  await as(A.teacher2).delete(`/health/files/${id}`).expect(403);
  await as(B.admin).delete(`/health/files/${id}`).expect(404);
  const { key } = await m.HealthFile.findByPk(id);
  expect(stored(key)).toBe(true);
  await as(A.teacher).delete(`/health/files/${id}`).expect(204);
  expect(stored(key)).toBe(false);
});

test('six files at most; with the check-up its files go', async () => {
  for (let i = 0; i < 6; i += 1) await add(A.teacher, check.id, pdf, `${i}.pdf`, 'application/pdf').expect(201);
  expect((await add(A.teacher, check.id, pdf, '7.pdf', 'application/pdf')).body.error.code).toBe('TOO_MANY_FILES');
  const keys = (await m.HealthFile.findAll()).map((f) => f.key);
  await as(A.teacher).delete(`/health/${check.id}`).expect(204);
  expect(keys.some(stored)).toBe(false);
  expect(await m.HealthFile.count()).toBe(0);
});

test('without files a check-up still says something', async () => {
  await as(A.teacher).post(`/students/${A.students[0].student.id}/health`).send({ checkedOn: '2025-07-01' }).expect(400);
});
