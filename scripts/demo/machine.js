// An attendance machine at the door of a school, with two months of punches of its staff. The same every time: the minutes come from
// the day and the person, not from chance.
const m = require('../../src/db/models');
const { addDays, todayIn, weekday } = require('../../src/utils/dates');

const two = (n) => String(n).padStart(2, '0');
const clock = (minutes, seconds) => `${two(Math.floor(minutes / 60))}:${two(minutes % 60)}:${two(seconds)}`;
const mix = (a, b) => (((a * 2654435761) ^ (b * 40503)) >>> 0) % 997;

// `open`: people whom nobody has linked yet.
async function addMachine(school, staff, { days = 60, open = 1 } = {}) {
  const machine = await m.StaffMachine.create({ schoolId: school.id, name: 'Main door', serial: 'DEMO00000001', fetchAll: false, lastSeenAt: new Date() });
  await m.MachinePerson.bulkCreate([
    ...staff.map((u, i) => ({
      schoolId: school.id,
      machineId: machine.id,
      number: String(i + 1),
      name: u.name,
      userId: i < staff.length - open ? u.id : null,
    })),
    { schoolId: school.id, machineId: machine.id, number: '99', name: 'Test card' },
  ]);
  const today = todayIn(school.timezone);
  const holidays = new Set((await m.Holiday.findAll({ where: { schoolId: school.id, type: 'holiday' }, raw: true })).map((h) => h.date));
  const rows = [];
  for (let n = 1; n <= days; n += 1) {
    const date = addDays(today, -n);
    if (holidays.has(date) || school.weeklyOffs.includes(weekday(date))) continue;
    staff.forEach((_, i) => {
      const x = mix(n + 7, i + 3);
      if (x % 17 === 0) return; // did not come
      const times = [clock(9 * 60 + 35 + (x % 30), x % 60)];
      if (x % 4 === 0) times.push(clock(13 * 60 + (x % 20), 5), clock(13 * 60 + 35 + (x % 15), 40));
      if (x % 23) times.push(clock(17 * 60 + (x % 45), 12)); // else forgot to punch out
      for (const time of times) rows.push({ number: String(i + 1), at: `${date} ${time}` });
    });
  }
  await m.sequelize.query(
    `INSERT INTO machine_punches (machine_id, number, at) SELECT :id, x.number, x.at FROM json_to_recordset(:rows) AS x(number text, at timestamp)`,
    { replacements: { id: machine.id, rows: JSON.stringify(rows) } },
  );
}

module.exports = { addMachine };
