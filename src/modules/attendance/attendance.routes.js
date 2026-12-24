const router = require('express').Router();
const { z } = require('zod');
const { Op } = require('sequelize');
const ExcelJS = require('exceljs');
const validate = require('../../middlewares/validate');
const { requirePerm, yearScope } = require('../../middlewares/auth');
const { cacheResponse } = require('../../utils/cache');
const m = require('../../db/models');
const svc = require('./attendance.service');
const audit = require('../../utils/audit');
const { findInSchool, assertSectionWrite, assertYearWritable } = require('../../utils/scope');
const { sheetName, safeName } = require('../../utils/http');
const { zDate, zMonth, addDays } = require('../../utils/dates');
const { badRequest, conflict, notFound } = require('../../utils/errors');

const params = z.object({ sectionId: z.coerce.number().int(), date: zDate });

router.get('/attendance/sections/:sectionId/:date', validate({ params }), async (req, res) => {
  const section = await findInSchool(m.ClassSection, req.v.params.sectionId, req);
  res.json({ data: await svc.getSheet(req, section, req.v.params.date) });
});

router.put(
  '/attendance/sections/:sectionId/:date',
  requirePerm('attendance.write'),
  validate({
    params,
    body: z.object({
      rows: z.array(z.object({ studentId: z.number().int(), status: z.enum(['P', 'A', 'L', 'LATE']), remark: z.string().max(200).nullish() })).max(500),
      clientMarkedAt: z.string().datetime().optional(),
    }),
  }),
  async (req, res) => {
    const section = await findInSchool(m.ClassSection, req.v.params.sectionId, req);
    await assertSectionWrite(req, section.id);
    const saved = await svc.saveSheet(req, section, req.v.params.date, req.v.body.rows, req.v.body.clientMarkedAt);
    const absent = saved.filter((r) => r.status === 'A').length;
    const present = saved.filter((r) => svc.PRESENT.includes(r.status)).length;
    const [data] = await Promise.all([
      svc.getSheet(req, section, req.v.params.date),
      audit(req, 'attendance.save', {
        entityType: 'section',
        entityId: section.id,
        summary: section.name,
        after: { date: req.v.params.date, present, absent },
      }),
    ]);
    res.json({ data });
  },
);

router.get('/attendance/today', yearScope(), cacheResponse('attendance-today'), async (req, res) => res.json({ data: await svc.today(req, req.year) }));

router.get('/attendance/calendar', validate({ query: z.object({ sectionId: z.coerce.number().int(), month: zMonth }).passthrough() }), async (req, res) => {
  const section = await findInSchool(m.ClassSection, req.v.query.sectionId, req);
  res.json({ data: await svc.classMonth(req, section, req.v.query.month) });
});

router.get(
  '/attendance/register',
  requirePerm('reports.view'),
  validate({
    query: z.object({ sectionId: z.coerce.number().int(), month: zMonth, format: z.enum(['json', 'xlsx']).default('json') }).passthrough(),
  }),
  async (req, res) => {
    const section = await findInSchool(m.ClassSection, req.v.query.sectionId, req);
    const data = await svc.register(req, section, req.v.query.month);
    if (req.v.query.format === 'json') return res.json({ data });

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet(sheetName(`${data.month} ${section.name}`));
    ws.addRow(['Roll', 'GR', 'Name', ...data.days.map((d) => Number(d.date.slice(8))), 'P', 'A', 'L', '%']);
    ws.getRow(1).font = { bold: true };
    data.students.forEach((s) =>
      ws.addRow([
        s.rollNumber,
        s.grNumber,
        s.name,
        ...data.days.map((d) => (d.off ? 'H' : s.statuses[d.date] || '')),
        s.totals.present,
        s.totals.absent,
        s.totals.leave,
        s.totals.percent,
      ]),
    );
    ws.addRow(['', '', 'Present', ...data.days.map((d) => (d.off ? '' : data.dayTotals[d.date]))]);
    ws.getColumn(3).width = 28;
    return res
      .attachment(`attendance-${safeName(section.name)}-${data.month}.xlsx`)
      .type('xlsx')
      .send(Buffer.from(await wb.xlsx.writeBuffer()));
  },
);

// ---- Holidays ----
router.get('/holidays', validate({ query: z.object({ from: zDate, to: zDate }) }), async (req, res) => {
  res.json({
    data: await m.Holiday.findAll({ where: { schoolId: req.school.id, date: { [Op.between]: [req.v.query.from, req.v.query.to] } }, order: [['date', 'ASC']] }),
  });
});

// A holiday changes the attendance totals of its year, so a closed year keeps its calendar.
async function assertDaysWritable(req, dates) {
  const years = await m.AcademicYear.findAll({ where: { schoolId: req.school.id, status: 'closed' } });
  years.filter((y) => dates.some((d) => d >= y.startDate && d <= y.endDate)).forEach(assertYearWritable);
}

// One day, or every day from `date` to `endDate` (a vacation). Days that already have an entry keep it.
const MAX_HOLIDAY_DAYS = 120;
router.post(
  '/holidays',
  requirePerm('structure.manage'),
  validate({
    body: z
      .object({
        date: zDate,
        endDate: zDate.nullish(),
        name: z.string().trim().min(1).max(100),
        type: z.enum(['holiday', 'exam', 'event']).default('holiday'),
      })
      .refine((b) => !b.endDate || b.endDate >= b.date, { path: ['endDate'], message: 'END_BEFORE_START' })
      .refine((b) => !b.endDate || b.endDate <= addDays(b.date, MAX_HOLIDAY_DAYS - 1), { path: ['endDate'], message: 'TOO_BIG' }),
  }),
  async (req, res) => {
    const { date, endDate, name, type } = req.v.body;
    const dates = [date];
    while (endDate && dates.at(-1) < endDate) dates.push(addDays(dates.at(-1), 1));
    await assertDaysWritable(req, dates);
    const there = await m.Holiday.findAll({ where: { schoolId: req.school.id, date: dates }, attributes: ['date'], raw: true });
    const free = dates.filter((d) => !there.some((t) => t.date === d));
    if (!free.length) throw conflict('DUPLICATE');
    const rows = await m.Holiday.bulkCreate(free.map((d) => ({ schoolId: req.school.id, date: d, name, type })));
    await audit(req, 'holiday.create', { entityType: 'holiday', entityId: rows[0].id, summary: name, after: { date, endDate } });
    // Attendance that was already taken stays but no longer counts: whoever adds the holiday should know.
    const taken = type === 'holiday' ? await m.AttendanceSession.count({ where: { schoolId: req.school.id, date: free } }) : 0;
    res.status(201).json({ data: rows[0], meta: { created: rows.length, attendanceTaken: taken } });
  },
);

async function deleteHolidays(req, res, ids) {
  const rows = await m.Holiday.findAll({ where: { id: ids, schoolId: req.school.id }, order: [['date', 'ASC']] });
  if (rows.length !== ids.length) throw notFound();
  await assertDaysWritable(
    req,
    rows.map((r) => r.date),
  );
  await m.Holiday.destroy({ where: { id: ids, schoolId: req.school.id } });
  await audit(req, 'holiday.delete', { entityType: 'holiday', entityId: ids[0], summary: rows[0].name, after: { date: rows[0].date, count: rows.length } });
  res.status(204).end();
}
// A vacation is removed as a whole: /holidays?ids=1,2,3
router.delete('/holidays', requirePerm('structure.manage'), (req, res) => {
  const ids = [...new Set(String(req.query.ids || '').split(','))].map(Number);
  if (ids.length > 200 || ids.some((id) => !Number.isInteger(id) || id < 1)) throw badRequest('VALIDATION', { fields: { ids: 'INVALID' } });
  return deleteHolidays(req, res, ids);
});
router.delete('/holidays/:id', requirePerm('structure.manage'), (req, res) => deleteHolidays(req, res, [Number(req.params.id) || 0]));

module.exports = router;
