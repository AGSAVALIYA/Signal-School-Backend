// What the demo teachers marked as taught, as works with drawn pictures of a classroom (never real photos), some of them rated.
const sharp = require('sharp');
const m = require('../../src/db/models');
const storage = require('../../src/utils/storage');
const { addDays, todayIn } = require('../../src/utils/dates');

const KEYS = ['syllabus', 'innovation', 'teaching', 'children', 'parents', 'programmes', 'goals'];

const WALL = ['#F6E7C8', '#DCEBF5', '#E6F2DC', '#F8DFD6'];
const SHIRT = ['#4F86C6', '#7FB3E6', '#3E6FA8', '#8EC5FF'];
const SKIN = ['#8D5524', '#A0643B', '#B87A4B', '#C68642', '#7C4A2D'];
const CHALK = ['#FFFFFF', '#FFE27A', '#9BE3FF', '#FFB3C7'];
// What is on the blackboard: sums as dots, shapes, a plant, a map of lines.
const BOARDS = [
  (c) => [0, 1, 2].map((r) => [...Array(4 + r)].map((_, i) => `<circle cx="${330 + i * 62}" cy="${170 + r * 62}" r="19" fill="${c[r]}"/>`).join('')).join(''),
  (c) =>
    `<circle cx="370" cy="230" r="62" fill="none" stroke="${c[0]}" stroke-width="10"/><rect x="480" y="168" width="124" height="124" fill="none" stroke="${c[1]}" stroke-width="10"/><path d="M660 292L730 168L800 292Z" fill="none" stroke="${c[2]}" stroke-width="10"/>`,
  (c) =>
    `<path d="M560 330V200" stroke="${c[0]}" stroke-width="12"/><ellipse cx="510" cy="230" rx="56" ry="24" fill="#8FD694" transform="rotate(25 510 230)"/><ellipse cx="612" cy="215" rx="56" ry="24" fill="#8FD694" transform="rotate(-25 612 215)"/><circle cx="560" cy="165" r="36" fill="${c[1]}"/>`,
  (c) =>
    [0, 1, 2, 3]
      .map((i) => `<path d="M320 ${170 + i * 48}H${620 + ((i * 97) % 190)}" stroke="${c[i % 4]}" stroke-width="13" stroke-linecap="round"/>`)
      .join(''),
];

function scene(n) {
  const of = (list, k) => list[(n * 7 + k * 3) % list.length];
  const child = (i) => {
    const [x, y] = [150 + i * 200 + ((n * 31 + i * 17) % 40), 640 + ((n + i) % 3) * 14];
    const up =
      (n + i) % 3 === 0 ? `<path d="M${x + 62} ${y + 120}L${x + 96} ${y - 40}" stroke="${of(SKIN, i)}" stroke-width="26" stroke-linecap="round"/>` : '';
    return `${up}<path d="M${x - 88} 900Q${x - 84} ${y + 92} ${x} ${y + 86}Q${x + 84} ${y + 92} ${x + 88} 900Z" fill="${of(SHIRT, i)}"/><circle cx="${x}" cy="${y}" r="68" fill="${of(SKIN, i)}"/><path d="M${x - 72} ${y + 10}A72 72 0 0 1 ${x + 72} ${y + 10}Q${x} ${y - 46} ${x - 72} ${y + 10}Z" fill="#17120f"/>`;
  };
  return sharp(
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="900"><rect width="1200" height="900" fill="${of(WALL, 0)}"/>
       <rect x="210" y="90" width="720" height="330" rx="10" fill="#7A5230"/><rect x="230" y="110" width="680" height="290" fill="#23493B"/>${BOARDS[n % 4](CHALK)}
       <rect x="980" y="130" width="150" height="200" fill="#fff"/><path d="M1000 300L1050 200L1110 300Z" fill="${of(SHIRT, 2)}"/>
       <rect y="560" width="1200" height="340" fill="#C9A67A"/>${[0, 1, 2, 3, 4].map(child).join('')}</svg>`,
    ),
  )
    .jpeg({ quality: 80 })
    .toBuffer();
}

const NOTES = ['Children worked in groups of four.', null, 'Every child came to the board once.', null, 'We used beads and stones from the yard.', null];
const REMARKS = [
  [4, 'Good group work. Show the notebooks too.'],
  [5, 'All children take part.'],
  [3, null],
  [2, 'Only the board is seen. A photo of what the children did, please.'],
];

// Every tick becomes a work; those of the last weeks of `teachers` get pictures, except a few.
async function addWork(school, teachers, { days = 40 } = {}) {
  const [ticks] = await m.sequelize.query(
    `SELECT tc.topic_id AS topic, sb.academic_year_id AS year, tc.completed_by AS by, tc.completed_on AS day, sb.name AS subject, t.content, cs.name AS class
     FROM topic_completions tc JOIN topics t ON t.id = tc.topic_id JOIN subjects sb ON sb.id = t.subject_id JOIN class_sections cs ON cs.id = sb.class_section_id
     WHERE tc.school_id = :s AND tc.work_id IS NULL ORDER BY tc.id`,
    { replacements: { s: school.id } },
  );
  const groups = [...Map.groupBy(ticks, (x) => [x.year, x.by, x.day, x.subject, x.content].join('|')).values()];
  const works = await m.TaughtWork.bulkCreate(
    groups.map((g, i) => ({
      schoolId: school.id,
      academicYearId: g[0].year,
      userId: g[0].by,
      taughtOn: g[0].day,
      subjectName: g[0].subject,
      content: g[0].content,
      classNames: [...new Set(g.map((x) => x.class))].sort(),
      note: NOTES[i % NOTES.length],
    })),
    { returning: ['id'] },
  );
  await m.sequelize.query(
    `UPDATE topic_completions tc SET work_id = x.work FROM json_to_recordset(:rows) AS x(topic int, work int) WHERE tc.topic_id = x.topic`,
    { replacements: { rows: JSON.stringify(groups.flatMap((g, i) => g.map((x) => ({ topic: x.topic, work: works[i].id })))) } },
  );
  const from = addDays(todayIn(school.timezone), -days);
  const fresh = works.filter((w) => w.taughtOn >= from && teachers.some((u) => u.id === w.userId));
  const scenes = await Promise.all(Array.from({ length: 12 }, (_, n) => scene(n)));
  for (const [i, w] of fresh.entries()) {
    if (i % 9 === 8) continue; // one without a photo
    const keys = await Promise.all(
      Array.from({ length: 1 + (i % 3) }, (_, k) => storage.saveImage(scenes[(i * 5 + k * 3) % 12], `work/${school.id}`, { thumb: true, width: 1200 })),
    );
    await m.WorkPhoto.bulkCreate(keys.map((key) => ({ schoolId: school.id, workId: w.id, key, createdBy: w.userId })));
    if (i % 2) continue;
    const [rating, remark] = REMARKS[(i / 2) % REMARKS.length];
    await w.update({ rating, remark, reviewedAt: new Date() });
  }
  // What the principal thinks of the last month and this one, on the seven points.
  const today = todayIn(school.timezone);
  const months = [...new Set([addDays(today, -days), today].map((d) => d.slice(0, 7)))];
  const words = [
    'Topics are done on time.',
    'Made a game with bottle caps.',
    null,
    'Knows every child by name.',
    'Please call the parents of absent children.',
    null,
    null,
  ];
  await m.TeacherReview.bulkCreate(
    teachers.flatMap((u, t) =>
      months.map((month, k) => ({
        schoolId: school.id,
        userId: u.id,
        month,
        remark: t % 2 ? null : 'A good month. The children enjoy the classes.',
        points: Object.fromEntries(KEYS.map((key, i) => [key, { rating: 3 + ((t + k + i * 2) % 3), remark: words[(i + t) % words.length] }])),
      })),
    ),
  );
}

module.exports = { addWork };
