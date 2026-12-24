// The colours of the app: the principal picks them for the school, everyone may pick their own; both come with /me.
const { as, reset, close, makeSchool } = require('./helpers');

const BLUE = { color: '#0B4A8F', tone: 'clear', strong: false };
const GREEN = { color: '#22684D', tone: 'bright', strong: false };
let A;
let B;
beforeAll(async () => {
  await reset();
  [A, B] = [await makeSchool('A'), await makeSchool('B')];
});
afterAll(close);

test('a school starts in deep blue; the principal can change it and staff get it with /me', async () => {
  expect((await as(A.admin).get('/school')).body.data.look).toEqual(BLUE);
  const res = await as(A.admin)
    .patch('/school')
    .send({ look: { ...GREEN, color: '#22684d' } });
  expect(res.status).toBe(200);
  expect(res.body.data.look).toEqual(GREEN);
  expect((await as(A.teacher).get('/me')).body.data).toMatchObject({ look: null, schools: [{ id: A.school.id, look: GREEN }] });
  expect((await as(B.teacher).get('/me')).body.data.schools[0].look).toEqual(BLUE);
});

test('a teacher picks own colours, only for themselves, and can go back to those of the school', async () => {
  const mine = { color: '#8E4585', tone: 'soft', strong: true };
  expect((await as(A.teacher).patch('/me').send({ look: mine })).body.data.look).toEqual(mine);
  expect((await as(A.teacher).get('/me')).body.data.look).toEqual(mine);
  expect((await as(A.admin).get('/me')).body.data.look).toBeNull();
  // Another change of the profile leaves it alone.
  expect((await as(A.teacher).patch('/me').send({ preferredLanguage: 'hi' })).body.data.look).toEqual(mine);
  expect((await as(A.teacher).patch('/me').send({ look: null })).body.data.look).toBeNull();
});

test('anything but a colour, a known strength and yes or no is refused; teachers cannot change the school', async () => {
  for (const look of [
    { ...BLUE, color: 'red' },
    { ...BLUE, color: '#12345' },
    { ...BLUE, color: '#12345G' },
    { ...BLUE, tone: 'dark' },
    { ...BLUE, strong: 'yes' },
    { ...BLUE, css: 'url(x)' },
    { color: '#0B4A8F' },
    'signal',
  ]) {
    expect((await as(A.admin).patch('/school').send({ look })).status).toBe(400);
    expect((await as(A.teacher).patch('/me').send({ look })).status).toBe(400);
  }
  expect((await as(A.admin).patch('/school').send({ look: null })).status).toBe(400);
  expect((await as(A.teacher).patch('/school').send({ look: GREEN })).status).toBe(403);
});
