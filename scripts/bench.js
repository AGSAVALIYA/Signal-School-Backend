// Benchmarks the busiest read endpoints against a running API (use with `npm run db:seed:perf`): 10 clients at the same
// time, for files one after the other.
// Usage: BENCH_URL=http://localhost:3100 node scripts/bench.js [seconds] [only endpoints whose name holds these words]
const autocannon = require('autocannon');

const BASE = process.env.BENCH_URL || 'http://localhost:3000';
const SECONDS = Number(process.argv[2] || 6);
const ONLY = process.argv.slice(3).join(' ');

async function main() {
  const login = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: process.env.BENCH_USER || 'owner@perf.test', password: 'password123' }),
  }).then((r) => r.json());
  const token = login.data.accessToken;
  const get = (p) => fetch(`${BASE}/api/v1${p}`, { headers: { Authorization: `Bearer ${token}` } }).then((r) => r.json());
  const sections = (await get('/sections')).data;
  const student = (await get('/students?pageSize=1')).data[0];
  const subject = sections[0].Subjects[0];
  const year = (await get('/academic-years')).data.find((y) => y.status === 'active');
  const month = new Date().toISOString().slice(0, 7);
  const days = `from=${year.startDate}&to=${year.endDate}`;
  const paths = {
    'students list (50)': '/students?pageSize=50',
    'students by name': '/students?sort=name&pageSize=50',
    'students by GR, all years': '/students?sort=gr&dir=desc&allYears=true&pageSize=50',
    'student search': '/students?q=Pawar&pageSize=50',
    'search: one letter': '/search?q=p',
    'search: a name': '/search?q=pawar',
    'search: subject + class': '/search?q=maths%205',
    'search: a phone number': '/search?q=98000%2000123',
    'search: nothing found': '/search?q=xylophone',
    'is this child here?': '/students/possible-duplicates?name=Aarav%20Pawar&guardianPhone=9876543210',
    'student profile': `/students/${student.id}`,
    'student history': `/students/${student.id}/history`,
    'student month': `/students/${student.id}/attendance?month=${month}`,
    'attendance sheet': `/attendance/sections/${sections[0].id}/${new Date().toISOString().slice(0, 10)}`,
    'attendance today': '/attendance/today',
    'class calendar (month)': `/attendance/calendar?sectionId=${sections[0].id}&month=${month}`,
    'register (month)': `/attendance/register?sectionId=${sections[0].id}&month=${month}`,
    'register (year)': `/attendance/register?sectionId=${sections[0].id}&${days}`,
    'register (month, all classes)': `/attendance/register?month=${month}`,
    'register (year, all classes)': `/attendance/register?${days}`,
    'results of a class (year)': `/results?sectionId=${sections[0].id}&term=YEAR`,
    'results, all classes': '/results?term=S1',
    'report cards of a class': `/report-cards?sectionId=${sections[0].id}&term=YEAR`,
    dashboard: '/dashboard',
    'teacher home': '/today',
    'syllabus progress': '/syllabus/progress',
    'syllabus of a teacher, a month': '/syllabus/plan', // empty for the owner: BENCH_USER=teacher@perf.test
    'syllabus of a class, a month': `/syllabus/plan?sectionId=${sections[0].id}`,
    'plan of a subject, the year': `/syllabus/subjects/${subject.id}`,
    'marks grid': `/marks?subjectId=${subject.id}&term=S1`,
    'report card': `/report-cards/${student.id}?term=S1`,
    'diary (student)': `/diary/students/${student.id}`,
    sections: '/sections',
    'academic years': '/academic-years',
    'children without a class': `/academic-years/${year.id}/unplaced`,
    'file: class, month': `/attendance/register?sectionId=${sections[0].id}&month=${month}&format=xlsx`,
    'file: class, year': `/attendance/register?sectionId=${sections[0].id}&${days}&format=xlsx`,
    'file: school, month': `/attendance/register?month=${month}&format=xlsx`,
    'file: school, year': `/attendance/register?${days}&format=xlsx`,
    'file: children': '/students-export',
  };
  const rows = [];
  for (const [name, path] of Object.entries(paths)) {
    if (!name.includes(ONLY)) continue;
    const r = await autocannon({
      url: `${BASE}/api/v1${path}`,
      connections: name.startsWith('file') ? 1 : 10,
      duration: SECONDS,
      headers: { Authorization: `Bearer ${token}`, 'Accept-Encoding': 'gzip' },
    });
    rows.push({
      endpoint: name,
      'req/s': Math.round(r.requests.average),
      'p50 ms': r.latency.p50,
      'p99 ms': r.latency.p99,
      errors: r.non2xx + r.errors,
      // autocannon counts raw bytes read from the socket (headers + compressed body).
      'bytes on wire': Math.round(r.throughput.total / Math.max(r.requests.total, 1)),
    });
  }
  console.table(rows);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
