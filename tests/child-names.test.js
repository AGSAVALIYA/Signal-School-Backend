const { api, as, reset, close, makeSchool, makeUser, today, m } = require('./helpers');

let A;
let child;
const NAMES = { mr: 'आशा पवार', gu: 'આશા પવાર' };
beforeEach(async () => {
  await reset();
  A = await makeSchool('A');
  A.clerk = await makeUser(A.org, A.school, 'clerk', 'Clerk');
  const sent = { name: 'Asha Pawar', nameTranslations: { ...NAMES, hi: ' ' }, classSectionId: A.s1.id, guardianPhone: '9876500001' };
  child = (await as(A.clerk).post('/students').send(sent).expect(201)).body.data;
});
afterAll(close);

const get = (path, language) =>
  as(A.owner)
    .get(path)
    .set('Accept-Language', language ?? 'en');
const text = async (path, language) => JSON.stringify((await get(path, language).expect(200)).body.data);

test('every list shows the name in the language of the app, and the entered one where there is no other', async () => {
  const enrollmentId = child.enrollment.id;
  await as(A.admin)
    .put(`/attendance/sections/${A.s1.id}/${today()}`)
    .send({ entries: [{ studentId: child.id, status: 'A' }] });
  const paths = [
    `/students?sectionId=${A.s1.id}`,
    '/students?allYears=true',
    `/attendance/sections/${A.s1.id}/${today()}`,
    `/marks?subjectId=${A.maths.id}&term=S1`,
    `/results?sectionId=${A.s1.id}&term=S1`,
    `/report-cards/${child.id}?term=S1`,
    `/report-forms?sectionId=${A.s1.id}`,
    '/search?q=asha',
    `/students/possible-duplicates?name=${encodeURIComponent('Asha Pawar')}`,
  ];
  for (const path of paths) {
    expect([path, await text(path, 'mr')]).toEqual([path, expect.stringContaining('आशा पवार')]);
    expect([path, await text(path, 'gu')]).toEqual([path, expect.stringContaining('આશા પવાર')]);
    // Hindi was not given.
    for (const language of ['hi', 'en', 'de-DE,de;q=0.9'])
      expect([path, language, await text(path, language)]).toEqual([path, language, expect.stringContaining('Asha Pawar')]);
  }
  expect(enrollmentId).toBeTruthy();
});

test('the child itself comes with all names, so that a form never saves a translation as the name', async () => {
  const data = (await get(`/students/${child.id}`, 'mr')).body.data;
  expect(data).toMatchObject({ name: 'Asha Pawar', nameTranslations: NAMES });
  const changed = await as(A.clerk)
    .patch(`/students/${child.id}`)
    .send({ nameTranslations: { mr: 'आशा पोवार', gu: null } });
  expect(changed.body.data.nameTranslations).toEqual({ mr: 'आशा पोवार' });
  await as(A.clerk).patch(`/students/${child.id}`).send({ address: 'Thane' }).expect(200);
  expect((await m.Student.findByPk(child.id)).nameTranslations).toEqual({ mr: 'आशा पोवार' });
  await as(A.clerk)
    .patch(`/students/${child.id}`)
    .send({ nameTranslations: { xx: 'no' } })
    .expect(400);
});

test('found by the name in any language, whatever the app speaks', async () => {
  for (const q of ['आशा', 'पवार आशा', 'આશા', 'asha', 'Pawar'])
    for (const path of [`/students?q=${encodeURIComponent(q)}`, `/search?q=${encodeURIComponent(q)}`])
      expect([q, path, await text(path)]).toEqual([q, path, expect.stringContaining('Asha Pawar')]);
  // Somebody who adds the same child in Marathi is asked.
  const twice = await as(A.clerk).get('/students/possible-duplicates').query({ name: 'आशा पवार' });
  expect(twice.body.data.map((s) => s.id)).toEqual([child.id]);
});

test('requests at the same time do not mix up their languages', async () => {
  const languages = Array.from({ length: 24 }, (_, i) => ['mr', 'gu', 'en'][i % 3]);
  const all = await Promise.all(languages.map((l) => text(`/students?q=asha`, l)));
  all.forEach((said, i) => expect(said).toContain({ mr: 'आशा पवार', gu: 'આશા પવાર', en: 'Asha Pawar' }[languages[i]]));
});

test('a few words beside a grade on the printed card', async () => {
  const enrollmentId = child.enrollment.id;
  const put = (answers) => as(A.owner).put('/report-forms').send({ enrollmentId, answers });
  const answers = { '1.1.1': 'A', '1.1.1.note': 'छान प्रगती', 'care.1.2.note': 'स्वच्छ', 'remark.2.note': 'अ'.repeat(120) };
  expect((await put(answers).expect(200)).body.data.answers).toEqual(answers);
  for (const wrong of [{ '1.1.1.note': 'x'.repeat(61) }, { '1.1.5.note': 'x' }, { 'nature.1.1.note': 'x' }, { 'remark.1.note': 'x'.repeat(121) }])
    await put(wrong).expect(400);
  // The whole card at once: 54 lines, four terms, with words.
  const all = Object.fromEntries(
    Array.from({ length: 54 }, (_, i) =>
      [1, 2, 3, 4].flatMap((t) => [
        [`1.${i + 1}.${t}`, 'B'],
        [`1.${i + 1}.${t}.note`, 'क्ष'.repeat(20)],
      ]),
    ).flat(),
  );
  await put(all).expect(200);
  expect((await put({ '1.1.1.note': '' }).expect(200)).body.data.answers).not.toHaveProperty(['1.1.1.note']);
  const card = (await get(`/report-cards/${child.id}?term=YEAR`, 'en')).body.data;
  expect(card.student).toMatchObject({ name: 'Asha Pawar', marathiName: 'आशा पवार' }); // the printed card is in Marathi
});

test('without a login the language changes nothing', async () => {
  await api().get('/api/v1/students').set('Accept-Language', 'mr').expect(401);
});
