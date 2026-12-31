// Load test of a school day against a running API: teachers log in, open their home screen, take attendance for their class,
// look at the class list and tick what they taught; the office and principal use the dashboard and children's profiles, open
// and download registers; somebody types into the search box, which asks after every letter. Runs stages of increasing virtual
// users and prints latency per kind of request and the throughput reached. Users do not wait between requests (each is a
// worst-case busy phone), unless a pause is given: with 2000 ms they are people who look at what they got, 1 to 3 s each time.
// At the end a quiet school, whose people do wait between two taps, while others download big Excel files: nobody should
// notice the files.
//
// Setup: a database seeded with `npm run db:seed:perf` (1,200 children, 24 classes), the API started with
// NODE_ENV=production and API_RATE_LIMIT / LOGIN_RATE_LIMIT raised. Then:
//   LOAD_URL=http://localhost:3000 node scripts/loadtest.js [seconds per stage] [users,users,... (0: the quiet school)] [pause in ms]
const BASE = (process.env.LOAD_URL || 'http://localhost:3000') + '/api/v1';
const SECONDS = Number(process.argv[2] || 15);
const STAGES = (process.argv[3] || '10,25,50,100,0').split(',').map(Number);
const PAUSE = Number(process.argv[4] || 0);
const PASSWORD = 'password123';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const look = () => PAUSE && wait(PAUSE * (0.5 + Math.random()));

const stats = new Map();
let failures = 0;
const record = (name, ms, ok) => {
  if (!stats.has(name)) stats.set(name, []);
  stats.get(name).push(ms);
  if (!ok) failures += 1;
};

async function call(name, method, path, token, body) {
  const t = performance.now();
  let res;
  try {
    res = await fetch(BASE + path, {
      method,
      headers: { 'content-type': 'application/json', 'accept-encoding': 'gzip', ...(token && { authorization: `Bearer ${token}` }) },
      body: body && JSON.stringify(body),
    });
    if (path.endsWith('xlsx')) await res.arrayBuffer();
    const data = path.endsWith('xlsx') ? null : await res.json().catch(() => null);
    record(name, performance.now() - t, res.ok);
    if (!res.ok && process.env.LOAD_VERBOSE) console.error(name, res.status, data?.error?.code);
    return data?.data;
  } catch (err) {
    record(name, performance.now() - t, false);
    if (process.env.LOAD_VERBOSE) console.error(name, err.message);
    return null;
  }
}

const login = async (identifier) => (await call('login', 'POST', '/auth/login', null, { identifier, password: PASSWORD }))?.accessToken;

// The latest school day (Mon–Sat) on or before today, so attendance can be saved whatever day the test runs.
function schoolDay() {
  const d = new Date();
  while (d.getDay() === 0) d.setDate(d.getDate() - 1);
  return d.toISOString().slice(0, 10);
}

// One look at something by a user of the stages.
const visit = async (...args) => {
  const data = await call(...args);
  await look();
  return data;
};

async function teacherRound(ctx, i, turn) {
  const { token, sections, date, month } = ctx;
  const section = sections[i % sections.length];
  await visit('teacher home', 'GET', '/today', token);
  const sheet = await visit('attendance sheet', 'GET', `/attendance/sections/${section.id}/${date}`, token);
  if (sheet?.rows?.length) {
    const rows = sheet.rows.map((r, n) => ({ studentId: r.studentId, status: (n + i) % 9 === 0 ? 'A' : 'P' }));
    await visit('save attendance', 'PUT', `/attendance/sections/${section.id}/${date}`, token, { rows, clientMarkedAt: new Date().toISOString() });
  }
  if (turn % 4 === 0) await visit('class calendar', 'GET', `/attendance/calendar?sectionId=${section.id}&month=${month}`, token);
  await visit('class list', 'GET', `/students?sectionId=${section.id}&pageSize=50`, token);
  const plan = await visit('syllabus of a class', 'GET', `/syllabus/plan?sectionId=${section.id}`, token);
  const topicIds = plan?.subjects.map((s) => s.topics[turn % s.topics.length]?.id).filter(Boolean);
  if (topicIds?.length) await visit('tick topics', 'POST', '/syllabus/taught', token, { topicIds });
  if (turn % 4 === 0) await visit('syllabus progress', 'GET', '/syllabus/progress', token);
}

async function officeRound(ctx, i) {
  const { token, students, month } = ctx;
  const student = students[i % students.length];
  await visit('dashboard', 'GET', '/dashboard', token);
  await visit('attendance today', 'GET', '/attendance/today', token);
  await visit('student search', 'GET', `/students?q=${encodeURIComponent(student.name.split(' ')[0])}&pageSize=50`, token);
  await visit('student profile', 'GET', `/students/${student.id}`, token);
  await visit('student history', 'GET', `/students/${student.id}/history`, token);
  await visit('student month', 'GET', `/students/${student.id}/attendance?month=${month}`, token);
}

// The page of registers: all classes, one class for the month and for the year, and its file; now and then the whole school's.
async function registerRound(ctx, i, turn) {
  const { token, sections, month, days } = ctx;
  const register = `/attendance/register?sectionId=${sections[i % sections.length].id}`;
  await visit('register, all classes', 'GET', `/attendance/register?month=${month}`, token);
  await visit('register, month', 'GET', `${register}&month=${month}`, token);
  await visit('register, year', 'GET', `${register}&${days}`, token);
  await visit('students by name', 'GET', `/students?sort=name&page=${1 + (i % 20)}&pageSize=50`, token);
  await visit('file: class, month', 'GET', `${register}&month=${month}&format=xlsx`, token);
  if (turn % 5 === 0) await visit('file: school, month', 'GET', `/attendance/register?month=${month}&format=xlsx`, token);
}

// Types a child's name, a subject of a class, a phone number, a topic … letter by letter, then opens the child.
async function searchRound(ctx, i, turn) {
  const student = ctx.students[(i * 7) % ctx.students.length];
  const typed = [student.name, 'maths 5', '98000 00' + (100 + (i % 900)), student.name.split(' ').at(-1), 'topic 13'][turn % 5];
  for (let n = 1; n <= typed.length; n += 1) await visit('search', 'GET', `/search?q=${encodeURIComponent(typed.slice(0, n))}`, ctx.token);
  await visit('student profile', 'GET', `/students/${student.id}`, ctx.token);
}

// Of 10 users 6 are teachers taking attendance, 2 office/principal, 1 has the registers open and 1 searches.
const ROUNDS = [searchRound, teacherRound, officeRound, teacherRound, registerRound, teacherRound, teacherRound, officeRound, teacherRound, teacherRound];
const pct = (list, p) => list[Math.min(list.length - 1, Math.floor((p / 100) * list.length))];

async function stage(users, ctx) {
  stats.clear();
  failures = 0;
  const end = Date.now() + SECONDS * 1000;
  const started = performance.now();
  let rounds = 0;
  await Promise.all(
    Array.from({ length: users }, async (_, u) => {
      let i = u;
      await wait(6 * PAUSE * Math.random()); // people come one after the other, not in step
      for (let turn = Math.floor(u / 10); Date.now() < end; turn += 1) {
        await ROUNDS[u % 10](ctx, i, turn);
        i += users;
        rounds += 1;
      }
    }),
  );
  const seconds = (performance.now() - started) / 1000;
  const rows = [...stats].map(([name, list]) => {
    list.sort((a, b) => a - b);
    return { request: name, count: list.length, 'p50 ms': Math.round(pct(list, 50)), 'p95 ms': Math.round(pct(list, 95)), 'p99 ms': Math.round(pct(list, 99)) };
  });
  const total = rows.reduce((n, r) => n + r.count, 0);
  console.log(`\n${users} users for ${seconds.toFixed(0)} s: ${Math.round(total / seconds)} requests/s, ${rounds} rounds, ${failures} failed`);
  console.table(rows);
  return { users, rps: Math.round(total / seconds), failures, rows };
}

// Five people at work, each waiting 50 ms after every answer, alone and while one or more people download a file again and again.
async function whileFilesAreMade(ctx) {
  const { token, sections, date, month, days } = ctx;
  const cases = [
    ['nobody', 0],
    ['school, month', 1, `/attendance/register?month=${month}&format=xlsx`],
    ['school, month', 5, `/attendance/register?month=${month}&format=xlsx`],
    ['school, year', 5, `/attendance/register?${days}&format=xlsx`],
    ['class, year', 5, `/attendance/register?sectionId=${sections[0].id}&${days}&format=xlsx`],
    ['children', 5, '/students-export'],
  ];
  const table = [];
  for (const [file, people, path] of cases) {
    stats.clear();
    failures = 0;
    const end = Date.now() + SECONDS * 1000;
    const work = async (u) => {
      const { id } = sections[u];
      const { rows } = await call('setup', 'GET', `/attendance/sections/${id}/${date}`, token);
      while (Date.now() < end) {
        await call('others', 'GET', '/today', token);
        await wait(50);
        await call('others', 'PUT', `/attendance/sections/${id}/${date}`, token, { rows: rows.map((r) => ({ studentId: r.studentId, status: 'P' })) });
        await wait(50);
      }
    };
    const download = async () => {
      while (Date.now() < end) await call('file', 'GET', path, token);
    };
    await Promise.all([...Array.from({ length: 5 }, (_, u) => work(u)), ...Array.from({ length: people }, download)]);
    const others = stats.get('others').sort((a, b) => a - b);
    const files = (stats.get('file') ?? []).sort((a, b) => a - b);
    table.push({
      file,
      people,
      'files made': files.length,
      'file p50 ms': files.length ? Math.round(pct(files, 50)) : null,
      'others p50 ms': Math.round(pct(others, 50)),
      'others p95 ms': Math.round(pct(others, 95)),
      'others slowest ms': Math.round(others.at(-1)),
      failed: failures,
    });
  }
  console.log('\nHow long others wait (home screen, saving attendance) while people download files');
  console.table(table);
}

async function main() {
  const owner = process.env.LOAD_USER || 'owner@perf.test';
  // Login burst: the whole staff opening the app at 9 a.m.
  stats.clear();
  const t = performance.now();
  const tokens = await Promise.all(Array.from({ length: 40 }, () => login(owner)));
  const list = stats.get('login').sort((a, b) => a - b);
  console.log(`40 logins at once: all done in ${Math.round(performance.now() - t)} ms (p50 ${Math.round(list[20])} ms, slowest ${Math.round(list.at(-1))} ms)`);
  const token = tokens.find(Boolean);
  if (!token) throw new Error(`login failed for ${owner}`);

  const sections = await call('setup', 'GET', '/sections', token);
  const students = await call('setup', 'GET', '/students?pageSize=200', token);
  const year = (await call('setup', 'GET', '/academic-years', token)).find((y) => y.status === 'active');
  const days = `from=${year.startDate}&to=${year.endDate}`;
  const ctx = { token, sections, students, date: schoolDay(), month: new Date().toISOString().slice(0, 7), days };
  const summary = [];
  for (const users of STAGES.filter(Boolean)) summary.push(await stage(users, ctx));
  console.log('\nSummary');
  console.table(
    summary.map((s) => ({
      users: s.users,
      'requests/s': s.rps,
      failed: s.failures,
      'save attendance p95 ms': s.rows.find((r) => r.request === 'save attendance')?.['p95 ms'],
      'dashboard p95 ms': s.rows.find((r) => r.request === 'dashboard')?.['p95 ms'],
      'search p95 ms': s.rows.find((r) => r.request === 'search')?.['p95 ms'],
      'worst p95 ms': Math.max(...s.rows.map((r) => r['p95 ms'])),
    })),
  );
  if (STAGES.includes(0)) await whileFilesAreMade(ctx);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
