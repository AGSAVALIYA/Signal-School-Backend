const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');
const { api, as, reset, close, makeSchool, makeUser, m } = require('./helpers');
const storage = require('../src/utils/storage');

let A; // a trust with two schools
let A2;
let B; // another trust
const teacher2 = () => ({ ...A2.teacher });

const picture = (width, height, color = '#eef') =>
  sharp({ create: { width, height, channels: 3, background: color } })
    .png()
    .toBuffer();
const upload = async (who, id, n, size = [1000, 1400]) =>
  as(who)
    .put(`/books/${id}/pages/${n}`)
    .attach('page', await picture(...size), { filename: 'page.png', contentType: 'image/png' });
const binary = (r) =>
  r.buffer().parse((res, done) => {
    const parts = [];
    res.on('data', (d) => parts.push(d)).on('end', () => done(null, Buffer.concat(parts)));
  });
const makeBook = async (who, fields = {}, { ready = true } = {}) => {
  const { body } = await as(who)
    .post('/books')
    .send({ title: 'Reader', pageCount: 1, ...fields });
  if (ready) {
    for (let n = 1; n <= body.data.pageCount; n += 1) await upload(who, body.data.id, n);
    await as(who).patch(`/books/${body.data.id}`).send({ ready: true });
  }
  return body.data;
};
const titles = async (who, query = '') => (await as(who).get(`/books${query}`)).body.data.map((b) => b.title);
const files = (folder) => {
  const dir = path.join(storage.localDir, 'books', folder);
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
};

beforeAll(async () => {
  await reset();
  A = await makeSchool('A');
  B = await makeSchool('B');
  const school = await m.School.create({ organizationId: A.org.id, name: 'School A2' });
  A2 = { school, teacher: await makeUser(A.org, school, 'teacher', 'Teacher A2'), admin: await makeUser(A.org, school, 'admin', 'Admin A2') };
});
afterAll(close);

test('a book comes page by page, in three sizes, and is there for everybody when it is complete', async () => {
  const made = await as(A.admin)
    .post('/books')
    .send({ title: ' बालभारती १ ', pageCount: 2, levels: ['Std 1', 'std  1'] });
  expect(made.status).toBe(201);
  const { id } = made.body.data;
  expect(made.body.data).toEqual({
    id,
    title: 'बालभारती १',
    levels: ['std  1'],
    forAll: false,
    pageCount: 2,
    ratio: null,
    bytes: { s: 0, m: 0, l: 0 },
    contents: [],
    frontPages: 0,
    ready: false,
    mayEdit: true,
    missing: [1, 2],
  });
  expect((await upload(A.admin, id, 2)).status).toBe(204);
  const early = await as(A.admin).patch(`/books/${id}`).send({ ready: true });
  expect([early.status, early.body.error.code, early.body.error.params]).toEqual([409, 'BOOK_INCOMPLETE', { missing: [1] }]);

  // Until then only those who can go on with it see it.
  expect((await as(A.teacher).get(`/books/${id}`)).status).toBe(404);
  expect((await as(A.teacher).get(`/books/${id}/pages/2`)).status).toBe(404);
  expect((await as(A.admin).get(`/books/${id}/pages/2`)).status).toBe(200);
  expect((await as(A.admin).get(`/books/${id}/pages/1`)).status).toBe(404);
  expect(await titles(A.teacher)).toEqual([]);

  expect((await upload(A.admin, id, 1, [2000, 2600])).status).toBe(204);
  expect((await upload(A.admin, id, 3)).status).toBe(404);
  expect((await as(A.admin).patch(`/books/${id}`).send({ ready: true })).body.data.ready).toBe(true);

  const book = (await as(A.teacher).get(`/books/${id}`)).body.data;
  expect(book).toMatchObject({ ready: true, mayEdit: false, ratio: expect.closeTo(1.3, 2) });
  expect(book.missing).toBeUndefined();
  const total = { s: 0, m: 0, l: 0 };
  for (const [n, size, width] of [
    [1, 's', 240],
    [1, 'm', 900],
    [1, 'l', 1600],
    [2, 's', 240],
    [2, 'm', 900],
    [2, 'l', 1000], // never enlarged
  ]) {
    const res = await binary(as(A.teacher).get(`/books/${id}/pages/${n}?size=${size}`));
    expect(res.headers['content-type']).toBe('image/webp');
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect((await sharp(res.body).metadata()).width).toBe(width);
    total[size] += res.body.length;
  }
  expect(book.bytes).toEqual(total);

  // The same page once more is no other page.
  await upload(A.admin, id, 2);
  expect((await as(A.teacher).get(`/books/${id}`)).body.data.bytes).toEqual(total);

  const { folder } = await m.Book.findByPk(id);
  expect(files(folder)).toHaveLength(6);
  expect((await as(A.admin).delete(`/books/${id}`)).status).toBe(204);
  expect(files(folder)).toEqual([]);
  expect((await as(A.admin).get(`/books/${id}`)).status).toBe(404);
});

test('many pages at the same moment are all counted', async () => {
  const { id } = await makeBook(A.admin, { pageCount: 12 }, { ready: false });
  const buffer = await picture(300, 400);
  const sent = await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      as(A.admin)
        .put(`/books/${id}/pages/${i + 1}`)
        .attach('page', buffer, { filename: 'p.png', contentType: 'image/png' }),
    ),
  );
  expect(sent.map((r) => r.status)).toEqual(Array(12).fill(204));
  expect((await as(A.admin).patch(`/books/${id}`).send({ ready: true })).status).toBe(200);
  await as(A.admin).delete(`/books/${id}`);
});

test('a class sees the books of its level and those of every class', async () => {
  const made = [];
  made.push(await makeBook(A.owner, { title: 'One', levels: [' std 1'], forAll: true }));
  made.push(await makeBook(A.admin, { title: 'Two', levels: ['Std 2'] }));
  made.push(await makeBook(A.admin, { title: 'Everybody' }));
  expect(await titles(A.teacher)).toEqual(['One', 'Two', 'Everybody']);
  expect(await titles(A.teacher, `?sectionId=${A.s1.id}`)).toEqual(['One', 'Everybody']);
  expect(await titles(A.teacher, `?sectionId=${A.s2.id}`)).toEqual(['Two', 'Everybody']);
  expect((await as(A.teacher).get(`/books?sectionId=${B.s1.id}`)).status).toBe(404);
  for (const { id } of made) await as(A.owner).delete(`/books/${id}`);
});

test('a book belongs to one school, or to all schools of the trust', async () => {
  const own = await makeBook(A.admin, { title: 'Own' });
  const all = await makeBook(A.owner, { title: 'All', forAll: true });
  expect(await titles(teacher2())).toEqual(['All']);
  expect(await titles(B.owner)).toEqual([]);
  for (const [who, book] of [
    [A2.admin, own],
    [B.owner, own],
    [B.owner, all],
  ]) {
    for (const url of [`/books/${book.id}`, `/books/${book.id}/pages/1`]) expect((await as(who).get(url)).status).toBe(404);
    expect((await as(who).patch(`/books/${book.id}`).send({ title: 'x' })).status).toBe(404);
    expect((await upload(who, book.id, 1)).status).toBe(404);
    expect((await as(who).delete(`/books/${book.id}`)).status).toBe(404);
  }
  expect((await binary(as(teacher2()).get(`/books/${all.id}/pages/1?size=s`))).status).toBe(200);

  // What all schools read, only the owner changes.
  expect((await as(A.admin).get(`/books/${all.id}`)).body.data.mayEdit).toBe(false);
  expect((await as(A.admin).patch(`/books/${all.id}`).send({ title: 'x' })).status).toBe(403);
  expect((await as(A.admin).delete(`/books/${all.id}`)).status).toBe(403);
  expect((await upload(A.admin, all.id, 1)).status).toBe(403);
  expect((await as(A.admin).post('/books').send({ title: 'x', pageCount: 1, forAll: true })).status).toBe(403);
  expect((await as(A.admin).patch(`/books/${own.id}`).send({ forAll: true })).status).toBe(403);
  const shared = await as(A.owner).patch(`/books/${own.id}`).send({ forAll: true, title: 'Ours' });
  expect(shared.body.data).toMatchObject({ forAll: true, title: 'Ours' });
  expect(await titles(teacher2())).toEqual(['Ours', 'All']);
  await as(A.owner).patch(`/books/${own.id}`).send({ forAll: false });
  expect(await titles(teacher2())).toEqual(['All']);
  for (const { id } of [own, all]) await as(A.owner).delete(`/books/${id}`);
});

test('teachers and the office read only, and a file must be a picture', async () => {
  const book = await makeBook(A.admin);
  for (const send of [
    () => as(A.teacher).post('/books').send({ title: 'x', pageCount: 1 }),
    () => as(A.teacher).patch(`/books/${book.id}`).send({ title: 'x' }),
    () => as(A.teacher).delete(`/books/${book.id}`),
    () => upload(A.teacher, book.id, 1),
  ])
    expect((await send()).status).toBe(403);
  const text = await as(A.admin).put(`/books/${book.id}/pages/1`).attach('page', Buffer.from('hello'), { filename: 'p.png', contentType: 'image/png' });
  expect([text.status, text.body.error.code]).toEqual([400, 'FILE_TYPE']);
  expect((await as(A.admin).put(`/books/${book.id}/pages/1`)).status).toBe(400);
  for (const wrong of [{ pageCount: 0 }, { pageCount: 501 }, { title: ' ' }, { levels: [''] }])
    expect(
      (
        await as(A.admin)
          .post('/books')
          .send({ title: 'x', pageCount: 1, ...wrong })
      ).status,
    ).toBe(400);
  expect((await as(A.admin).get(`/books/${book.id}/pages/1?size=xl`)).status).toBe(400);
  expect((await api().get(`/api/v1/books/${book.id}/pages/1`)).status).toBe(401);
  await as(A.admin).delete(`/books/${book.id}`);
});

test('the contents lead from a topic of the plan to its page', async () => {
  const lines = [
    { page: 3, title: 'Shapes', month: null, topics: [] },
    { page: 1, title: ' Counting ', month: 6, subjects: ['Maths'], topics: ['Numbers up to 100', 'Before, after'] },
  ];
  const sorted = [
    { page: 1, title: 'Counting', month: 6, subjects: ['Maths'], topics: ['Numbers up to 100', 'Before, after'] },
    { page: 3, title: 'Shapes' },
  ];
  const book = await makeBook(A.admin, { pageCount: 3, contents: lines, frontPages: 2 });
  expect(book).toMatchObject({ contents: sorted, frontPages: 2 });
  expect((await as(A.teacher).get('/books')).body.data[0].contents).toEqual(sorted);
  const change = (body) => as(A.admin).patch(`/books/${book.id}`).send(body);
  const line = { page: 1, title: 'x' };
  for (const wrong of [
    [{ ...line, page: 4 }],
    [{ ...line, page: 0 }],
    [{ ...line, title: '' }],
    [{ ...line, month: 13 }],
    [{ ...line, subjects: Array(31).fill('x') }],
    [{ ...line, topics: ['x'.repeat(501)] }],
    [{ ...line, topics: Array(61).fill('x') }],
    Array(1001).fill(line),
  ])
    expect((await change({ contents: wrong })).status).toBe(400);
  expect((await change({ frontPages: 3 })).body.error.fields).toEqual({ frontPages: 'BEYOND_LAST_PAGE' });
  expect((await change({ frontPages: -1 })).status).toBe(400);
  const early = await as(A.admin).post('/books').send({ title: 'x', pageCount: 1, contents: lines });
  expect([early.status, early.body.error.fields]).toEqual([400, { contents: 'BEYOND_LAST_PAGE' }]);
  expect((await as(A.teacher).get(`/books/${book.id}`)).body.data).toMatchObject({ contents: sorted, frontPages: 2, ratio: expect.closeTo(1.4, 2) });
  expect((await change({ contents: [line], frontPages: 0 })).body.data).toMatchObject({ contents: [line], frontPages: 0 });
  expect((await change({ contents: [] })).body.data.contents).toEqual([]);
  await as(A.admin).delete(`/books/${book.id}`);
});

test('a repeated save makes one book, and the log knows it', async () => {
  const send = () => as(A.admin).post('/books').set('Idempotency-Key', 'book-0001').send({ title: 'Once', pageCount: 3 });
  const [first, second] = [await send(), await send()];
  expect(second.body.data.id).toBe(first.body.data.id);
  await as(A.admin).delete(`/books/${first.body.data.id}`);
  const log = (await as(A.owner).get('/audit?areas=book')).body.data.filter((r) => r.entityId === first.body.data.id);
  expect(log.map((r) => [r.action, r.summary])).toEqual([
    ['book.delete', 'Once'],
    ['book.create', 'Once'],
  ]);
});
