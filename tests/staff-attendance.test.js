const ExcelJS = require('exceljs');
const { api, as, reset, close, makeSchool, today, m } = require('./helpers');
const { addDays } = require('../src/utils/dates');
const { plainSerial, readPunches, readPeople, fetchCommands, zoneOf } = require('../src/modules/staff-attendance/machine');
const fk = require('../src/modules/staff-attendance/fk');
const { dayOf } = require('../src/modules/staff-attendance/staffAttendance.service');

let A;
let B;
beforeAll(async () => {
  await reset();
  A = await makeSchool('A');
  B = await makeSchool('B');
});
afterAll(close);

// What a machine says, in its own words.
const ask = (path) => api().get(`/iclock/${path}`).set('User-Agent', 'iClock Proxy/1.09');
const send = (path, body) => api().post(`/iclock/${path}`).set('Content-Type', 'text/plain').send(body);
const base = '/staff-attendance';
let count = 0;
async function connect(S, name = 'Main gate') {
  const serial = `TEST${(count += 1)}00${S.school.id}`;
  const { body, status } = await as(S.admin).post(`${base}/machines`).send({ name, serial });
  expect(status).toBe(201);
  return { serial, id: body.data.id };
}
const people = async (S, query = '') => (await as(S.admin).get(`${base}/people${query}`)).body;
const register = async (S, from, to = from, more = '') => (await as(S.admin).get(`${base}?from=${from}&to=${to}${more}`)).body.data;
const link = (S, links) => as(S.admin).put(`${base}/people`).send({ links });
const day = addDays(today(), -3);

describe('the language of the machine', () => {
  test('reads punches, and says how many lines it did not understand', () => {
    expect(readPunches('1\t2026-12-30 09:58:11\t0\t1\t0\t0\r\n2\t2026-12-30T10:00\n\n3\t2026-02-31 09:00:00\nrubbish\n4\t2026-12-30 25:00:00\n')).toEqual({
      lines: 5,
      punches: [
        { number: '1', at: '2026-12-30 09:58:11' },
        { number: '2', at: '2026-12-30 10:00:00' },
      ],
    });
  });
  test('reads names only', () => {
    expect(readPeople('OPLOG 4\t0\nUSER PIN=7\tName=Asha Patel\tPasswd=secret\tCard=1\nUSER PIN=8\tName=\nFP PIN=7\tTMP=AAAA')).toEqual([
      { number: '7', name: 'Asha Patel' },
    ]);
  });
  test('asks for all days without a gap, newest first', () => {
    const [first, ...rest] = fetchCommands('2026-03-05');
    expect(first).toBe('C:1:DATA QUERY USERINFO');
    const ranges = rest.map((c) => /StartTime=(\S+) 00:00:00\tEndTime=(\S+) 23:59:59$/.exec(c).slice(1));
    expect(ranges[0]).toEqual(['2026-03-01', '2026-03-31']);
    expect(ranges.at(-1)).toEqual(['2023-01-01', '2023-12-31']);
    for (let i = 1; i < ranges.length; i += 1) expect(addDays(ranges[i][1], 1)).toBe(ranges[i - 1][0]);
  });
  test('zones and serial numbers', () => {
    expect([zoneOf('Asia/Kolkata'), zoneOf('Asia/Dubai'), plainSerial(' ab 12c ')]).toEqual([330, 4, 'AB12C']);
  });
  test('the first punch is in, the last is out; a finger held on twice counts once', () => {
    expect(dayOf(['09:58:11', '09:58:40', '13:01:00', '13:40:00', '17:31:05'])).toEqual({
      in: '09:58',
      out: '17:31',
      between: ['13:01', '13:40'],
      minutes: 453,
    });
    expect(dayOf(['09:58:11', '09:58:15'])).toEqual({ in: '09:58', out: null, between: [], minutes: null });
  });
});

test('a machine is added, sends names and punches, and its people are linked with the staff', async () => {
  expect((await ask('cdata?SN=NOBODY1&options=all')).status).toBe(404);
  const { serial, id } = await connect(A);
  const state = async () => (await as(A.admin).get(`${base}/machines`)).body.data.find((x) => x.id === id);
  expect(await state()).toMatchObject({ connected: false, lastSeenAt: null, people: 0, fetching: true });

  const hello = await ask(`cdata?SN=${serial}&options=all&pushver=2.4.1&language=69`);
  expect(hello.status).toBe(200);
  expect(hello.text).toMatch(new RegExp(`^GET OPTION FROM: ${serial}\n`));
  expect(hello.text).toMatch(/\nATTLOGStamp=0\n[^]*\nTimeZone=330\nRealtime=1\n/);
  expect(Number(hello.headers['content-length'])).toBe(hello.text.length);

  // One question each time it calls.
  expect((await ask(`getrequest?SN=${serial}`)).text).toBe('C:1:DATA QUERY USERINFO\n');
  expect((await ask(`getrequest.aspx?SN=${serial}`)).text).toMatch(/^C:2:DATA QUERY ATTLOG/);
  expect((await send(`devicecmd?SN=${serial}`, 'ID=1&Return=0&CMD=DATA')).text).toBe('OK');

  expect((await send(`cdata?SN=${serial}&table=OPERLOG`, `USER PIN=1\tName=${A.teacher.user.name}\tPasswd=secret\nFP PIN=1\tTMP=AAAA\n`)).text).toBe('OK: 2');
  const log = `1\t${day} 09:58:11\t0\t1\r\n1\t${day} 18:31:40\t1\t1\r\n1\t${day} 13:00:00\t0\t1\r\n2\t${day} 10:05:00\t0\t15\r\nrubbish\r\n`;
  expect((await send(`cdata?SN=${serial}&table=ATTLOG&Stamp=77`, log)).text).toBe('OK: 5');
  expect((await send(`cdata?SN=${serial}&table=ATTLOG&Stamp=77`, log)).text).toBe('OK: 5'); // again after a lost answer
  expect((await ask(`cdata?SN=${serial}&options=all`)).text).toMatch(/\nATTLOGStamp=77\n/);
  expect(await state()).toMatchObject({
    connected: true,
    people: 2,
    punches: 4,
    lastPunchAt: `${day}T18:31`,
    clockAhead: false,
    problem: '1 of 5 punches not understood',
  });

  // Nobody is linked: nobody came, and the names of the machine say who it may be.
  expect((await register(A, day)).staff.every((p) => !p.linked && !p.days[day])).toBe(true);
  const { data, meta } = await people(A, '?show=open');
  expect(meta.total).toBe(2);
  expect(data).toMatchObject([
    { number: '1', name: A.teacher.user.name, suggestion: { id: A.teacher.user.id }, lastPunchAt: `${day}T18:31` },
    { number: '2', name: '', suggestion: null },
  ]);
  expect(JSON.stringify(data)).not.toContain('secret');

  expect((await link(A, [{ id: data[0].id, userId: A.teacher.user.id }, { id: data[1].id, userId: A.teacher2.user.id }])).status).toBe(200); // prettier-ignore
  const { staff, days } = await register(A, addDays(day, -1), day);
  const of = (S) => staff.find((p) => p.userId === S.user.id);
  expect(of(A.teacher)).toMatchObject({
    linked: true,
    role: 'teacher',
    days: { [day]: { in: '09:58', between: ['13:00'], out: '18:31', minutes: 513 } },
    totals: { came: 1, absent: 0 },
  });
  expect(of(A.teacher2).days).toEqual({ [day]: { in: '10:05', out: null, between: [], minutes: null } });
  expect(of(A.admin)).toMatchObject({ linked: false, days: {} });
  expect(days.map((d) => d.known)).toEqual([false, true]);

  // A new name on the machine keeps the link.
  await send(`cdata?SN=${serial}&table=OPERLOG`, 'USER PIN=1\tName=Somebody Else\n');
  expect((await people(A, '?show=linked')).data.find((p) => p.number === '1')).toMatchObject({ name: 'Somebody Else', userId: A.teacher.user.id });

  // Not one of the staff, and nobody again.
  await link(A, [{ id: data[1].id, userId: null, ignored: true }]);
  expect((await people(A, '?show=open')).meta.total).toBe(0);
  expect((await register(A, day)).staff.find((p) => p.userId === A.teacher2.user.id).linked).toBe(false);
});

test('absent is said only when it can be known', async () => {
  const S = await makeSchool('C');
  await S.school.update({ weeklyOffs: [] });
  const { serial } = await connect(S);
  const at = (n) => addDays(today(), n);
  // Two came six days ago, one five days ago, nobody (or no machine) four days ago, one three days ago, which is a holiday.
  await send(
    `cdata?SN=${serial}&table=ATTLOG`,
    [`1\t${at(-6)} 09:00:00`, `2\t${at(-5)} 09:00:00`, `1\t${at(-3)} 09:00:00`, `1\t${at(-2)} 09:00:00`].join('\n'),
  );
  await m.Holiday.create({ schoolId: S.school.id, date: at(-3), name: 'Fest' });
  const { data } = await people(S);
  await link(S, [{ id: data[0].id, userId: S.teacher.user.id }, { id: data[1].id, userId: S.teacher2.user.id }]); // prettier-ignore
  const { staff } = await register(S, at(-7), at(1));
  const daysOf = (x) => staff.find((p) => p.userId === x.user.id).days;
  expect(Object.entries(daysOf(S.teacher)).map(([d, x]) => [d, x.absent ?? x.in])).toEqual([[at(-6), '09:00'], [at(-5), true], [at(-3), '09:00'], [at(-2), '09:00']]); // prettier-ignore
  expect(Object.entries(daysOf(S.teacher2)).map(([d, x]) => [d, x.absent ?? x.in])).toEqual([[at(-5), '09:00'], [at(-2), true]]); // prettier-ignore

  // Somebody who left is there for the time before.
  await S.teacher.user.update({ status: 'inactive' });
  expect((await register(S, at(-6))).staff.some((p) => p.userId === S.teacher.user.id)).toBe(true);
  expect((await register(S, at(-5))).staff.some((p) => p.userId === S.teacher.user.id)).toBe(false);

  // One person, and the Excel files.
  expect((await register(S, at(-7), at(0), `&userId=${S.teacher2.user.id}`)).staff).toHaveLength(1);
  const res = await as(S.admin)
    .get(`${base}?from=${at(-7)}&to=${at(0)}&format=xlsx`)
    .buffer()
    .parse((r, done) => {
      const parts = [];
      r.on('data', (x) => parts.push(x)).on('end', () => done(null, Buffer.concat(parts)));
    });
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(res.body);
  expect(book.worksheets.map((w) => w.name)).toEqual(['Register', 'All days']);
  expect(book.getWorksheet('All days').getRow(2).values.slice(1, 4)).toEqual([at(-6), 'Teacher C', '09:00']);
});

describe('a machine that speaks FKWeb', () => {
  // As it calls: a POST without a path, everything in the headers, and pictures after the JSON.
  const call = (serial, code, data, more = {}) => {
    const body = data ? Buffer.concat([fk.frame(data), Buffer.from([4, 0, 0, 0, 0xff, 0xd8, 0x7b, 0x7d])]) : Buffer.alloc(0);
    return api()
      .post('/')
      .set({ request_code: code, dev_id: serial, trans_id: '77', 'Content-Type': 'application/octet-stream', ...more })
      .send(body)
      .buffer()
      .parse((r, done) => {
        const parts = [];
        r.on('data', (x) => parts.push(x)).on('end', () => done(null, Buffer.concat(parts)));
      });
  };
  const said = (res) => [res.status, res.headers.response_code, res.headers.cmd_code, fk.readJson(res.body)];

  test('is asked for its old punches, sends new ones, and tells the names of new numbers', async () => {
    const S = await makeSchool('F');
    expect((await call('CLOUD0000X', 'receive_cmd')).status).toBe(404);
    const { serial, id } = await connect(S);
    const [status, code, command, data] = said(await call(serial, 'receive_cmd', { fk_name: 'fk_device', fk_time: '20261231105834' }));
    expect([status, code, command]).toEqual([200, 'OK', 'GET_LOG_DATA']);
    expect(data).toEqual({ begin_time: expect.stringMatching(/^\d{4}0101000000$/), end_time: expect.stringMatching(/235959$/) });
    expect(said(await call(serial, 'receive_cmd'))).toEqual([200, 'ERROR_NO_CMD', undefined, null]);

    const at = (time) => `${day.replaceAll('-', '')}${time}`;
    const punch = (time, more) =>
      call(serial, 'realtime_glog', {
        fk_bin_data_lib: 'FKDataHS102',
        user_id: '12',
        io_time: at(time),
        verify_mode: ['FACE'],
        io_mode: 1,
        log_image: 'BIN_1',
        ...more,
      });
    const first = await punch('095811');
    expect([first.headers.response_code, first.headers.trans_id, first.headers['content-length']]).toEqual(['OK', '77', '0']);
    await punch('095811'); // sent again
    await punch('181500');
    await punch('100000', { user_id: '0' }); // somebody it does not know
    // The new number has no name yet: it is asked for it, once.
    expect(said(await call(serial, 'receive_cmd')).slice(2)).toEqual(['GET_USER_INFO', { user_id: '12' }]);
    expect(said(await call(serial, 'receive_cmd'))[1]).toBe('ERROR_NO_CMD');
    await call(
      serial,
      'send_cmd_result',
      { user_id: '12', user_name: 'Asha Patel', enroll_data_array: [{ backup_number: 0, enroll_data: 'BIN_1' }] },
      { cmd_return_code: 'OK' },
    );
    await call(serial, 'realtime_enroll_data', { user_id: '13', user_name: 'राहुल', user_privilege: 'USER' });
    // Old punches as a list.
    await call(serial, 'send_cmd_result', { log_count: 1, log_array: [{ user_id: 13, io_time: at('090000') }] }, { cmd_return_code: 'OK' });

    const { data: found } = await people(S);
    expect(found.map((p) => [p.number, p.name, p.lastPunchAt])).toEqual([
      ['12', 'Asha Patel', `${day}T18:15`],
      ['13', 'राहुल', `${day}T09:00`],
    ]);
    await link(S, [{ id: found[0].id, userId: S.teacher.user.id }]);
    expect((await register(S, day)).staff.find((p) => p.userId === S.teacher.user.id).days[day]).toMatchObject({ in: '09:58', out: '18:15' });
    const [state] = (await as(S.admin).get(`${base}/machines`)).body.data;
    expect(state).toMatchObject({ id, connected: true, punches: 3, people: 2 });
  });

  test('other names for the fields, and people without a name, are understood too', async () => {
    const S = await makeSchool('G');
    const { serial } = await connect(S);
    await call(serial, 'realtime_enroll_data', { user_id: '7', user_name: '', user_privilege: 'USER' });
    await call(serial, 'realtime_glog', { userId: 7, time: `${day} 09:15:30`, mode: 1 });
    await call(serial, 'realtime_glog', { enroll_id: '00000008', ioTime: `${day}T10:00` });
    await call(serial, 'realtime_glog', { logs: [{ UserID: '7', IOTime: `${day.replaceAll('-', '')}170000` }] });
    expect((await people(S)).data.map((p) => [p.number, p.name, p.lastPunchAt])).toEqual([
      ['7', '', `${day}T17:00`],
      ['00000008', '', `${day}T10:00`],
    ]);
    expect((await as(S.admin).get(`${base}/machines`)).body.data[0]).toMatchObject({ punches: 3, problem: null });
  });

  test('names that did not come are asked for again, and are found in every form of an answer', async () => {
    const S = await makeSchool('H');
    const { serial, id } = await connect(S);
    const problem = async () => (await m.StaffMachine.findByPk(id)).problem;
    await call(serial, 'receive_cmd'); // the old punches
    for (const n of [1001, 1002, 1003, 1004]) await call(serial, 'realtime_glog', { user_id: String(n), io_time: `${day.replaceAll('-', '')}090000` });
    const ask = async () => {
      const res = await call(serial, 'receive_cmd');
      return [fk.readJson(res.body)?.user_id, { trans_id: res.headers.trans_id, cmd_return_code: 'OK' }];
    };
    const asked = [await ask(), await ask(), await ask(), await ask()];
    expect(asked.map(([number]) => number)).toEqual(['1001', '1002', '1003', '1004']);
    expect(new Set(asked.map(([, head]) => head.trans_id)).size).toBe(4);
    expect((await ask())[0]).toBeUndefined();

    // Without its number, inside something else, or cut off in the middle of a photo, with more parts to follow.
    await call(serial, 'send_cmd_result', { user_name: 'Asha' }, asked[0][1]);
    await call(serial, 'send_cmd_result', { user_info: { UserName: 'Ravi' }, department: { id: 3, name: 'Office' } }, asked[1][1]);
    const cut = Buffer.from('{"user_id":"1003", "user_name":"Leela \\u0915", "user_photo":"FFD8FFE0');
    const length = Buffer.alloc(4);
    length.writeUInt32LE(90000);
    const part = (body, blk_no) =>
      api()
        .post('/')
        .set({ request_code: 'send_cmd_result', dev_id: serial, 'Content-Type': 'application/octet-stream', blk_no, ...asked[2][1] })
        .send(body);
    await part(Buffer.concat([length, cut]), '1');
    await part(Buffer.from([0xff, 1, 2, 3]), '2');
    await part(Buffer.from([0xff, 1, 2, 3]), '0');
    expect(await problem()).toBeNull();
    // It says no: that stands beside the machine.
    await call(serial, 'send_cmd_result', null, { ...asked[3][1], cmd_return_code: 'ERROR_NO_USER' });
    expect(await problem()).toBe('send_cmd_result ERROR_NO_USER: 0 bytes');
    const names = async () => (await people(S)).data.map((p) => [p.number, p.name]).sort();
    expect(await names()).toEqual([
      ['1001', 'Asha'],
      ['1002', 'Ravi'],
      ['1003', 'Leela क'],
      ['1004', ''],
    ]);

    // Only the one without a name is asked for again, after a while.
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60000);
    const [again, head] = await ask();
    now.mockRestore();
    expect(again).toBe('1004');
    await call(serial, 'send_cmd_result', { users: [{ user_id: '1004', user_name: 'Meera' }] }, head);
    expect((await names())[3]).toEqual(['1004', 'Meera']);
    expect((await ask())[0]).toBeUndefined();
  });

  test('says what it sent when that is not understood, without who it is about', async () => {
    const { serial, id } = await connect(A, 'Other');
    const problem = async () => (await m.StaffMachine.findByPk(id)).problem;
    expect((await call(serial, 'realtime_glog', { user_id: '5', io_time: 'yesterday' })).headers.response_code).toBe('OK');
    expect(await problem()).toBe('realtime_glog: user_id=9, io_time=aaaaaaaaa');
    await call(serial, 'send_cmd_result', { log_count: 40, one_log_size: 12, log_array: 'BIN_1' }, { cmd_return_code: 'OK', dev_model: 'N-F22' });
    expect(await problem()).toBe('send_cmd_result: log_count=99, one_log_size=99, log_array=aaa_9');
    await call(serial, 'realtime_door_status', { who: 'Asha 12', list: [1, 2], more: { a: 1 } });
    expect(await problem()).toBe('realtime_door_status: who=aaaa 99, list=[2], more={a}');
    // Later parts of a photo are no news.
    await call(serial, 'realtime_glog', null, { blk_no: '2' });
    expect(await problem()).toContain('door');
    expect((await api().post('/iclock/fk').set({ request_code: 'realtime_glog', dev_id: serial }).send(Buffer.from('rubbish'))).status).toBe(200);
  });
});

test('a machine that is removed is refused, its attendance stays, and it can come back', async () => {
  const { serial, id } = await connect(A, 'Back door');
  await send(`cdata?SN=${serial}&table=ATTLOG`, `5\t${day} 08:00:00`);
  const person = (await people(A, '?show=open')).data.find((p) => p.machine === 'Back door');
  await link(A, [{ id: person.id, userId: A.owner.user.id }]);
  expect((await as(A.admin).delete(`${base}/machines/${id}`)).status).toBe(204);
  expect((await send(`cdata?SN=${serial}&table=ATTLOG`, `5\t${day} 18:00:00`)).status).toBe(404);
  const came = async () => (await register(A, day)).staff.find((p) => p.userId === A.owner.user.id).days[day];
  expect(await came()).toMatchObject({ in: '08:00', out: null });
  expect((await people(A)).data.some((p) => p.id === person.id)).toBe(false);
  expect((await as(A.admin).post(`${base}/machines`).send({ name: 'Back door', serial: serial.toLowerCase() })).body.data.id).toBe(id);
  await send(`cdata?SN=${serial}&table=ATTLOG`, `5\t${day} 18:00:00`);
  expect(await came()).toMatchObject({ in: '08:00', out: '18:00' });
});

test('one machine belongs to one school, and other schools and teachers see nothing', async () => {
  const { serial, id } = await connect(A, 'Hall');
  const again = await as(B.admin).post(`${base}/machines`).send({ name: 'Mine', serial });
  expect([again.status, again.body.error.code]).toEqual([409, 'MACHINE_TAKEN']);
  expect((await as(B.admin).post(`${base}/machines`).send({ name: 'Mine', serial: 'a/b' })).status).toBe(400);
  expect((await as(B.admin).patch(`${base}/machines/${id}`).send({ name: 'x' })).status).toBe(404);
  await send(`cdata?SN=${serial}&table=ATTLOG`, `9\t${day} 09:00:00`);
  const person = (await people(A, '?show=open')).data.find((p) => p.number === '9');
  expect((await link(B, [{ id: person.id, userId: B.teacher.user.id }])).status).toBe(404);
  expect((await link(A, [{ id: person.id, userId: B.teacher.user.id }])).status).toBe(404);
  expect((await people(B)).meta.total).toBe(0);
  expect((await as(B.admin).get(`${base}?from=${day}&to=${day}&userId=${A.teacher.user.id}`)).status).toBe(404);
  for (const url of [`${base}?month=${day.slice(0, 7)}`, `${base}/machines`, `${base}/people`]) expect((await as(A.teacher).get(url)).status).toBe(403);
});

test('what is not understood is written down without its content, and photos are not kept', async () => {
  const { serial, id } = await connect(A, 'Odd');
  const problem = async () => (await m.StaffMachine.findByPk(id)).problem;
  expect((await send(`cdata?SN=${serial}&table=ATTPHOTO`, 'PIN=1.jpg\0\0binary')).text).toBe('OK');
  expect((await ask(`ping?SN=${serial}`)).text).toBe('OK');
  expect(await problem()).toBe(null);
  expect((await send(`registry?SN=${serial}`, 'name=Asha')).text).toBe('OK');
  expect(await problem()).toBe('POST registry');
  await send(`cdata?SN=${serial}&table=rtlog`, 'time=2026-12-30 09:00:00\tpin=1');
  expect(await problem()).toBe('POST cdata rtlog');
  await send(`devicecmd?SN=${serial}`, 'ID=2&Return=-1004&CMD=DATA');
  expect(await problem()).toBe('question 2, answer -1004');
  await as(A.admin).patch(`${base}/machines/${id}`).send({ fetchAll: true });
  expect((await ask(`getrequest?SN=${serial}`)).text).toBe('C:1:DATA QUERY USERINFO\n');
  expect(await problem()).toBe(null);
});

test('5,000 punches at once', async () => {
  const S = await makeSchool('D');
  const { serial, id } = await connect(S);
  const lines = Array.from({ length: 6000 }, (_, i) => `${i % 60}\t${addDays(day, -Math.floor(i / 60))} 09:${String(i % 60).padStart(2, '0')}:00\t0\t1`);
  expect((await send(`cdata?SN=${serial}&table=ATTLOG`, lines.join('\n'))).text).toBe('OK: 6000');
  const [machine] = (await as(S.admin).get(`${base}/machines`)).body.data;
  expect(machine).toMatchObject({ id, people: 60, punches: 6000 });
  expect((await people(S, '?pageSize=25')).data).toHaveLength(25);
});
