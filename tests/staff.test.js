// Login names, and staff who do not teach.
const { api, as, reset, close, makeSchool, makeUser, m } = require('./helpers');

let A;
let B;
beforeAll(async () => {
  await reset();
  A = await makeSchool('A');
  B = await makeSchool('B');
});
afterAll(close);

const login = (identifier, password) => api().post('/api/v1/auth/login').send({ identifier, password });
const add = (body, who = A.admin) => as(who).post('/users').send(body);
const secondSchool = async (label) => {
  const school = await m.School.create({ organizationId: A.org.id, name: `School ${label}` });
  return { school, admin: await makeUser(A.org, school, 'admin', `Admin ${label}`) };
};

describe('login names', () => {
  test('somebody without a phone or email logs in with one', async () => {
    const made = await add({ name: 'Rekha Patil', role: 'teacher', username: ' Rekha.Patil ' });
    expect(made.status).toBe(201);
    expect(made.body.data.user).toMatchObject({ username: 'rekha.patil', phone: null, email: null });
    const { tempPassword, user } = made.body.data;
    const session = await login(' REKHA.patil', tempPassword);
    expect(session.body.data.user).toMatchObject({ name: 'Rekha Patil', username: 'rekha.patil' });
    expect((await login('rekha.patil', 'wrong-password')).status).toBe(401);

    // Seen and searched by those who manage staff only.
    const found = async (who) => (await as(who).get('/users?q=rekha.pat')).body.data;
    expect((await found(A.admin)).map((u) => u.username)).toEqual(['rekha.patil']);
    expect(await found(A.teacher)).toEqual([]);
    expect((await as(A.teacher).get('/users')).body.data.every((u) => u.username === undefined)).toBe(true);
    expect((await as(A.admin).get('/search?q=rekha.pa')).body.data.staff.map((u) => u.id)).toEqual([user.id]);

    // One of the three must stay.
    const none = await as(A.admin).patch(`/users/${user.id}`).send({ username: null });
    expect([none.status, none.body.error.fields]).toEqual([400, { email: 'REQUIRED' }]);
    const phone = await as(A.admin).patch(`/users/${user.id}`).send({ username: null, phone: '9876501234' });
    expect(phone.body.data).toMatchObject({ username: null, phone: '9876501234' });
    expect((await as(A.admin).patch(`/users/${user.id}`).send({ username: 'rekha' })).body.data.username).toBe('rekha');
  });

  test.each(['ab', 'a'.repeat(41), 'with space', 'नाव', '9876543210', 'a@b'])('%s is none', async (username) => {
    const res = await add({ name: 'X', role: 'teacher', username });
    expect([res.status, Object.keys(res.body.error.fields)]).toEqual([400, ['username']]);
  });

  test('a taken one is refused, but the same person can work in a second school', async () => {
    const made = await add({ name: 'Mona Shah', role: 'teacher', username: 'mona' });
    const other = await add({ name: 'Mona Rao', role: 'teacher', username: 'Mona' });
    expect([other.status, other.body.error]).toEqual([400, expect.objectContaining({ code: 'DUPLICATE', fields: { username: 'DUPLICATE' } })]);
    const changed = await as(A.admin).patch(`/users/${A.teacher2.user.id}`).send({ username: 'mona' });
    expect([changed.status, changed.body.error.fields]).toEqual([409, { username: 'DUPLICATE' }]);
    const abroad = await add({ name: 'Mona Shah', role: 'teacher', username: 'mona' }, B.admin);
    expect(abroad.body.error.fields).toEqual({ username: 'DUPLICATE' });

    const { admin } = await secondSchool('A2');
    expect((await add({ name: 'Mona Rao', role: 'teacher', username: 'mona' }, admin)).status).toBe(400);
    const linked = await add({ name: 'mona shah', role: 'teacher', username: 'mona' }, admin);
    expect(linked.body.data).toMatchObject({ tempPassword: null, user: { id: made.body.data.user.id } });
    // The login name opens both schools now.
    expect((await as(A.admin).patch(`/users/${made.body.data.user.id}`).send({ username: 'mona2' })).body.error.code).toBe('SHARED_ACCOUNT');
  });

  test('digits in a login name are not a phone number', async () => {
    const [phone, name] = [await add({ name: 'P', role: 'teacher', phone: '9800012345' }), await add({ name: 'N', role: 'teacher', username: 'n9800012345' })];
    expect((await login('n9800012345', name.body.data.tempPassword)).body.data.user.name).toBe('N');
    expect((await login('n9800012345', phone.body.data.tempPassword)).status).toBe(401);
    expect((await login('+91 98000 12345', phone.body.data.tempPassword)).body.data.user.name).toBe('P');
  });
});

describe('staff who do not teach', () => {
  test('stand in the list and never log in', async () => {
    const made = await add({ name: 'Gopal Cook', role: 'support' });
    expect([made.status, made.body.data.tempPassword]).toEqual([201, null]);
    const { id } = made.body.data.user;
    expect((await as(A.admin).get('/users?role=support')).body.data.map((u) => u.name)).toEqual(['Gopal Cook']);
    expect((await as(A.admin).post(`/users/${id}/reset-password`)).body.error.code).toBe('NO_SCHOOL');
    const teach = await as(A.admin).post('/assignments').send({ userId: id, classSectionId: A.s2.id, role: 'class_teacher' });
    expect([teach.status, teach.body.error.fields]).toEqual([400, { userId: 'INVALID' }]);
    expect((await as(A.admin).patch(`/users/${id}`).send({ name: 'Gopal Rao' })).body.data.name).toBe('Gopal Rao');

    // Whoever begins to teach needs something to log in with, and gets a password then.
    expect((await as(A.admin).patch(`/users/${id}`).send({ role: 'teacher' })).body.error.fields).toEqual({ email: 'REQUIRED' });
    expect((await as(A.admin).patch(`/users/${id}`).send({ role: 'teacher', username: 'gopal' })).status).toBe(200);
    const { tempPassword } = (await as(A.admin).post(`/users/${id}/reset-password`)).body.data;
    const session = (await login('gopal', tempPassword)).body.data;
    const gopal = { token: session.accessToken, schoolId: A.school.id };
    expect((await as(gopal).get('/school')).status).toBe(200);

    // And back: every session ends, and the password opens nothing.
    expect((await as(A.admin).patch(`/users/${id}`).send({ role: 'support' })).status).toBe(200);
    expect((await as(gopal).get('/school')).status).toBe(401);
    expect((await api().post('/api/v1/auth/refresh').send({ refreshToken: session.refreshToken })).status).toBe(401);
    const again = await login('gopal', tempPassword);
    expect([again.status, again.body.error.code]).toEqual([403, 'NO_SCHOOL']);
  });

  test('a repeated save adds nobody twice', async () => {
    const send = () => as(A.admin).post('/users').set('Idempotency-Key', 'helper-0001').send({ name: 'Sita Helper', role: 'support' });
    const [first, second] = [await send(), await send()];
    expect(second.body.data).toMatchObject({ tempPassword: null, user: { id: first.body.data.user.id } });
    expect(await m.User.count({ where: { name: 'Sita Helper' } })).toBe(1);
  });

  test('a teacher who only helps in another school sees nothing there', async () => {
    const { school, admin } = await secondSchool('A3');
    await m.UserSchool.create({ userId: A.teacher.user.id, schoolId: school.id, role: 'support' });
    const me = (await as(A.teacher).get('/me')).body.data;
    expect(me.schools.map((s) => s.id)).toEqual([A.school.id]);
    expect((await as({ ...A.teacher, schoolId: school.id }).get('/students')).status).toBe(403);
    expect((await as(A.teacher).put('/me/default-school').send({ schoolId: school.id })).status).toBe(403);
    expect((await as(A.teacher).get('/schools')).body.data.map((s) => s.id)).toEqual([A.school.id]);
    // They still log in for the other school, so they must keep a login.
    const none = await as(admin).patch(`/users/${A.teacher.user.id}`).send({ email: null });
    expect(none.status).toBe(403);
  });
});
