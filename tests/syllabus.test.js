const { as, reset, close, makeSchool, today, m, photoIds } = require('./helpers');
const { addDays } = require('../src/utils/dates');

let A;
beforeEach(async () => {
  await reset();
  A = await makeSchool('A');
});
afterAll(close);

// The first day of this month, or of the one `shift` months from now.
const firstDay = (shift = 0) => {
  const [y, month] = today().split('-').map(Number);
  return new Date(Date.UTC(y, month - 1 + shift, 1)).toISOString().slice(0, 10);
};
const month = (shift = 0) => Number(firstDay(shift).slice(5, 7));

const addSubject = (section, name) =>
  m.Subject.create({ schoolId: section.schoolId, academicYearId: section.academicYearId, classSectionId: section.id, name });
let order = 1;
const addTopic = (subject, content, shift = 0) => {
  order += 1;
  return m.Topic.create({ schoolId: subject.schoolId, subjectId: subject.id, month: month(shift), content, sortOrder: order });
};
const addYear = async () => {
  const year = await m.AcademicYear.create({ schoolId: A.school.id, name: 'Old', startDate: '2001-06-01', endDate: '2002-04-30', status: 'closed' });
  return m.ClassSection.create({ schoolId: A.school.id, academicYearId: year.id, gradeId: A.g1.id, name: 'Std 1 A' });
};
const assign = (who, section, subject) =>
  m.TeacherAssignment.create({
    schoolId: section.schoolId,
    academicYearId: section.academicYearId,
    userId: who.user.id,
    classSectionId: section.id,
    subjectId: subject?.id,
    role: subject ? 'subject_teacher' : 'class_teacher',
  });
// Teachers send a photo with it; more about that in teacher-work.test.js.
const tick = (who, topics, more) => ({
  expect: async (status) => {
    const res = await tick(who, topics, more);
    expect([res.status, res.body.error?.code]).toEqual([status, status < 400 ? undefined : expect.any(String)]);
    return res;
  },
  then: (done, failed) =>
    (who === A.admin ? Promise.resolve([]) : photoIds(who))
      .then((ids) =>
        as(who)
          .post('/syllabus/taught')
          .send({ topicIds: topics.map((t) => t.id), photoIds: ids, ...more }),
      )
      .then(done, failed),
});
const untick = (who, topics) =>
  as(who)
    .post('/syllabus/not-taught')
    .send({ topicIds: topics.map((t) => t.id) });
const ticks = () => m.TopicCompletion.count();
const planOf = async (who, query = '') => (await as(who).get(`/syllabus/plan${query}`).expect(200)).body.data;
const subjectOf = async (who, subject) => (await as(who).get(`/syllabus/subjects/${subject.id}`).expect(200)).body.data;
const save = (who, subject, topics, alsoFor) => as(who).put(`/syllabus/subjects/${subject.id}`).send({ topics, alsoFor });
// What stands in a plan, as somebody reads it: [[month, topic, taught?], …]
const read = (data) => data.topics.map((t) => [t.month, t.content, Boolean(t.completedOn)]);
const plain = ({ topics }) => topics.map(({ id, month: of, content }) => ({ id, month: of, content }));

describe('the plan of a month', () => {
  test('a teacher sees the subjects they teach, with who taught what and when', async () => {
    const english = await addSubject(A.s1, 'English');
    const other = await addSubject(A.s2, 'Maths');
    await addTopic(english, 'Greetings');
    await addTopic(english, 'Copy writing', 1);
    await addTopic(other, 'Division');
    await tick(A.teacher, [A.topic], { date: today() }).expect(200);

    const { month: of, subjects } = await planOf(A.teacher);
    expect(of).toBe(month());
    expect(subjects.map((s) => [s.sectionName, s.name, s.mine, s.topics.map((t) => t.content)])).toEqual([
      ['Std 1 A', 'English', true, ['Greetings']],
      ['Std 1 A', 'Maths', true, ['Counting']],
    ]);
    expect(subjects[1].topics).toEqual([
      {
        id: A.topic.id,
        content: 'Counting',
        completedOn: today(),
        completedBy: A.teacher.user.id,
        teacherName: 'Teacher A',
        workId: expect.any(Number),
        photos: 1,
      },
    ]);
    // Another month: a subject without topics is there too, so that nobody looks for it.
    expect((await planOf(A.teacher, `?month=${month(1)}`)).subjects.map((s) => s.topics.map((t) => t.content))).toEqual([['Copy writing'], []]);

    // A subject teacher has this subject only, and whoever teaches nothing has nothing.
    expect((await planOf(A.teacher2)).subjects).toEqual([]);
    await assign(A.teacher2, A.s1, english);
    expect((await planOf(A.teacher2)).subjects.map((s) => s.name)).toEqual(['English']);
  });

  test('of a class everybody sees every subject; `mine` are those this person may tick', async () => {
    const english = await addSubject(A.s1, 'English');
    await addSubject(A.s2, 'Hindi');
    await assign(A.teacher2, A.s1, english);
    const mine = async (who, section = A.s1) => (await planOf(who, `?sectionId=${section.id}`)).subjects.map((s) => [s.name, s.mine]);
    expect(await mine(A.teacher2)).toEqual([
      ['English', true],
      ['Maths', false],
    ]);
    expect(await mine(A.teacher2, A.s2)).toEqual([['Hindi', false]]);
    expect(await mine(A.admin, A.s2)).toEqual([['Hindi', true]]);

    const B = await makeSchool('B');
    await as(A.admin).get(`/syllabus/plan?sectionId=${B.s1.id}`).expect(404);
    await as(A.admin).get('/syllabus/plan?month=13').expect(400);
  });

  test('the year at a glance: past, now and later, and what is open from earlier months since the first child came', async () => {
    await A.year.update({ startDate: firstDay(-3), endDate: addDays(firstDay(8), -1) });
    const old = await addTopic(A.maths, 'Old', -3);
    for (const [content, shift] of [
      ['Older', -3],
      ['Late', -1],
      ['Next', 2],
    ])
      await addTopic(A.maths, content, shift);
    await tick(A.admin, [old, A.topic]).expect(200);

    const { months } = await planOf(A.teacher);
    expect(months.map((x) => x.month)).toEqual(Array.from({ length: 12 }, (_, i) => month(i - 3)));
    expect(months.map((x) => x.when)).toEqual(['past', 'past', 'past', 'now', ...Array(8).fill('later')]);
    expect(months.slice(0, 6).map((x) => [x.total, x.done, x.late])).toEqual([
      [2, 1, 1],
      [0, 0, 0],
      [1, 0, 1],
      [1, 1, 0],
      [0, 0, 0],
      [1, 0, 0],
    ]);
    // The class began last month: nobody could have taught what was planned before.
    await m.Enrollment.update({ enrolledOn: addDays(firstDay(-1), 9) }, { where: { classSectionId: A.s1.id } });
    expect((await planOf(A.teacher)).months.slice(0, 4).map((x) => x.late)).toEqual([0, 0, 1, 0]);
    expect((await as(A.admin).get('/syllabus/progress').expect(200)).body.data[0]).toMatchObject({ late: 1 });
  });

  test('a year that has not begun opens at its first month and is not late; one that is over at its last', async () => {
    await A.year.update({ startDate: firstDay(1), endDate: addDays(firstDay(12), -1), status: 'planned' });
    const read12 = async () => {
      const { month: of, months } = await planOf({ ...A.admin, yearId: A.year.id }, `?sectionId=${A.s1.id}`);
      return [of, months.map((x) => x.when), months.map((x) => x.late)];
    };
    expect(await read12()).toEqual([month(1), Array(12).fill('later'), Array(12).fill(0)]);

    await reset();
    A = await makeSchool('A');
    await A.year.update({ startDate: firstDay(-11), endDate: addDays(firstDay(), -1), status: 'closed' });
    await addTopic(A.maths, 'Last', -1);
    // The twelfth month of the plan, this one, is after the last day. It is over like the others.
    expect(await read12()).toEqual([month(-1), Array(12).fill('past'), [...Array(10).fill(0), 1, 1]]);
  });
});

describe('what was taught', () => {
  test('a topic of two classes is ticked in one go, and ticking again corrects the day', async () => {
    const maths2 = await addSubject(A.s2, 'Maths');
    const topics = [A.topic, await addTopic(A.maths, 'Adding'), await addTopic(maths2, 'Adding')];
    await assign(A.teacher, A.s2, maths2);
    const yesterday = addDays(today(), -1);
    const res = await tick(A.teacher, topics.slice(1), { date: yesterday }).expect(200);
    expect(res.body.data).toEqual({ count: 2, date: yesterday });
    await tick(A.teacher, [A.topic], { date: yesterday }).expect(200);
    await tick(A.teacher, [topics[2], topics[2]]).expect(200);
    const done = await m.TopicCompletion.findAll({ order: ['topicId'], raw: true });
    expect(done.map((x) => [x.topicId, x.completedBy, x.completedOn])).toEqual(topics.map((t, i) => [t.id, A.teacher.user.id, i === 2 ? today() : yesterday]));
    const log = await m.AuditLog.findOne({ where: { action: 'syllabus.complete' }, order: ['id'] });
    expect(log).toMatchObject({ summary: 'Adding, Std 1 A, Std 2 A', after: { count: 2, date: yesterday } });
  });

  test('not in the future, not outside the year, not in a closed year', async () => {
    const refused = async (date) => (await tick(A.teacher, [A.topic], { date })).body.error.code;
    expect(await refused(addDays(today(), 1))).toBe('DATE_IN_FUTURE');
    expect(await refused(addDays(A.year.startDate, -1))).toBe('DATE_OUTSIDE_YEAR');
    expect(await refused('2026-02-31')).toBe('VALIDATION');
    await A.year.update({ status: 'closed' });
    expect(await refused()).toBe('YEAR_CLOSED');
    expect((await untick(A.teacher, [A.topic])).body.error.code).toBe('YEAR_CLOSED');
    expect(await ticks()).toBe(0);
  });

  test("somebody else's subject among them is refused, and nothing is ticked", async () => {
    const maths2 = await addSubject(A.s2, 'Maths');
    const other = await addTopic(maths2, 'Division');
    await tick(A.teacher, [A.topic, other]).expect(403);
    await tick(A.teacher2, [A.topic]).expect(403);
    expect(await ticks()).toBe(0);
    await tick(A.admin, [A.topic, other]).expect(200);
    await untick(A.teacher, [A.topic, other]).expect(403);
    expect(await ticks()).toBe(2);
  });

  test('topics of another school do not exist here, and those of two years do not go together', async () => {
    const B = await makeSchool('B');
    for (const send of [tick, untick]) {
      await send(A.admin, [A.topic, B.topic]).expect(404);
      await send(B.admin, [A.topic]).expect(404);
      await send(A.admin, [A.topic, { id: 999999 }]).expect(404);
      await send(A.admin, []).expect(400);
    }
    const old = await addTopic(await addSubject(await addYear(), 'Maths'), 'Old');
    await tick(A.admin, [A.topic, old]).expect(400);
    expect(await ticks()).toBe(0);
  });

  test('teachers tick as themselves; the principal may name a colleague', async () => {
    await tick(A.teacher, [A.topic], { teacherId: A.admin.user.id }).expect(200);
    expect((await m.TopicCompletion.findOne()).completedBy).toBe(A.teacher.user.id);
    await tick(A.admin, [A.topic], { teacherId: A.teacher2.user.id }).expect(200);
    expect((await m.TopicCompletion.findOne()).completedBy).toBe(A.teacher2.user.id);
    const B = await makeSchool('B');
    await tick(A.admin, [A.topic], { teacherId: B.teacher.user.id }).expect(400);
  });

  test("a teacher cannot take back a colleague's tick, the principal can", async () => {
    const own = await addTopic(A.maths, 'Adding');
    await assign(A.teacher2, A.s1, A.maths);
    await tick(A.teacher, [A.topic]).expect(200);
    await tick(A.teacher2, [own]).expect(200);
    await untick(A.teacher2, [A.topic, own]).expect(403);
    // Ticking it again does not make it theirs.
    await tick(A.teacher2, [A.topic, own]).expect(200);
    await untick(A.teacher2, [A.topic]).expect(403);
    expect(await ticks()).toBe(2);
    expect((await untick(A.teacher2, [own]).expect(200)).body.data).toEqual({ count: 1 });
    // What nobody ticked is no mistake.
    expect((await untick(A.admin, [A.topic, own]).expect(200)).body.data).toEqual({ count: 1 });
    expect(await ticks()).toBe(0);
    const log = await m.AuditLog.findAll({ where: { action: 'syllabus.uncomplete' }, order: ['id'] });
    expect(log.map((x) => x.summary)).toEqual(['Adding, Std 1 A', 'Counting, Std 1 A']);
  });
});

describe('saving the plan of a subject', () => {
  test('a topic that is renamed or moved to another month stays taught', async () => {
    await A.year.update({ startDate: firstDay(-3), endDate: addDays(firstDay(8), -1) });
    const [adding, shapes] = [await addTopic(A.maths, 'Adding'), await addTopic(A.maths, 'Shapes', 1)];
    await tick(A.teacher, [A.topic]).expect(200);
    await tick(A.teacher, [adding]).expect(200);
    const { data } = (
      await save(A.admin, A.maths, [
        { id: shapes.id, month: month(), content: 'Shapes' },
        { id: adding.id, month: month(1), content: 'Adding' },
        { id: A.topic.id, month: month(), content: ' Counting to 20 ' },
        { month: month(), content: 'Taking away' },
      ]).expect(200)
    ).body;
    expect(read(data)).toEqual([
      [month(), 'Shapes', false],
      [month(), 'Counting to 20', true],
      [month(), 'Taking away', false],
      [month(1), 'Adding', true],
    ]);
    expect(data.topics.find((t) => t.id === adding.id)).toMatchObject({ completedBy: A.teacher.user.id, teacherName: 'Teacher A' });
    expect(data).toMatchObject({ progress: { total: 4, done: 2, percent: 50 }, months: Array.from({ length: 12 }, (_, i) => month(i - 3)) });
    expect((await m.AuditLog.findOne({ where: { action: 'syllabus.save' } })).summary).toBe('Maths, Std 1 A');
  });

  test('a topic that was taught cannot be removed, others can', async () => {
    const adding = await addTopic(A.maths, 'Adding');
    await tick(A.teacher, [A.topic]).expect(200);
    const res = await save(A.admin, A.maths, [{ id: adding.id, month: 1, content: 'Changed' }]);
    expect([res.status, res.body.error.code]).toEqual([409, 'TOPIC_HAS_COMPLETION']);
    expect(read(await subjectOf(A.teacher2, A.maths))).toEqual([
      [month(), 'Counting', true],
      [month(), 'Adding', false],
    ]);
    const kept = await save(A.admin, A.maths, [{ id: A.topic.id, month: month(), content: 'Counting' }]).expect(200);
    expect(kept.body.data.topics.map((t) => t.id)).toEqual([A.topic.id]);
  });

  test('only the principal, only topics of this subject, only real months and words, only in an open year', async () => {
    const other = await addTopic(await addSubject(A.s1, 'English'), 'Greetings');
    const good = { month: 7, content: 'Adding' };
    await save(A.teacher, A.maths, [good]).expect(403);
    for (const topic of [
      { ...good, id: other.id },
      { ...good, id: 999999 },
      { ...good, month: 0 },
      { ...good, month: 13 },
      { ...good, content: '  ' },
    ])
      await save(A.admin, A.maths, [topic]).expect(400);
    const B = await makeSchool('B');
    await save(B.admin, A.maths, [good]).expect(404);
    await as(B.admin).get(`/syllabus/subjects/${A.maths.id}`).expect(404);
    await A.year.update({ status: 'closed' });
    expect((await save(A.admin, A.maths, [good])).body.error.code).toBe('YEAR_CLOSED');
    expect(await m.Topic.count({ where: { schoolId: A.school.id } })).toBe(2);
  });

  test('a big plan is saved in one go, in the order it was sent', async () => {
    const topics = Array.from({ length: 600 }, (_, i) => ({ month: ((5 + Math.floor(i / 50)) % 12) + 1, content: `Topic ${i}: "quoted" :rows 'x' \\ $1 é अ` }));
    const first = (await save(A.admin, A.maths, [...topics, { id: A.topic.id, month: 5, content: 'Counting' }]).expect(200)).body.data;
    expect(first.topics.map((t) => t.content)).toEqual([...topics.map((t) => t.content), 'Counting']);
    expect(first.progress.total).toBe(601);
    // The other way round: every topic is still the same one, and every month begins with its last topic.
    const turned = plain(first).reverse();
    const second = (await save(A.admin, A.maths, turned).expect(200)).body.data;
    for (let of = 1; of <= 12; of += 1) expect(plain(second).filter((t) => t.month === of)).toEqual(turned.filter((t) => t.month === of));
    expect((await save(A.admin, A.maths, []).expect(200)).body.data.topics).toEqual([]);
  });
});

describe('the same plan for several classes', () => {
  let maths2;
  let maths3;
  beforeEach(async () => {
    const s3 = await m.ClassSection.create({ schoolId: A.school.id, academicYearId: A.year.id, gradeId: A.g2.id, name: 'Std 2 B', sortOrder: 1 });
    [maths2, maths3] = [await addSubject(A.s2, 'Maths'), await addSubject(s3, 'maths')];
    // The month after this one is later in the plan, whatever month it is.
    await A.year.update({ startDate: firstDay(-3), endDate: addDays(firstDay(8), -1) });
  });

  test('topics planned alike stay the same ones with their ticks, taught ones stay, the others go', async () => {
    const alike = await addTopic(maths2, 'counting');
    const [taught, open] = [await addTopic(maths2, 'Old and taught', 1), await addTopic(maths2, 'Old and open', 1)];
    await tick(A.admin, [alike, taught], { teacherId: A.teacher2.user.id }).expect(200);
    const topics = [
      { id: A.topic.id, month: month(), content: 'Counting' },
      { month: month(1), content: 'Adding' },
      { month: month(1), content: 'Adding' },
    ];
    const { data } = (await save(A.admin, A.maths, topics, [maths2.id, maths3.id, maths2.id]).expect(200)).body;
    expect(read(data)).toEqual([
      [month(), 'Counting', false],
      [month(1), 'Adding', false],
      [month(1), 'Adding', false],
    ]);
    const second = await subjectOf(A.admin, maths2);
    expect(read(second)).toEqual([
      [month(), 'Counting', true],
      [month(1), 'Adding', false],
      [month(1), 'Adding', false],
      [month(1), 'Old and taught', true],
    ]);
    expect([second.topics[0].id, second.topics[3].id]).toEqual([alike.id, taught.id]);
    expect(second.topics[0].teacherName).toBe('Teacher2 A');
    expect(await m.Topic.count({ where: { id: open.id } })).toBe(0);
    expect(read(await subjectOf(A.admin, maths3))).toEqual(read(data));
    expect((await m.AuditLog.findOne({ where: { action: 'syllabus.save' } })).summary).toBe('Maths, Std 1 A, Std 2 A, Std 2 B');
    // Which classes have this subject, and which of them the same plan.
    expect(data.others).toEqual([
      { id: maths2.id, sectionId: A.s2.id, sectionName: 'Std 2 A', total: 4, same: false },
      { id: maths3.id, sectionId: maths3.classSectionId, sectionName: 'Std 2 B', total: 3, same: true },
    ]);
    // Saved once more, nothing is new.
    const ids = async () => (await m.Topic.findAll({ order: ['id'] })).map((t) => t.id);
    const before = await ids();
    await save(A.admin, A.maths, plain(data), [maths2.id, maths3.id]).expect(200);
    expect(await ids()).toEqual(before);
  });

  test('a plan in another order is not the same, two empty ones are', async () => {
    const same = async () => (await subjectOf(A.admin, A.maths)).others.map((x) => x.same);
    expect(await same()).toEqual([false, false]);
    await A.topic.destroy();
    expect(await same()).toEqual([true, true]);
    for (const [subject, contents] of [
      [A.maths, ['One', 'Two']],
      [maths2, ['Two', 'One']],
      [maths3, ['One', 'Two']],
    ])
      for (const content of contents) await addTopic(subject, content);
    expect(await same()).toEqual([false, true]);
  });

  test('a subject of another school does not exist, one of another year or the same one is refused, and nothing is saved', async () => {
    const B = await makeSchool('B');
    const topics = [{ month: 7, content: 'New' }];
    await save(A.admin, A.maths, topics, [maths2.id, B.maths.id]).expect(404);
    for (const other of [await addSubject(await addYear(), 'Maths'), A.maths]) {
      const res = await save(A.admin, A.maths, topics, [maths2.id, other.id]).expect(400);
      expect(res.body.error).toMatchObject({ code: 'VALIDATION' });
    }
    expect(await m.Topic.count({ where: { content: 'New' } })).toBe(0);
  });

  test('a new class like another one gets its subjects and their plan, without the ticks', async () => {
    await tick(A.teacher, [A.topic]).expect(200);
    await addSubject(A.s1, 'English');
    const add = (body) =>
      as(A.admin)
        .post('/sections')
        .send({ gradeId: A.g1.id, ...body });
    const { id } = (await add({ name: 'Std 1 B', likeId: A.s1.id }).expect(201)).body.data;
    const { subjects } = await planOf(A.admin, `?sectionId=${id}`);
    expect(subjects.map((s) => [s.name, s.topics.map((t) => [t.content, t.completedOn])])).toEqual([
      ['English', []],
      ['Maths', [['Counting', null]]],
    ]);
    expect((await subjectOf(A.admin, A.maths)).others.find((x) => x.sectionId === id)).toMatchObject({ sectionName: 'Std 1 B', same: true });
    expect(await ticks()).toBe(1);

    const B = await makeSchool('B');
    await add({ name: 'Std 1 C', likeId: B.s1.id }).expect(404);
    const bare = (await add({ name: 'Std 1 C', likeId: null }).expect(201)).body.data;
    expect((await planOf(A.admin, `?sectionId=${bare.id}`)).subjects).toEqual([]);
  });
});

describe('how far the classes are', () => {
  test('progress counts this month, what is late and the whole year, for every subject and for the school', async () => {
    await A.year.update({ startDate: firstDay(-2), endDate: addDays(firstDay(9), -1) });
    const [first, second] = [await addTopic(A.maths, 'First', -2), await addTopic(A.maths, 'Second', -1)];
    await addTopic(A.maths, 'Third', -1);
    const adding = await addTopic(A.maths, 'Adding');
    await addTopic(A.maths, 'Shapes');
    await addTopic(A.maths, 'Later', 1);
    const hindi = await addSubject(A.s2, 'Hindi');
    await addTopic(hindi, 'संज्ञा', -2);
    await tick(A.admin, [first, second], { date: firstDay(-1) }).expect(200);
    await tick(A.teacher, [adding]).expect(200);

    const progress = async (query = '') => (await as(A.teacher2).get(`/syllabus/progress${query}`).expect(200)).body;
    const { data, meta } = await progress();
    expect(data).toEqual([
      {
        sectionId: A.s1.id,
        sectionName: 'Std 1 A',
        children: 3,
        subjectId: A.maths.id,
        subjectName: 'Maths',
        monthTotal: 3,
        monthDone: 1,
        late: 1,
        total: 7,
        done: 3,
        lastCompletedOn: today(),
        percent: 33,
      },
      expect.objectContaining({
        sectionName: 'Std 2 A',
        children: 2,
        subjectName: 'Hindi',
        monthTotal: 0,
        late: 1,
        total: 1,
        lastCompletedOn: null,
        percent: 0,
      }),
    ]);
    // The year at a glance for the whole school, as in the plan of a month.
    expect(meta.month).toBe(month());
    expect(meta.months.slice(0, 5)).toEqual([
      { month: month(-2), total: 2, done: 1, late: 1, when: 'past' },
      { month: month(-1), total: 2, done: 1, late: 1, when: 'past' },
      { month: month(), total: 3, done: 1, late: 0, when: 'now' },
      { month: month(1), total: 1, done: 0, late: 0, when: 'later' },
      { month: month(2), total: 0, done: 0, late: 0, when: 'later' },
    ]);
    expect(meta.months).toHaveLength(12);

    // Another month: its own topics; what is late does not depend on the month that is looked at.
    const before = await progress(`?month=${month(-1)}`);
    expect(before.data[0]).toMatchObject({ monthTotal: 2, monthDone: 1, late: 1, total: 7, percent: 50 });
    expect(before.meta).toEqual({ month: month(-1), months: meta.months });
    await as(A.admin).get('/syllabus/progress?month=0').expect(400);
  });

  test('a class without children is not late with anything', async () => {
    await A.year.update({ startDate: firstDay(-2), endDate: addDays(firstDay(9), -1) });
    const empty = await m.ClassSection.create({ schoolId: A.school.id, academicYearId: A.year.id, gradeId: A.g2.id, name: 'Std 2 B' });
    await addTopic(await addSubject(empty, 'English'), 'Greetings', -1);
    const { data, meta } = (await as(A.admin).get('/syllabus/progress').expect(200)).body;
    expect(data.find((r) => r.sectionId === empty.id)).toMatchObject({ children: 0, total: 1, late: 0 });
    expect(meta.months.map((x) => x.late)).toEqual(Array(12).fill(0));
  });

  test('dashboard: this month of every class with children; the overview of the schools has it too', async () => {
    const dash = async () => (await as(A.admin).get('/dashboard').expect(200)).body.data;
    expect(await dash()).toMatchObject({ counts: { students: 5, sections: 2 }, setup: { students: true } });
    await A.year.update({ startDate: firstDay(-2), endDate: addDays(firstDay(9), -1) });
    const english = await addSubject(A.s1, 'English');
    const topics = [await addTopic(english, 'Greetings'), await addTopic(english, 'My family')];
    await addTopic(english, 'Late', -1);
    await addTopic(english, 'Later', 1);
    const empty = await m.ClassSection.create({ schoolId: A.school.id, academicYearId: A.year.id, gradeId: A.g2.id, name: 'Std 2 B' });
    await addTopic(await addSubject(empty, 'English'), 'Greetings');
    await tick(A.teacher, [topics[0]]).expect(200);
    expect((await dash()).syllabus).toEqual([{ sectionId: A.s1.id, sectionName: 'Std 1 A', total: 3, done: 1, late: 1, percent: 33 }]);
    expect((await as(A.owner).get('/organization/summary').expect(200)).body.data[0].syllabus_percent).toBe(25);
  });

  test('home screen of a teacher: this month of their own subjects', async () => {
    await addTopic(await addSubject(A.s2, 'Hindi'), 'संज्ञा');
    await addTopic(A.maths, 'Adding');
    await tick(A.teacher, [A.topic]).expect(200);
    const home = (await as(A.teacher).get('/today').expect(200)).body.data;
    expect(home.sections.map((s) => s.name)).toEqual(['Std 1 A']);
    expect(home.subjects).toHaveLength(1);
    expect(home.subjects[0]).toMatchObject({
      subjectId: A.maths.id,
      subjectName: 'Maths',
      sectionId: A.s1.id,
      sectionName: 'Std 1 A',
      monthTotal: 2,
      monthDone: 1,
      percent: 50,
    });
    expect((await as(A.teacher2).get('/today').expect(200)).body.data.subjects).toEqual([]);
  });
});

test('marks grid upserts and feeds the report card', async () => {
  const entries = A.students.slice(0, 2).map(({ enrollment }, i) => ({ enrollmentId: enrollment.id, grade: i ? 'B' : 'A', remarks: 'Good' }));
  expect((await as(A.teacher).put('/marks').send({ subjectId: A.maths.id, term: 'S1', entries })).status).toBe(200);
  entries[1].grade = 'A+';
  await as(A.teacher).put('/marks').send({ subjectId: A.maths.id, term: 'S1', entries });
  expect(await m.ReportEntry.count()).toBe(2);
  const grid = await as(A.teacher).get(`/marks?subjectId=${A.maths.id}&term=S1`);
  expect(grid.body.data.rows[1].grade).toBe('A+');
  const card = await as(A.admin).get(`/report-cards/${A.students[1].student.id}?term=S1`);
  expect(card.body.data.subjects[0]).toMatchObject({ subject: 'Maths', grade: 'A+' });
});

test('class diary note appears on present students', async () => {
  const res = await as(A.teacher).put(`/diary/sections/${A.s1.id}/${today()}`).field('note', 'Learned numbers').field('subjectIds', `[${A.maths.id}]`);
  expect(res.status).toBe(200);
  const diary = await as(A.teacher).get(`/diary/students/${A.students[0].student.id}`);
  expect(diary.body.data[0]).toMatchObject({ kind: 'class', note: 'Learned numbers', subjects: ['Maths'] });
});

test('structure: cannot delete a section that has students, or a subject of which something was taught', async () => {
  expect((await as(A.admin).delete(`/sections/${A.s1.id}`)).body.error.code).toBe('IN_USE');
  const sec = await as(A.admin).post('/sections').send({ gradeId: A.g1.id, name: 'Std 1 B' });
  expect(sec.status).toBe(201);
  expect((await as(A.admin).delete(`/sections/${sec.body.data.id}`)).status).toBe(204);
  await tick(A.teacher, [A.topic]).expect(200);
  expect((await as(A.admin).delete(`/subjects/${A.maths.id}`)).body.error.code).toBe('IN_USE');
  await untick(A.teacher, [A.topic]).expect(200);
  await as(A.admin).delete(`/subjects/${A.maths.id}`).expect(204);
});

test('a plan that names a topic twice is refused, nothing is lost', async () => {
  const twice = [1, 2].map((n) => ({ id: A.topic.id, month: month(), content: `Counting ${n}` }));
  await save(A.admin, A.maths, twice).expect(400);
  expect((await m.Topic.findByPk(A.topic.id)).content).toBe('Counting');
});
