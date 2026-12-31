// scripts/load-school.js: a server starts with the school's own data. Everybody in these files is made up.
const { execFileSync, spawnSync } = require('child_process');
const { api, as, reset, close, makeSchool, today, m } = require('./helpers');
const { addDays } = require('../src/utils/dates');
const { forgetAll } = require('../src/middlewares/auth');
const { readData, run, yearFor } = require('../scripts/load-school');

beforeEach(reset);
afterAll(close);

const OWNER = ['--name', 'Olga Owner', '--phone', '+91 98765 00001', '--password', 'secret-1234'];
const MONTHS = Array.from({ length: 12 }, (_, i) => i + 1);
// A day of the year `days` from today, never 29 February.
const dayOfYear = (days) => addDays(today(), days).slice(5).replace('02-29', '02-28');

const file = () => ({
  format: 'signal-school-data/1',
  organization: 'Test Trust',
  year: { start: dayOfYear(-60), end: dayOfYear(270) },
  levels: [
    { name: 'Std 1', plan: 'low', translations: { mr: 'इयत्ता 1', hi: 'कक्षा 1' } },
    { name: 'Std 2', plan: 'low' },
    { name: 'Std 3', plan: 'high' },
  ],
  plans: {
    low: [
      { name: 'भाषा', months: MONTHS.map((month) => ({ month, topics: [`Letters ${month}`, `Words ${month}`] })) },
      { name: 'Maths', months: [{ month: 6, topics: ['Counting'] }] },
    ],
    high: [{ name: 'Science', months: MONTHS.map((month) => ({ month, topics: [`Plants ${month}`] })) }],
  },
  schools: [
    {
      name: 'North School',
      location: 'North',
      grPrefix: 'N-',
      language: 'mr',
      children: [
        { name: 'Zara Test', class: 'Std 1', age: 7 },
        { name: 'Amit Test', class: 'Std 1' },
        { name: 'Mina Test', class: 'Std 3', age: 10 },
      ],
    },
    { name: 'South School', children: [{ name: 'Kiran Test', class: 'Std 2', age: 8 }] },
  ],
});
const load = async (data, ...options) => {
  const said = await run(options, JSON.stringify(data));
  forgetAll(); // the API is started again after a load
  return said;
};
const login = async (identifier, password) => {
  const { body } = await api().post('/api/v1/auth/login').send({ identifier, password });
  return { ...body.data, who: (i) => ({ token: body.data.accessToken, schoolId: body.data.user.schools[i].id }) };
};
// Everything that a load could touch.
const everything = async () => {
  const tables = [
    'organizations',
    'schools',
    'users',
    'user_schools',
    'academic_years',
    'grades',
    'class_sections',
    'subjects',
    'topics',
    'students',
    'enrollments',
  ];
  const [[row]] = await m.sequelize.query(`SELECT ${tables.map((t) => `(SELECT json_agg(x ORDER BY x.id) FROM ${t} x) AS ${t}`).join(', ')}`);
  return JSON.stringify(row);
};

test('the schools of the file are ready to work with', async () => {
  const said = await load(file(), ...OWNER);
  expect(said).toContain('North School: 3 children in 2 classes, 37 topics planned');
  expect(said).toContain('Std 1: 2, Std 3: 1');
  expect(said).toContain('Login: +91 98765 00001  Password: secret-1234');
  expect(said).not.toMatch(/Zara|Amit|Mina|Kiran/);

  const { user, who } = await login('9876500001', 'secret-1234');
  expect(user.mustChangePassword).toBe(false);
  expect(user.schools.map((s) => [s.name, s.role, s.isDefault, s.defaultLanguage])).toEqual([
    ['North School', 'owner', true, 'mr'],
    ['South School', 'owner', false, 'en'],
  ]);
  const north = as(who(0));

  const [year] = (await north.get('/academic-years')).body.data;
  expect(year).toMatchObject({ status: 'active', sectionCount: 2, studentCount: 3 });
  expect(year.startDate <= today() && today() <= year.endDate).toBe(true);

  // Every level, each leading to the next; classes only where there are children.
  const grades = (await north.get('/grades')).body.data;
  expect(grades.map((g) => [g.name, g.isFinal, grades.find((n) => n.id === g.nextGradeId)?.name])).toEqual([
    ['Std 1', false, 'Std 2'],
    ['Std 2', false, 'Std 3'],
    ['Std 3', true, undefined],
  ]);
  expect(grades[0].nameTranslations.mr).toBe('इयत्ता 1');
  const sections = (await north.get('/sections')).body.data;
  expect(sections.map((s) => s.name)).toEqual(['Std 1', 'Std 3']);

  const month = Number(today().slice(5, 7));
  const plan = (await north.get(`/syllabus/plan?sectionId=${sections[0].id}`)).body.data;
  expect(plan.month).toBe(month);
  expect(plan.subjects.map((s) => s.name)).toEqual(['भाषा', 'Maths']);
  expect(plan.subjects[0].topics.map((t) => t.content)).toEqual([`Letters ${month}`, `Words ${month}`]);
  expect(plan.months.every((x) => x.late === 0)).toBe(true); // what was planned before the children came is not behind

  // Register numbers in the order of the file, roll numbers by the alphabet, nothing made up.
  const children = await m.Student.findAll({ where: { schoolId: who(0).schoolId }, include: [m.Enrollment], order: ['id'] });
  const thisYear = Number(today().slice(0, 4));
  expect(children.map((c) => [c.name, c.grNumber, c.Enrollments[0].rollNumber, c.estimatedBirthYear, c.dobIsApproximate])).toEqual([
    ['Zara Test', 'N-1', 2, thisYear - 7, true],
    ['Amit Test', 'N-2', 1, null, false],
    ['Mina Test', 'N-3', 1, thisYear - 10, true],
  ]);
  for (const c of children) {
    expect([c.gender, c.dob, c.admissionDate, c.fatherName, c.guardianName]).toEqual([null, null, null, null, null]);
    expect(c.Enrollments[0].enrolledOn).toBe(today());
  }
  const added = await north.post('/students').send({ name: 'New Child', classSectionId: sections[0].id });
  expect(added.body.data).toMatchObject({ grNumber: 'N-4', enrollment: { rollNumber: 3 } });
  expect((await as(who(1)).get('/students')).body.data.map((s) => s.name)).toEqual(['Kiran Test']);
});

test('a temporary password must be changed, and between two years the next one is prepared', async () => {
  const data = { ...file(), year: { start: dayOfYear(20), end: dayOfYear(-20) } };
  const said = await load(data, '--name', 'Olga Owner', '--email', 'Olga@Example.org');
  const { user, who } = await login('olga@example.org', said.match(/Password: (\S+)/)[1]);
  expect(user.mustChangePassword).toBe(true);
  const year = await m.AcademicYear.findOne({ where: { schoolId: who(0).schoolId } });
  expect(year.status).toBe('active');
  expect(year.startDate > today()).toBe(true);
  expect(await m.Enrollment.count({ where: { enrolledOn: year.startDate } })).toBe(4); // nobody is in class before the first day
  expect(await m.Enrollment.count({ where: { rollNumber: null } })).toBe(0);
});

test('the year around a day', () => {
  const june = { start: '06-15', end: '05-31' };
  expect(yearFor(june, '2026-12-31')).toEqual({ name: '2026-27', startDate: '2026-06-15', endDate: '2027-05-31' });
  expect(yearFor(june, '2027-05-31').name).toBe('2026-27');
  expect(yearFor(june, '2027-06-01')).toEqual({ name: '2027-28', startDate: '2027-06-15', endDate: '2028-05-31' });
  expect(yearFor({ start: '01-10', end: '11-30' }, '2026-05-01')).toEqual({ name: '2026', startDate: '2026-01-10', endDate: '2026-11-30' });
  expect(yearFor({ start: '01-10', end: '11-30' }, '2026-12-24').name).toBe('2027');
});

test('demo data gives way, real accounts only with --replace', async () => {
  const A = await makeSchool('A');
  await m.sequelize.query(`UPDATE users SET email = replace(email, '@t.test', '@demo.test')`);
  await load(file(), ...OWNER);
  expect(await m.School.count()).toBe(2);
  // Whoever was still logged in to the demo is nobody here.
  expect((await as(A.owner).get('/students')).status).toBe(401);

  const before = await everything();
  await expect(load(file(), ...OWNER)).rejects.toThrow(/in use: it has 1 account .* --replace/s);
  expect(await everything()).toBe(before);

  const other = { ...file(), organization: 'Another Trust' };
  await load(other, ...OWNER, '--replace');
  expect((await m.Organization.findAll()).map((o) => o.name)).toEqual(['Another Trust']);
  expect(await m.User.count()).toBe(1);
});

describe('changes nothing', () => {
  let before;
  beforeEach(async () => {
    await makeSchool('A');
    before = await everything();
  });
  afterEach(async () => expect(await everything()).toBe(before));

  test('--check', async () => {
    const said = await load(file(), '--check');
    expect(said).toMatch(/The file is fine.*North School: 3 children.*Nothing was changed\.$/s);
  });

  test('a file with mistakes: all of them are listed in plain words', async () => {
    const data = file();
    data.schools[0].children[0].age = 150;
    data.schools[0].children[1].class = 'Std 12';
    data.schools[0].children[2].name = ' ';
    data.schools[1].children[0].gender = 'M';
    data.levels[1].plan = 'none';
    data.plans.high[0].months[0].topics.push('x'.repeat(501));
    data.plans.high[0].months[1].month = 13;
    const error = await load(data, ...OWNER, '--replace').catch((e) => e.message);
    expect(error.split('\n')).toEqual([
      'The file cannot be loaded (7 mistakes). Nothing was changed.',
      '  - Level "Std 2": "plan" is "none", which is not one of the plans: low, high',
      '  - Plan "high", subject "Science", month 1, topic no. 2 is longer than 500 characters (501)',
      '  - Plan "high", subject "Science", month 13: "month" must be a whole number from 1 to 12, not 13',
      '  - School "North School", child "Zara Test" (no. 1): "age" must be a whole number from 2 to 25, not 150',
      '  - School "North School", child "Amit Test" (no. 2): "class" is "Std 12", which is not one of the levels: Std 1, Std 2, Std 3',
      '  - School "North School", child no. 3: "name" is empty',
      '  - School "South School", child "Kiran Test" (no. 1) has "gender", which this script does not know',
    ]);
  });

  test.each([
    ['no owner', [], 'The owner is missing'],
    ['no way to log in', ['--name', 'Olga'], 'The owner is missing'],
    ['a wrong phone', ['--name', 'Olga', '--phone', '98XXXXXXXX'], '--phone is not a phone number'],
    ['a short password', ['--name', 'Olga', '--phone', '9876500001', '--password', 'short'], 'at least 8 characters'],
    ['a misspelt option', [...OWNER, '--repalce'], '--repalce'],
  ])('%s', async (_name, options, message) => {
    await expect(load(file(), '--replace', ...options)).rejects.toThrow(message);
  });

  test('an error in the middle', async () => {
    const broken = jest.spyOn(m.Enrollment, 'bulkCreate').mockRejectedValueOnce(new Error('disk full'));
    await expect(load(file(), ...OWNER, '--replace')).rejects.toThrow('disk full');
    broken.mockRestore();
  });
});

test('the same name twice in a school is only pointed out', () => {
  const data = file();
  data.schools[0].children.push({ name: ' zara  test', class: 'Std 2' });
  data.schools[1].children.push({ name: 'Zara Test', class: 'Std 2' });
  expect(readData(JSON.stringify(data)).warnings).toEqual(['School "North School": "Zara Test" is there 2 times (Std 1, Std 2). All are loaded.']);
});

test('on the command line the file comes in through "<"', async () => {
  const command = ['scripts/load-school.js', '--check'];
  expect(execFileSync('node', command, { input: `\uFEFF${JSON.stringify(file())}`, encoding: 'utf8' })).toContain('The file is fine');
  const wrong = spawnSync('node', command, { input: 'name,class', encoding: 'utf8' });
  expect([wrong.status, wrong.stdout]).toEqual([1, '']);
  expect(wrong.stderr).toMatch(/^This is not a data file/);
});
