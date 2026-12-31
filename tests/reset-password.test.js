const { api, reset, close, makeSchool, m } = require('./helpers');
const resetPassword = require('../scripts/reset-password');

afterAll(close);
const login = (identifier, password) => api().post('/api/v1/auth/login').send({ identifier, password });

test('an owner who forgot the password gets a temporary one on the server, by phone, email or login name', async () => {
  await reset();
  const A = await makeSchool('A');
  await A.owner.user.update({ phone: '9876500001', username: 'olga.a', failedLoginCount: 5, lockedUntil: new Date(Date.now() + 600000) });
  for (const id of ['+91 98765 00001', 'Olga.A', A.owner.user.email]) {
    const said = await resetPassword(id);
    const password = said.match(/temporary password (\S+)/)[1];
    const res = await login(id, password);
    expect(res.status).toBe(200);
    expect(res.body.data.user.mustChangePassword).toBe(true);
  }
  expect((await login('olga.a', 'password123')).status).toBe(401);
  await expect(resetPassword('nobody')).rejects.toThrow('Nothing was changed');
  expect((await login(A.admin.user.email, 'password123')).status).toBe(200); // nobody else is touched
  expect(await m.User.count({ where: { mustChangePassword: true } })).toBe(1);
});
