const { isDate, addDays } = require('../../utils/dates');

// The language of the attendance machines: ZKTeco's "ADMS" or "cloud server" way, which eSSL and many others speak too. Lines of
// text; no request says more about who sends it than the serial number of the machine.

// The serial number as it is compared: people type it in small letters or with spaces.
const plainSerial = (text) => String(text).replace(/\s+/g, '').toUpperCase();

// Punches, one a line: number, "2026-12-30 09:58:11" (the clock of the machine), then details nobody needs.
function readPunches(text) {
  const lines = text.split(/\r?\n/).filter((line) => line.trim());
  const punches = lines.flatMap((line) => {
    const [number, time] = line.split('\t').map((part) => part.trim());
    const parts = /^(\d{4}-\d{2}-\d{2})[ T]([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(time ?? '');
    return number && number.length <= 40 && parts && isDate(parts[1]) ? [{ number, at: `${parts[1]} ${parts[2]}:${parts[3]}:${parts[4] ?? '00'}` }] : [];
  });
  return { lines: lines.length, punches };
}

// People, among other lines: `USER PIN=12<tab>Name=Asha<tab>…`. Fingerprints, cards and passwords in the other fields are left out.
function readPeople(text) {
  const people = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!/^\s*user\s/i.test(line)) continue;
    const fields = Object.fromEntries(
      line
        .trim()
        .replace(/^user\s+/i, '')
        .split('\t')
        .map((f) => [f.split('=')[0].trim().toLowerCase(), f.slice(f.indexOf('=') + 1).trim()]),
    );
    if (fields.pin && fields.pin.length <= 40 && fields.name) people.set(fields.pin, fields.name.slice(0, 120));
  }
  return [...people].map(([number, name]) => ({ number, name }));
}

// Questions for everything a machine has: its people, then its punches, newest first, back to the start of the year three years ago. In
// pieces, because a small machine may give up on years at once.
function fetchCommands(today) {
  const year = Number(today.slice(0, 4));
  const pieces = [];
  for (let y = year; y >= year - 1; y -= 1)
    for (let month = 12; month >= 1; month -= 1) {
      const next = month === 12 ? `${y + 1}-01-01` : `${y}-${String(month + 1).padStart(2, '0')}-01`;
      pieces.push([`${y}-${String(month).padStart(2, '0')}-01`, addDays(next, -1)]);
    }
  for (let y = year - 2; y >= year - 3; y -= 1) pieces.push([`${y}-01-01`, `${y}-12-31`]);
  const asked = pieces.filter(([from]) => from <= today).map(([from, to]) => `DATA QUERY ATTLOG StartTime=${from} 00:00:00\tEndTime=${to} 23:59:59`);
  return ['DATA QUERY USERINFO', ...asked].map((text, i) => `C:${i + 1}:${text}`);
}

// Its clock follows the timezone it is told: in hours, or in minutes for zones with half an hour (India: 330).
function zoneOf(timeZone, now = new Date()) {
  const there = new Date(`${now.toLocaleString('sv-SE', { timeZone }).replace(' ', 'T')}Z`);
  const minutes = Math.round((there - now) / 60000);
  return minutes % 60 ? minutes : minutes / 60;
}

// The answer to "how shall I work?": send each punch at once, and the names of the people; no fingerprints and no photos.
const optionsFor = (machine, timeZone) =>
  [
    `GET OPTION FROM: ${machine.serial}`,
    `Stamp=${machine.stamp}`,
    `ATTLOGStamp=${machine.stamp}`,
    'OpStamp=0',
    'OPERLOGStamp=0',
    'ErrorDelay=30',
    'Delay=10',
    'TransTimes=00:00;12:00',
    'TransInterval=1',
    'TransFlag=TransData AttLog\tOpLog\tEnrollUser\tChgUser',
    `TimeZone=${zoneOf(timeZone)}`,
    'Realtime=1',
    'Encrypt=None',
    '',
  ].join('\n');

module.exports = { plainSerial, readPunches, readPeople, fetchCommands, zoneOf, optionsFor };
