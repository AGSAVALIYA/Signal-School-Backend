// Roles of the trust, and changed permissions of the built-in ones. Everybody in these tests is made up.
const { as, reset, close, makeSchool, makeUser, today, m } = require('./helpers');

let A;
let B;
beforeEach(async () => {
  await reset();
  A = await makeSchool('A');
  B = await makeSchool('B');
});
afterAll(close);

const roles = async (who) => (await as(who).get('/roles').expect(200)).body.data.roles;
const create = async (name, scope, permissions, who = A.owner) => as(who).post('/roles').send({ name, scope, permissions });
const give = (who, user, staffRoleId) => as(who).patch(`/users/${user.user.id}`).send({ staffRoleId });
const permissionsOf = async (who) => (await as(who).get('/me')).body.data.schools[0];
const sheet = () => `/attendance/sections/${A.s2.id}/${today()}`;

test('the built-in roles come with their standard; the owner is not to be changed', async () => {
  const list = await roles(A.admin);
  expect(list.map((r) => [r.role, r.people, r.mayGive])).toEqual([
    ['owner', 1, false],
    ['admin', 1, true],
    ['clerk', 0, true],
    ['teacher', 2, true],
    ['support', 0, true],
  ]);
  expect(list[0].permissions).toContain('org.manage');
  expect(list[3].permissions).toEqual(list[3].standard);
  await as(A.owner).put('/roles/owner').send({ permissions: [] }).expect(400);
  await as(A.teacher).get('/roles').expect(403);
});

test('only an owner changes roles, and only of the own trust', async () => {
  await as(A.admin).put('/roles/teacher').send({ permissions: [] }).expect(403);
  expect((await create('Helper', 'classes', [], A.admin)).status).toBe(403);
  const { id } = (await create('Helper', 'classes', ['diary.write'])).body.data;
  await as(B.owner).patch(`/roles/${id}`).send({ name: 'X', scope: 'classes', permissions: [] }).expect(404);
  await as(B.owner).delete(`/roles/${id}`).expect(404);
  expect((await give(B.owner, B.teacher, id)).status).toBe(400);
  expect((await roles(B.owner)).every((r) => !r.id)).toBe(true);
});

test('a changed built-in role counts at once for everybody who has it, and can go back to the standard', async () => {
  const usual = (await roles(A.owner)).find((r) => r.role === 'teacher').standard;
  await as(A.teacher).get(`/results?term=S1`).expect(200);
  await as(A.owner)
    .put('/roles/teacher')
    .send({ permissions: usual.filter((p) => p !== 'reports.view') })
    .expect(200);
  await as(A.teacher).get(`/results?term=S1`).expect(403);
  expect((await permissionsOf(A.teacher)).permissions).not.toContain('reports.view');
  await as(B.teacher).get(`/results?term=S1`).expect(200); // another trust
  // Only the difference is kept: a right that comes with a later version belongs to the role by itself.
  expect((await m.StaffRole.findOne({ where: { builtin: 'teacher' } })).permissions).toEqual({ 'reports.view': false });
  await as(A.owner).put('/roles/teacher').send({ permissions: usual }).expect(200);
  await as(A.teacher).get(`/results?term=S1`).expect(200);
  expect(await m.StaffRole.count()).toBe(0);
});

test('an own role for one class: only what is ticked, only the own classes', async () => {
  const { id } = (await create('Assistant teacher', 'classes', ['attendance.write'])).body.data;
  expect((await give(A.admin, A.teacher, id)).status).toBe(200);
  expect(await permissionsOf(A.teacher)).toMatchObject({ role: 'teacher', roleName: 'Assistant teacher', permissions: ['attendance.write'] });
  const row = (s) => ({ rows: [{ studentId: s.student.id, status: 'P' }] });
  expect((await as(A.teacher).put(`/attendance/sections/${A.s1.id}/${today()}`).send(row(A.students[0]))).status).not.toBe(403);
  await as(A.teacher).put(sheet()).send(row(A.students[3])).expect(403);
  await as(A.teacher).put('/marks').send({ subjectId: A.maths.id, term: 'S1', entries: [] }).expect(403);
  // Seen in the list of staff, and still somebody who can be class teacher.
  const { data } = (await as(A.admin).get('/users?role=teacher')).body;
  expect(data.find((u) => u.id === A.teacher.user.id)).toMatchObject({ role: 'teacher', roleName: 'Assistant teacher', staffRoleId: id });
});

test('an own role for the whole school works in every class, without the rights of a principal', async () => {
  const { id } = (await create('Coordinator', 'school', ['attendance.write', 'marks.write', 'reports.view'])).body.data;
  await give(A.owner, A.teacher2, id).expect(200);
  expect(await permissionsOf(A.teacher2)).toMatchObject({ role: 'clerk', roleName: 'Coordinator' });
  const body = (await as(A.teacher2).get(sheet())).body.data;
  expect(['OTHER_CLASS', 'VIEW_ONLY']).not.toContain(body.lockReason);
  await as(A.teacher2).put('/marks').send({ subjectId: A.maths.id, term: 'S1', entries: [] }).expect(200);
  await as(A.teacher2).get('/users/1').expect(403);
  await as(A.teacher2).post('/students').send({ name: 'X', classSectionId: A.s1.id }).expect(403);
  // Moved to "only the own classes", the people with it follow.
  await as(A.owner)
    .patch(`/roles/${id}`)
    .send({ name: 'Coordinator', scope: 'classes', permissions: ['marks.write'] })
    .expect(200);
  await as(A.teacher2).put('/marks').send({ subjectId: A.maths.id, term: 'S1', entries: [] }).expect(403);
});

test('days that are locked for teachers can be opened to a role', async () => {
  await A.school.update({ attendanceEditDays: 0, weeklyOffs: [] });
  const { id } = (await create('Office plus', 'school', ['attendance.write'])).body.data;
  await give(A.owner, A.teacher2, id).expect(200);
  const old = `/attendance/sections/${A.s1.id}/${A.year.startDate}`;
  expect((await as(A.teacher2).get(old)).body.data.lockReason).toBe('ATTENDANCE_LOCKED');
  await as(A.owner)
    .patch(`/roles/${id}`)
    .send({ name: 'Office plus', scope: 'school', permissions: ['attendance.write', 'attendance.override'] })
    .expect(200);
  expect((await as(A.teacher2).get(old)).body.data.lockReason).toBeNull();
});

test('a teacher who may change the plan does so for the own classes only', async () => {
  const usual = (await roles(A.owner)).find((r) => r.role === 'teacher').standard;
  await as(A.owner)
    .put('/roles/teacher')
    .send({ permissions: [...usual, 'syllabus.edit'] })
    .expect(200);
  const other = await m.Subject.create({ schoolId: A.school.id, academicYearId: A.year.id, classSectionId: A.s2.id, name: 'Maths' });
  const topics = [{ id: A.topic.id, month: 6, content: 'Counting' }];
  await as(A.teacher).put(`/syllabus/subjects/${A.maths.id}`).send({ topics }).expect(200);
  await as(A.teacher).put(`/syllabus/subjects/${other.id}`).send({ topics: [] }).expect(403);
  await as(A.teacher)
    .put(`/syllabus/subjects/${A.maths.id}`)
    .send({ topics, alsoFor: [other.id] })
    .expect(403);
});

test('whoever only manages staff cannot get more power: not by giving a role, not through an account', async () => {
  const { id } = (await create('Staff manager', 'school', ['users.manage'])).body.data;
  const strong = (await create('Deputy', 'school', ['users.manage', 'school.manage'])).body.data;
  const manager = await makeUser(A.org, A.school, 'clerk', 'Mira Manager', {});
  await give(A.owner, manager, id).expect(200);
  // Principals and the deputy run more of the school than the manager.
  await as(manager).post(`/users/${A.admin.user.id}/reset-password`).expect(403);
  await as(manager).patch(`/users/${A.admin.user.id}`).send({ phone: '9876500009' }).expect(403);
  await as(manager).patch(`/users/${A.teacher.user.id}`).send({ role: 'admin' }).expect(403);
  await as(manager).patch(`/users/${A.teacher.user.id}`).send({ role: 'owner' }).expect(403);
  expect((await give(manager, A.teacher, strong.id)).status).toBe(403);
  await as(manager).post('/users').send({ name: 'New', role: 'admin', email: 'new@t.test' }).expect(403);
  await as(manager).post('/users').send({ name: 'New', staffRoleId: strong.id, email: 'new@t.test' }).expect(403);
  expect((await give(manager, manager, strong.id)).status).toBe(403); // the own role: never
  // Teachers are theirs to manage.
  await as(manager).post(`/users/${A.teacher.user.id}/reset-password`).expect(200);
  await as(manager).post('/users').send({ name: 'New', role: 'teacher', email: 'new@t.test' }).expect(201);
  expect((await roles(manager)).filter((r) => r.mayGive).map((r) => r.name ?? r.role)).toEqual(['clerk', 'teacher', 'support', 'Staff manager']);
});

test('names are given once, wrong rights are refused, a role in use stays', async () => {
  const made = await create('Helper', 'classes', ['diary.write']);
  expect(made.status).toBe(201);
  expect((await create('helper', 'school', [])).body.error.fields).toEqual({ name: 'DUPLICATE' });
  expect((await create('Strong helper', 'classes', ['users.manage'])).status).toBe(400);
  expect((await create('Owner two', 'school', ['org.manage'])).status).toBe(400);
  const { id } = made.body.data;
  await give(A.owner, A.teacher, id).expect(200);
  expect((await as(A.owner).delete(`/roles/${id}`)).body.error.code).toBe('IN_USE');
  await as(A.owner).patch(`/users/${A.teacher.user.id}`).send({ role: 'teacher' }).expect(200); // back to the built-in one
  expect((await permissionsOf(A.teacher)).roleName).toBeNull();
  await as(A.owner).delete(`/roles/${id}`).expect(204);
});
