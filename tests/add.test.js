// scripts/add-to-school.js: staff and books for a server in use. Everybody and everything in these files is made up.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const sharp = require('sharp');
const { api, as, reset, close, makeSchool, m } = require('./helpers');
const { forgetAll } = require('../src/middlewares/auth');
const storage = require('../src/utils/storage');
const { run } = require('../scripts/add-to-school');

let A;
let second;
let folder;
beforeEach(async () => {
  await reset();
  A = await makeSchool('A');
  second = await m.School.create({ organizationId: A.org.id, name: 'School Two' });
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'signal-add-'));
});
afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));
afterAll(close);

const CONTENTS = [{ page: 2, title: 'Counting', month: 6, subjects: ['Maths'], topics: ['Counting'] }];
const additions = () => ({
  format: 'signal-school-additions/1',
  staff: [
    { name: 'Rekha Test', role: 'teacher', schools: ['School A'], username: 'rekha', classTeacherOf: ['Std 2'] },
    { name: 'Olga Test', role: 'owner', schools: 'all', phone: '+91 98765 00001' },
    { name: 'Gopal Test', role: 'support', schools: ['school two'] },
  ],
  books: [
    { title: 'Reader 1', folder: 'reader-1', pages: 2, levels: ['std 1'], frontPages: 1, contents: structuredClone(CONTENTS) },
    { title: 'Songs', folder: 'songs', pages: 1 },
  ],
});
async function write(data, { into = folder, pictures = true } = {}) {
  fs.mkdirSync(into, { recursive: true });
  fs.writeFileSync(path.join(into, 'additions.json'), typeof data === 'string' ? data : JSON.stringify(data));
  if (!pictures || typeof data === 'string') return;
  const page = await sharp({ create: { width: 1600, height: 2000, channels: 3, background: '#fed' } })
    .webp()
    .toBuffer();
  for (const book of data.books ?? []) {
    fs.mkdirSync(path.join(into, 'books', book.folder), { recursive: true });
    for (let n = 1; n <= book.pages; n += 1) fs.writeFileSync(path.join(into, 'books', book.folder, `${n}.webp`), page);
  }
}
const add = async (...options) => {
  const said = await run([folder, ...options]);
  forgetAll(); // the API sees it after 5 seconds
  return said;
};
const refused = async () => (await add().catch((e) => e.message)).split('\n').slice(1);
// Everything that it could touch, and the folders of the books that were stored (other tests may store some at the same time).
const { savePage } = storage;
const saving = jest.spyOn(storage, 'savePage');
const stored = () => [...new Set(saving.mock.calls.map(([name]) => name))].filter((name) => fs.existsSync(path.join(storage.localDir, 'books', name)));
const everything = async () => {
  const tables = ['users', 'user_schools', 'teacher_assignments', 'books', 'audit_logs', 'class_sections'];
  const [[row]] = await m.sequelize.query(`SELECT ${tables.map((t) => `(SELECT json_agg(x ORDER BY x.id) FROM ${t} x) AS ${t}`).join(', ')}`);
  return JSON.stringify([row, stored()]);
};
const login = (identifier, password) => api().post('/api/v1/auth/login').send({ identifier, password });

test('staff can log in at once, and books are there for the classes they are for', async () => {
  await write(additions());
  const said = await add();
  const password = (who) => said.match(new RegExp(`^  ${who} +\\S+ +(\\S+)$`, 'm'))?.[1];
  expect(said).toContain('Rekha Test, teacher: in School A; class teacher of Std 2 A');
  expect(said).toContain('Reader 1: 2 pages, std 1, contents with 1 lines');
  expect(password('Gopal Test')).toBeUndefined();

  const rekha = (await login('rekha', password('Rekha Test'))).body.data;
  expect(rekha.user).toMatchObject({ mustChangePassword: true, schools: [{ name: 'School A', role: 'teacher', isDefault: true }] });
  const owner = (await login('9876500001', password('Olga Test'))).body.data;
  expect(owner.user.schools.map((s) => `${s.name} ${s.role}`).sort()).toEqual(['School A owner', 'School Two owner']);
  const teacher = as({ token: rekha.accessToken });
  const own = (await teacher.get('/sections')).body.data.find((s) => s.id === A.s2.id);
  expect(own.classTeacher.name).toBe('Rekha Test');

  const books = (await teacher.get('/books')).body.data;
  expect(books).toEqual([
    expect.objectContaining({ title: 'Reader 1', levels: ['std 1'], forAll: true, pageCount: 2, ratio: 1.25, ready: true, frontPages: 1, contents: CONTENTS }),
    expect.objectContaining({ title: 'Songs', levels: [], contents: [], frontPages: 0 }),
  ]);
  expect((await teacher.get(`/books?sectionId=${A.s2.id}`)).body.data.map((b) => b.title)).toEqual(['Songs']);
  const page = await teacher.get(`/books/${books[0].id}/pages/2?size=l`);
  // A picture that is as it should be is not packed a second time.
  expect(Number(page.headers['content-length'])).toBe(fs.statSync(path.join(folder, 'books/reader-1/2.webp')).size);
  const log = (await as({ token: owner.accessToken, schoolId: A.school.id }).get('/audit')).body.data;
  expect(log.map((r) => `${r.action} ${r.summary}`)).toEqual(expect.arrayContaining(['user.create Rekha Test', 'book.create Songs']));
});

test('a second time adds nothing, and what is there stays as it is', async () => {
  await write(additions());
  await add();
  const before = await everything();
  const again = await add();
  expect(again).toContain('Rekha Test, teacher, is there already');
  expect(again).toContain('Songs is there already');
  expect(again).not.toContain('New logins');
  expect(await everything()).toBe(before);

  // Known only by the name; a class keeps its teacher; nobody gets another role, and a book keeps its contents.
  const data = additions();
  data.staff = [
    { name: 'teacher  a', role: 'admin', schools: ['School A'], username: 'teacher.a' },
    { name: 'Asha Test', role: 'teacher', schools: ['School A'], username: 'asha', classTeacherOf: ['Std 1 A'] },
  ];
  data.books = [{ title: 'READER 1', folder: 'reader-1', pages: 1 }];
  await write(data);
  fs.rmSync(path.join(folder, 'books/reader-1/2.webp'));
  const said = await add();
  expect(said).toContain('teacher  a, admin, is there already');
  expect(said).toContain('Asha Test, teacher: in School A; Std 1 A keeps its class teacher, Teacher A');
  expect((await m.UserSchool.findOne({ where: { userId: A.teacher.user.id } })).role).toBe('teacher');
  expect((await m.Book.findOne({ where: { title: 'Reader 1' } })).contents).toHaveLength(1);
  expect(await m.Book.count()).toBe(2);
});

test('somebody who is there gets the schools that are missing', async () => {
  await write({ format: additions().format, staff: [{ name: 'Teacher A', role: 'teacher', schools: 'all', email: 'teacher.a@t.test' }] });
  expect(await add()).toContain('Teacher A, teacher, is there already: in School Two');
  const { schools } = (await as(A.teacher).get('/me')).body.data;
  expect(schools.find((s) => s.id === second.id)).toMatchObject({ role: 'teacher', isDefault: false });
  expect(schools).toHaveLength(2);
});

describe('changes nothing', () => {
  let before;
  beforeEach(async () => (before = await everything()));
  afterEach(async () => expect(await everything()).toBe(before));

  test('--check', async () => {
    await write(additions(), { into: path.join(folder, 'packed') }); // a tar of the folder itself
    const said = await add('--check');
    expect(said).toMatch(
      /This would be added:.*Rekha Test, teacher: in School A; class teacher of Std 2 A.*Songs: 1 pages, every class.*Nothing was changed\.$/s,
    );
  });

  test('a file with mistakes: all of them are listed in plain words', async () => {
    const data = additions();
    delete data.staff[0].username;
    data.staff[1].phone = '12';
    data.staff[2].role = 'cook';
    data.books[0].contents[0].page = 3;
    data.books[1].folder = '../songs';
    data.books[1].contents = [{ page: 1 }];
    await write(data, { pictures: false });
    expect(await refused()).toEqual([
      '  - Person "Rekha Test": "username" is missing, and "phone" and "email" too: with one of them somebody logs in',
      '  - Person "Olga Test": "phone" is not a phone number',
      '  - Person "Gopal Test": "role" must be one of owner, admin, clerk, teacher, support, not "cook"',
      '  - Book "Reader 1": "contents" is about a page after the last one',
      '  - Book "Songs": "folder" must be the name of a folder in "books", of letters, digits, "-" and "_"',
      '  - Book "Songs", contents line no. 1: "title" is missing',
    ]);
  });

  test('names that this server does not know', async () => {
    const data = additions();
    data.staff[0].classTeacherOf = ['Std 9'];
    data.staff[2].schools = ['School Three'];
    data.books[1].levels = ['Std 7'];
    await write(data);
    expect(await refused()).toEqual([
      '  - Person "Rekha Test": there is no class "Std 9" this year',
      '  - Person "Gopal Test": there is no school "School Three", only "School A", "School Two"',
      '  - Book "Songs": there is no class level "Std 7"',
    ]);
  });

  test('missing pages, broken pictures and two people with one login', async () => {
    const data = additions();
    data.staff[1] = { ...data.staff[0], name: 'Another Test' };
    await write(data);
    fs.rmSync(path.join(folder, 'books/reader-1/2.webp'));
    fs.writeFileSync(path.join(folder, 'books/songs/1.webp'), 'no picture');
    expect(await refused()).toEqual([
      '  - "username" "rekha" is there for Rekha Test and Another Test',
      '  - Book "Reader 1": books/reader-1/2.webp is missing',
      '  - Book "Songs": books/songs/1.webp is not a picture',
    ]);
  });

  test('an error in the middle: the pages that were stored are gone again', async () => {
    await write(additions());
    const calls = saving.mock.calls.length;
    saving.mockImplementationOnce(savePage).mockImplementationOnce(savePage).mockRejectedValueOnce(new Error('disk full'));
    await expect(add()).rejects.toThrow('disk full');
    expect(saving.mock.calls.length - calls).toBe(3);
  });

  test('an empty folder and a wrong file, on the command line', async () => {
    const command = () => spawnSync('node', ['scripts/add-to-school.js', folder], { encoding: 'utf8' });
    expect(command().stderr).toMatch(/^There is no additions\.json in /);
    await write('name,role');
    const { status, stdout, stderr } = command();
    expect([status, stdout]).toEqual([1, '']);
    expect(stderr).toMatch(/^This is not a data file/);
  });
});

test('names of children in other languages: only for that name, and never over one that is there', async () => {
  const [one, two] = A.students.map((x) => x.student);
  await one.update({ nameTranslations: { mr: 'माझे नाव' } });
  const other = await m.Student.create({ schoolId: second.id, name: one.name.toUpperCase(), grNumber: 'X-1' });
  await write({
    format: 'signal-school-additions/1',
    childNames: [
      { name: one.name, mr: 'एक', gu: 'એક' },
      { name: 'Nobody Test', mr: 'कोणी नाही' },
    ],
  });
  expect(await add('--check')).toContain('Nothing was changed');
  expect((await m.Student.findByPk(one.id)).nameTranslations).toEqual({ mr: 'माझे नाव' });
  const said = await add();
  expect(said).toContain('School A: 1 children');
  expect(said).toContain('Not found, so left out: Nobody Test');
  const names = async (id) => (await m.Student.findByPk(id)).nameTranslations;
  expect([await names(one.id), await names(other.id), await names(two.id)]).toEqual([{ mr: 'माझे नाव', gu: 'એક' }, { mr: 'एक', gu: 'એક' }, {}]);
  expect(await add()).toContain('School A: 0 children'); // a second time changes nothing
});
