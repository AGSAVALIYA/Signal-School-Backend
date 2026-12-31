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
  try {
    const data = JSON.parse((end < 0 ? rest : rest.subarray(0, end)).toString('utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

const frame = (data) => {
  const text = Buffer.from(`${JSON.stringify(data)}\0`);
  const length = Buffer.alloc(4);
  length.writeUInt32LE(text.length);
  return Buffer.concat([length, text]);
};

// { user_id: "12", io_time: "20261231095811", … }: the number of the person and the clock of the machine.
function readPunch(log) {
  const number = String(log?.user_id ?? '').trim();
  const [, y, mo, d, h, mi, s] = /^(\d{4})(\d{2})(\d{2})([01]\d|2[0-3])([0-5]\d)([0-5]\d)$/.exec(String(log?.io_time ?? '').replace(/\D/g, '')) ?? [];
  if (!number || number === '0' || number.length > 40 || !y || !isDate(`${y}-${mo}-${d}`)) return null;
  return { number, at: `${y}-${mo}-${d} ${h}:${mi}:${s}` };
}

const readPerson = (data) => {
  const [number, name] = [String(data?.user_id ?? '').trim(), String(data?.user_name ?? '').trim()];
  return number && number.length <= 40 && name ? { number, name: name.slice(0, 120) } : null;
};

const askName = (number) => ({ code: 'GET_USER_INFO', data: { user_id: number } });
// All punches it still has, back to the start of the year three years ago.
const askPunches = (today) => ({
  code: 'GET_LOG_DATA',
  data: { begin_time: `${Number(today.slice(0, 4)) - 3}0101000000`, end_time: `${today.replaceAll('-', '')}235959` },
});

module.exports = { readJson, frame, readPunch, readPerson, askName, askPunches };
