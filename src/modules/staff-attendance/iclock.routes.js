const express = require('express');
const m = require('../../db/models');
const logger = require('../../utils/logger');
const { todayIn } = require('../../utils/dates');
const fk = require('./fk');
const { plainSerial, readPunches, readPeople, fetchCommands, optionsFor } = require('./machine');

// Where attendance machines call, every few seconds: `/iclock/…`, an address that is fixed in them. They have no password and only say
// their serial number, so nothing about anybody is ever told to them, and one that was not added is refused. Many of them cannot
// do https, follow a redirect or read an answer without its length. No audit rows: this is the machine's own log.
const router = express.Router();
const SEEN = 20000; // `last_seen_at` is written this often
const WIDE = 5000; // punches in one statement

const say = (res, text, status = 200) => res.status(status).set('Cache-Control', 'no-store').type('text/plain').send(text);
const change = (machine, values) => m.StaffMachine.update(values, { where: { id: machine.id } });

// Serial numbers that called and are in no school, for the log: once in ten minutes each.
const strangers = new Map();
function stranger(serial) {
  if ((strangers.get(serial) ?? 0) > Date.now() - 600000) return;
  if (strangers.size > 500) strangers.clear();
  strangers.set(serial, Date.now());
  logger.warn({ serial }, 'an attendance machine called that was not added');
}

router.use(async (req, res, next) => {
  const serial = plainSerial(req.query.SN ?? req.query.sn ?? req.headers.dev_id ?? '');
  const machine =
    /^[\w-]{1,60}$/.test(serial) &&
    (await m.StaffMachine.findOne({ where: { serial, removedAt: null }, include: [{ model: m.School, attributes: ['timezone', 'status'] }] }));
  if (!machine || machine.School.status !== 'active') {
    if (/^[\w-]{1,60}$/.test(serial)) stranger(serial);
    return say(res, 'Unknown machine', 404);
  }
  req.machine = machine;
  if (!machine.lastSeenAt || Date.now() - machine.lastSeenAt.getTime() > SEEN) await change(machine, { lastSeenAt: new Date() });
  return next();
});
router.use(express.raw({ type: () => true, limit: '16mb' }));

// Some ask for `cdata.aspx`.
const what = (req) =>
  req.path
    .slice(1)
    .toLowerCase()
    .replace(/\.aspx$/, '');

router.get('/{*any}', async (req, res) => {
  const { machine } = req;
  const asked = what(req);
  if (asked === 'cdata') return say(res, optionsFor(machine, machine.School.timezone));
  if (asked === 'getrequest') {
    const [next, ...later] = machine.fetchAll ? fetchCommands(todayIn(machine.School.timezone)) : machine.commands;
    if (next) {
      await change(machine, { fetchAll: false, commands: later, ...(machine.fetchAll && { problem: null }) });
      return say(res, `${next}\n`);
    }
  } else if (asked !== 'ping') await unknown(req);
  return say(res, 'OK');
});

// Not every maker keeps to the same words. What was asked (never what was in it) stands beside the machine, so that somebody can help.
async function unknown(req) {
  const table = String(req.query.table ?? '').replace(/[^\w-]/g, '');
  const problem = `${req.method} ${what(req)} ${table}`.trim().slice(0, 100);
  if (problem === req.machine.problem) return;
  logger.warn({ machine: req.machine.id, asked: problem, bytes: req.body?.length }, 'an attendance machine sent something unknown');
  await change(req.machine, { problem });
}

const people = (machine, rows) =>
  m.MachinePerson.bulkCreate(
    rows.map((p) => ({ name: '', ...p, machineId: machine.id, schoolId: machine.schoolId })),
    { conflictAttributes: ['machineId', 'number'], ...(rows[0]?.name ? { updateOnDuplicate: ['name', 'updatedAt'] } : { ignoreDuplicates: true }) },
  );

// Keeps punches, each once, and people it has not said a name for. Returns the numbers that are new.
async function save(machine, punches) {
  const numbers = [...new Set(punches.map((p) => p.number))];
  if (!numbers.length) return [];
  const known = new Set(
    (await m.MachinePerson.findAll({ where: { machineId: machine.id, number: numbers }, attributes: ['number'], raw: true })).map((p) => p.number),
  );
  const fresh = numbers.filter((number) => !known.has(number));
  if (fresh.length)
    await people(
      machine,
      fresh.map((number) => ({ number })),
    );
  for (let i = 0; i < punches.length; i += WIDE)
    await m.sequelize.query(
      `INSERT INTO machine_punches (machine_id, number, at) SELECT :machine, x.number, x.at FROM json_to_recordset(:rows) AS x(number text, at timestamp)
       ON CONFLICT DO NOTHING`,
      { replacements: { machine: machine.id, rows: JSON.stringify(punches.slice(i, i + WIDE)) } },
    );
  return fresh;
}

// ---- Machines that speak FKWeb (fk.js) ----
// The answer is in the headers; only a question for the machine has a body.
const answer = (res, code, headers = {}, body = Buffer.alloc(0)) =>
  res
    .status(200)
    .set({ 'Cache-Control': 'no-store', 'Content-Type': 'application/octet-stream', response_code: code, ...headers })
    .send(body);

// Something that could not be used: how it looks, never what it says, stands beside the machine and in the log, each kind once in a while.
const seen = new Map();
async function odd({ machine, headers, body }, asked, data) {
  const code = String(headers.cmd_return_code ?? '').replace(/[^\w-]/g, '');
  const problem = `${asked}${code && code !== 'OK' ? ` ${code}` : ''}: ${fk.shapeOf(data, body)}`.slice(0, 480);
  if ((seen.get(`${machine.id}${problem}`) ?? 0) > Date.now() - 600000) return;
  if (seen.size > 500) seen.clear();
  seen.set(`${machine.id}${problem}`, Date.now());
  const said = Object.fromEntries(
    ['trans_id', 'blk_no', 'blk_len', 'dev_model', 'cmd_return_code', 'content-type'].map((k) => [k, String(headers[k] ?? '').slice(0, 60)]),
  );
  logger.warn({ machine: machine.id, asked, ...said, bytes: body?.length, looks: problem }, 'an attendance machine sent something unknown');
  await change(machine, { problem });
}

// Names of the numbers that have none are asked for one by one, again after a while when no answer brought one: it may have been busy, or somebody
// types the name later. Kept in memory: after a restart it asks once more.
const WAIT = [0, 2 * 60000, 3600000]; // before the first, second and third question; then once a day
const asking = new Map(); // `machine number` → { times, at }
const questions = new Map(); // `machine trans_id` → number
const parts = new Set(); // what came in part so far
async function nextName(machine) {
  const nameless = await m.MachinePerson.findAll({ where: { machineId: machine.id, name: '' }, attributes: ['number'], order: ['id'], raw: true });
  const due = nameless.find(({ number }) => {
    const before = asking.get(`${machine.id} ${number}`);
    return !before || Date.now() - before.at > (WAIT[before.times] ?? 86400000);
  });
  if (!due) return null;
  const key = `${machine.id} ${due.number}`;
  if (asking.size > 5000) asking.clear();
  asking.set(key, { times: (asking.get(key)?.times ?? 0) + 1, at: Date.now() });
  return fk.askName(due.number);
}

let lastTrans = 0;
router.post('/fk', async (req, res) => {
  const { machine, body } = req;
  const { request_code: asked, trans_id: trans = '' } = req.headers;
  const done = () => answer(res, 'OK', { trans_id: trans });
  const data = fk.readJson(body);
  if (asked === 'receive_cmd') {
    // It asks every few seconds whether there is a question: first for its old punches, then for the names of the numbers that have none.
    if (machine.fetchAll) for (const key of asking.keys()) if (key.startsWith(`${machine.id} `)) asking.delete(key);
    const next = machine.fetchAll ? fk.askPunches(todayIn(machine.School.timezone)) : await nextName(machine);
    if (machine.fetchAll || machine.commands.length) await change(machine, { fetchAll: false, commands: [], ...(machine.fetchAll && { problem: null }) });
    if (!next) return answer(res, 'ERROR_NO_CMD', { trans_id: trans });
    lastTrans = Math.max(lastTrans + 1, Date.now() % 1000000000);
    if (questions.size > 500) questions.clear();
    if (next.data.user_id) questions.set(`${machine.id} ${lastTrans}`, next.data.user_id);
    logger.info({ machine: machine.id, question: next.code }, 'an attendance machine was asked');
    return answer(res, 'OK', { trans_id: String(lastTrans), cmd_code: next.code }, fk.frame(next.data));
  }
  const block = Number(req.headers.blk_no ?? 0);
  if (['realtime_glog', 'realtime_enroll_data', 'send_cmd_result'].includes(asked)) {
    // One log, or a list of them; or somebody it knows, with or without a name.
    const list = [data?.log_array, data?.logs, data?.records].find(Array.isArray);
    const punches = (list ?? [data]).map(fk.readPunch).filter(Boolean);
    const about = asked === 'send_cmd_result' ? questions.get(`${machine.id} ${trans}`) : undefined;
    const persons = punches.length ? [] : fk.readPersons(data, about);
    const named = persons.filter((p) => p.name);
    await save(machine, punches);
    if (persons.length) await people(machine, named.length ? named : persons);
    // Something long comes in parts, 1, 2, … and 0 for the last: after the first they are pictures and fingerprints. A name that was asked for
    // and did not come is worth a word too.
    const whole = `${machine.id} ${asked} ${trans}`;
    const later = block > 1 || (block === 0 && parts.delete(whole));
    if (parts.size > 500) parts.clear();
    if (block > 0) parts.add(whole);
    const useless = !punches.length && (!persons.length || asked === 'realtime_glog' || (about && !named.length));
    if (useless && !later) await odd(req, asked, data);
    return done();
  }
  await odd(
    req,
    String(asked)
      .replace(/[^\w-]/g, '')
      .slice(0, 60),
    data,
  );
  return done();
});

// What it knows how to send and nobody here needs: what was done in its menus, fingerprints, faces, photos.
const NOT_NEEDED = ['OPTIONS', 'ATTPHOTO', 'BIODATA', 'BIOPHOTO', 'USERPIC', 'FINGERTMP', 'FACE', 'ERRORLOG'];

router.post('/{*any}', async (req, res) => {
  const { machine } = req;
  const sent = what(req);
  const text = Buffer.isBuffer(req.body) ? req.body.toString('utf8').replaceAll('\0', '') : '';
  if (sent === 'devicecmd') {
    // `ID=2&Return=0&CMD=DATA`, one a line: what became of a question. Below zero it refused.
    const refused = /ID=(\d+)[^\n]*?Return=(-\d+)/i.exec(text.slice(0, 5000));
    if (refused) await change(machine, { problem: `question ${refused[1]}, answer ${refused[2]}` });
    return say(res, 'OK');
  }
  const table = String(req.query.table ?? '').toUpperCase();
  if ((sent !== 'cdata' && sent !== 'querydata') || NOT_NEEDED.includes(table)) {
    if (!NOT_NEEDED.includes(table)) await unknown(req);
    return say(res, 'OK');
  }
  const { lines, punches } = readPunches(text);
  if (table === 'ATTLOG') {
    if (punches.length < lines) await change(machine, { problem: `${lines - punches.length} of ${lines} punches not understood` });
    await save(machine, punches);
    const { Stamp } = req.query;
    if (/^\d{1,20}$/.test(Stamp ?? '') && Stamp !== machine.stamp) await change(machine, { stamp: Stamp });
    // All lines, also those that cannot be read: otherwise it sends them for ever.
    return say(res, `OK: ${lines}`);
  }
  const named = readPeople(text);
  if (named.length) await people(machine, named);
  else if (!['OPERLOG', 'USERINFO', ''].includes(table)) await unknown(req);
  return say(res, `OK: ${lines}`);
});

// It keeps what it sent and tries again.
router.use((err, req, res, _next) => {
  logger.error({ err, machine: req.machine?.id }, 'data of an attendance machine was not saved');
  say(res, 'ERROR', err.status === 413 ? 413 : 500);
});

module.exports = router;
