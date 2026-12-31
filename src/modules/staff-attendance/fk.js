const { isDate } = require('../../utils/dates');

// The other language of attendance machines, "FKWeb" (machines that call themselves `fk_device` and have a Cloud ID; sold by eSSL, Realtime,
// EBKN and others). Everything is a POST to the address of the server, without a path. What it is about stands in the headers: `request_code`,
// `dev_id` (the Cloud ID) and `trans_id`. A body is its length in four bytes, then JSON that ends with a zero; pictures and fingerprints
// follow in the same way and are left out here.
function readJson(body) {
  if (!Buffer.isBuffer(body) || !body.length) return null;
  const framed = body.length > 4 && body[4] === 0x7b; // {
  const rest = framed ? body.subarray(4, 4 + Math.min(body.readUInt32LE(0), body.length - 4)) : body;
  const end = rest.indexOf(0);
  const text = (end < 0 ? rest : rest.subarray(0, end)).toString('utf8');
  try {
    const data = JSON.parse(text);
    return data && typeof data === 'object' ? data : null;
  } catch {
    return readPart(text);
  }
}

// Something long comes in several parts, and the first one may end in the middle: the fields that are there in full.
function readPart(text) {
  if (!/^\s*\{/.test(text)) return null;
  const pairs = [...text.slice(0, 20000).matchAll(/"([\w ]{1,40})"\s*:\s*("(?:[^"\\]|\\.)*"|-?\d+(?=\s*[,}]))/g)];
  const fields = {};
  for (const [, key, value] of pairs) {
    try {
      fields[key] ??= JSON.parse(value);
    } catch {
      // not a field
    }
  }
  return pairs.length ? fields : null;
}

const frame = (data) => {
  const text = Buffer.from(`${JSON.stringify(data)}\0`);
  const length = Buffer.alloc(4);
  length.writeUInt32LE(text.length);
  return Buffer.concat([length, text]);
};

// The makers do not agree on the names of the fields: user_id, userId, enroll_id, … The first one that is there, whatever its capitals and signs.
const plain = (key) => key.toLowerCase().replace(/[^a-z]/g, '');
function pick(data, names) {
  if (!data || typeof data !== 'object') return '';
  const fields = new Map(Object.entries(data).map(([key, value]) => [plain(key), value]));
  const name = names.find((n) => ['string', 'number'].includes(typeof fields.get(n)) && String(fields.get(n)).trim());
  return name ? String(fields.get(name)).trim() : '';
}
const NUMBER = ['userid', 'enrollid', 'enrollnumber', 'enrollno', 'uid', 'pin', 'employeeid', 'personid', 'id'];
const TIME = ['iotime', 'logtime', 'checktime', 'punchtime', 'eventtime', 'time', 'datetime', 'timestamp'];
const NAME = ['username', 'name', 'personname', 'employeename', 'fullname', 'nickname', 'staffname', 'empname', 'uname', 'firstname'];
const numberOf = (data) => pick(data, NUMBER).slice(0, 41);

// { user_id: "12", io_time: "20261231095811", … }: the number of the person and the clock of the machine.
function readPunch(log) {
  const number = numberOf(log);
  const [, y, mo, d, h, mi, s = '00'] = /^(\d{4})(\d{2})(\d{2})([01]\d|2[0-3])([0-5]\d)([0-5]\d)?/.exec(pick(log, TIME).replace(/\D/g, '')) ?? [];
  if (!number || /^0+$/.test(number) || number.length > 40 || !y || !isDate(`${y}-${mo}-${d}`)) return null;
  return { number, at: `${y}-${mo}-${d} ${h}:${mi}:${s}` };
}

// Somebody the machine knows. Often they have only a number there.
const readPerson = (data) => {
  const number = numberOf(data);
  return number && !/^0+$/.test(number) && number.length <= 40 ? { number, name: pick(data, NAME).slice(0, 120) } : null;
};

// Everybody in an answer: the person itself, or somebody further inside (`{ user_info: { … } }`, `{ users: [ … ] }`).
// `asked` is the number the question was about, for a machine that does not repeat it.
function readPersons(data, asked) {
  if (!data) return [];
  const number = readPerson(data)?.number ?? asked;
  const own = number ? [{ number, name: pick(data, NAME).slice(0, 120) }] : [];
  if (own[0]?.name) return own;
  const inside = Object.entries(data).flatMap(([key, value]) => {
    if (!value || typeof value !== 'object' || !/user|person|employee|info|data|list|result/i.test(key)) return [];
    if (Array.isArray(value)) return value.slice(0, 5000).map(readPerson);
    return { number: readPerson(value)?.number ?? number, name: pick(value, NAME).slice(0, 120) };
  });
  const named = new Map(inside.filter((p) => p?.number && p.name).map((p) => [p.number, p]));
  return named.size ? [...named.values()] : own;
}

// What something looks like, without what it says: every letter is an a, every digit a 9. For whoever has to teach this file another machine.
const mask = (value) =>
  String(value)
    .slice(0, 24)
    .replace(/\p{L}|\p{M}/gu, 'a')
    .replace(/\d/g, '9');
function shapeOf(data, body) {
  if (!data) return `${body?.length ?? 0} bytes ${body?.length ? mask(body.subarray(0, 24).toString('latin1')).replace(/[^\x20-\x7e]/g, '.') : ''}`.trim();
  return Object.entries(data)
    .map(([key, v]) => `${key.slice(0, 30)}=${Array.isArray(v) ? `[${v.length}]` : v && typeof v === 'object' ? `{${Object.keys(v).join(' ')}}` : mask(v)}`)
    .join(', ')
    .slice(0, 400);
}

const askName = (number) => ({ code: 'GET_USER_INFO', data: { user_id: number } });
// All punches it still has, back to the start of the year three years ago.
const askPunches = (today) => ({
  code: 'GET_LOG_DATA',
  data: { begin_time: `${Number(today.slice(0, 4)) - 3}0101000000`, end_time: `${today.replaceAll('-', '')}235959` },
});

module.exports = { readJson, frame, numberOf, readPunch, readPersons, shapeOf, askName, askPunches };
