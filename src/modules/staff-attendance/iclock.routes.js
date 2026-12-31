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

router.post('/fk', async (req, res) => {
  const { machine, body } = req;
  const { request_code: asked, trans_id: trans = '' } = req.headers;
  const done = () => answer(res, 'OK', { trans_id: trans });
  const data = fk.readJson(body);
  if (asked === 'receive_cmd') {
    // It asks every few seconds whether there is a question: first for its old punches, and for the names of the numbers that have none.
    let { commands } = machine;
    if (machine.fetchAll) {
      const nameless = await m.MachinePerson.findAll({ where: { machineId: machine.id, name: '' }, attributes: ['number'], raw: true });
      commands = [fk.askPunches(todayIn(machine.School.timezone)), ...nameless.map((p) => fk.askName(p.number))];
    }
    const [next, ...later] = commands;
    if (!next?.code) return answer(res, 'ERROR_NO_CMD', { trans_id: trans });
    await change(machine, { fetchAll: false, commands: later, ...(machine.fetchAll && { problem: null }) });
    return answer(res, 'OK', { trans_id: String(Date.now() % 1000000000), cmd_code: next.code }, fk.frame(next.data));
  }
  if (asked === 'realtime_glog') {
    const punch = fk.readPunch(data);
    if (!punch) {
      // Somebody it does not know (number 0) is no mistake.
      if (!data || !/^0*$/.test(String(data.user_id ?? '')))
        await change(machine, { problem: `punch not understood (${Object.keys(data ?? {}).join(' ')})`.slice(0, 200) });
      return done();
    }
    const fresh = await save(machine, [punch]);
    if (fresh.length) await change(machine, { commands: [...machine.commands, ...fresh.map(fk.askName)] });
    return done();
  }
  if (asked === 'realtime_enroll_data' || asked === 'send_cmd_result') {
    const person = fk.readPerson(data);
    if (person) await people(machine, [person]);
    if (Array.isArray(data?.log_array)) {
      const punches = data.log_array.map(fk.readPunch).filter(Boolean);
      const fresh = await save(machine, punches);
      if (fresh.length) await change(machine, { commands: [...machine.commands, ...fresh.map(fk.askName)] });
    } else if (data?.log_array && Number(data.log_count) > 0)
      await change(machine, {
        problem: `old punches in another form (${data.log_count} of ${data.one_log_size} bytes, ${req.headers.dev_model ?? data.fk_bin_data_lib ?? '-'})`,
      });
    const said = String(req.headers.cmd_return_code ?? 'OK');
    if (said !== 'OK') logger.info({ machine: machine.id, said: said.slice(0, 60) }, 'an attendance machine did not answer a question');
    return done();
  }
  const problem = `POST ${String(asked)
    .replace(/[^\w-]/g, '')
    .slice(0, 60)}`;
  if (problem !== machine.problem) await change(machine, { problem });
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
