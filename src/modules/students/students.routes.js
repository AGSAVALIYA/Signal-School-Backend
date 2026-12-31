const router = require('express').Router();
const { z } = require('zod');
const { Op, QueryTypes } = require('sequelize');
const validate = require('../../middlewares/validate');
const { requirePerm, yearScope } = require('../../middlewares/auth');
const { can } = require('../../config/permissions');
const upload = require('../../middlewares/upload');
const m = require('../../db/models');
const svc = require('./students.service');
const imp = require('./import.service');
const audit = require('../../utils/audit');
const storage = require('../../utils/storage');
const { findInSchool, assertSectionWrite, assertYearWritable, wholeSchool } = require('../../utils/scope');
const { badRequest, conflict, forbidden, notFound } = require('../../utils/errors');
const { page, safeName } = require('../../utils/http');
const xlsx = require('../../utils/xlsx');
const { IN_CLASS, inClass } = require('../../utils/enrollment');
const { isAadhaar, digitsOf, decrypt, lookupOf } = require('../../utils/aadhaar');
const { isPhone } = require('../../utils/phone');
const { sounds } = require('../../utils/names');
const once = require('../../utils/once');
const { firstDay } = require('../years/years.service');
const { nextRoll } = require('../../utils/rollNumbers');
const { zDate, zMonth, todayIn } = require('../../utils/dates');
const { childName, childNameAttribute, translationsOf } = require('../../utils/language');

const opt = (s) => s.nullish().transform((v) => (v === '' ? null : v));
const str = (max = 200) => opt(z.string().trim().max(max));
const date = opt(zDate);

// Chosen from a list, so that every language shows its own word.
const RELATIONS = ['father', 'mother', 'grandfather', 'grandmother', 'uncle', 'aunt', 'sibling', 'other'];

const phone = opt(z.string().trim().refine(isPhone));

const profile = {
  name: z.string().trim().min(1).max(150),
  nameTranslations: translationsOf(150),
  gender: opt(z.enum(['F', 'M', 'O'])),
  dob: date,
  dobIsApproximate: z.boolean().optional(),
  estimatedBirthYear: opt(z.number().int().min(1990).max(2100)),
  bloodGroup: str(5),
  address: str(500),
  fatherName: str(),
  motherName: str(),
  guardianName: str(),
  guardianRelation: opt(z.enum(RELATIONS)),
  guardianPhone: phone,
  guardianPhone2: phone,
  aadhaar: opt(
    z
      .string()
      .trim()
      .max(20)
      .refine((n) => !n || isAadhaar(n), { message: 'AADHAAR' }),
  ),
  aadhaarLast4: opt(z.string().regex(/^\d{4}$/)), // from phones with the web app of before
  admissionDate: date,
  consentPhoto: z.boolean().optional(),
  grNumber: str(30),
};
const createBody = z.object({ ...profile, classSectionId: z.number().int(), rollNumber: opt(z.number().int().min(1).max(999)) });
const updateBody = z
  .object({
    ...profile,
    classSectionId: z.number().int().optional(),
    rollNumber: opt(z.number().int().min(1).max(999)),
    activityIds: z.array(z.number().int()).optional(),
  })
  .partial();

const enrollmentInclude = (yearId) => ({
  model: m.Enrollment,
  where: { academicYearId: yearId },
  required: false,
  include: [{ model: m.ClassSection, attributes: ['id', 'name'] }],
});

// Typing mistakes in the dates: born tomorrow or 76 years ago, admitted before being born or in three years.
const assertDates = (req, { dob, admissionDate }) => {
  const errors = svc.dateErrors({ dob, admissionDate }, todayIn(req.school.timezone));
  if (Object.keys(errors).length) throw badRequest('VALIDATION', { fields: errors });
};

// Two children with one roll number get their marks and attendance mixed up on paper.
const rollOwner = (classSectionId, rollNumber, exceptId = 0) =>
  m.Enrollment.findOne({
    where: { classSectionId, rollNumber, id: { [Op.ne]: exceptId }, [Op.and]: IN_CLASS },
    include: [{ model: m.Student, attributes: [childNameAttribute()] }],
  });
const rollTaken = (rollNumber, owner) =>
  conflict('ROLL_TAKEN', { params: { roll: rollNumber, name: owner.Student.name }, fields: { rollNumber: 'DUPLICATE' } });

// The office (clerk) keeps every child's record; teachers only those in their own classes.

async function loadStudent(req, id) {
  const student = await findInSchool(m.Student, id, req, { include: [enrollmentInclude(req.year?.id ?? 0)] });
  return { student, enrollment: student.Enrollments?.[0] || null };
}

// ---- List ----
// Lean rows for list screens: raw SQL (no model building) and a thumbnail instead of the full photo.
const listColumns = () => `s.id, ${childName('s')} AS name, s.gr_number AS "grNumber", s.status, s.gender, s.photo_key AS "photoKey",
  s.guardian_name AS "guardianName"`; // no phone numbers: they are on the child's own page only (docs/security.md)
// How the list can be ordered: a class like its register, names by the alphabet, register numbers by their size (SS-9 before SS-10).
const ORDERS = {
  class: { inYear: ['g.sort_order', 'cs.sort_order', 'cs.name', 'e.roll_number', 's.name'], allYears: ['le.section_name', 'le.roll_number', 's.name'] },
  name: ['s.name'],
  gr: ['length(s.gr_number)', 's.gr_number'],
};
const orderBy = (sort, dir, scope) =>
  [...(ORDERS[sort][scope] ?? ORDERS[sort]).map((c) => `${c} ${dir === 'desc' ? 'DESC' : 'ASC'} NULLS LAST`), 's.id'].join(', ');
const listDto = async ({
  photoKey,
  enrollmentId,
  academicYearId,
  classSectionId,
  sectionName,
  rollNumber,
  enrollmentStatus,
  todayStatus,
  total: _total,
  ...s
}) => ({
  ...s,
  thumbUrl: await storage.thumbUrlFor(photoKey),
  todayStatus: todayStatus ?? null,
  enrollment: enrollmentId ? { id: enrollmentId, academicYearId, classSectionId, sectionName, rollNumber, status: enrollmentStatus } : null,
});

router.get(
  '/students',
  yearScope({ required: false }),
  validate({
    query: z.object({
      sectionId: z.coerce.number().int().optional(),
      q: z.string().trim().max(100).optional(),
      status: z.enum(['active', 'left', 'graduated', 'all']).default('active'),
      allYears: z.enum(['true', 'false']).default('false'),
      sort: z.enum(['class', 'name', 'gr']).optional(),
      dir: z.enum(['asc', 'desc']).default('asc'),
      page: z.coerce.number().optional(),
      pageSize: z.coerce.number().optional(),
    }),
  }),
  async (req, res) => {
    const { sectionId, q, status, allYears, sort, dir } = req.v.query;
    const { limit, offset } = page(req.v.query);
    const r = { s: req.school.id, limit, offset, status, sec: sectionId };
    const where = ['s.school_id = :s'];
    if (q) {
      const search = svc.searchSql(q);
      Object.assign(r, search.values);
      where.push(search.sql);
    }
    const inYear = allYears === 'false' && req.year;
    let sql;
    if (inYear) {
      // One enrollment per child per year: a flat join, ordered like the register (class level, class, roll number). Today's
      // mark is a subquery, not a join: Postgres then looks it up for the children on the page only, not for the whole school.
      Object.assign(r, { y: req.year.id, today: req.year.status === 'active' ? todayIn(req.school.timezone) : null });
      where.push('e.academic_year_id = :y');
      if (sectionId) where.push('e.class_section_id = :sec');
      if (status === 'active') where.push(inClass('e'));
      else if (status !== 'all') where.push('s.status = :status');
      sql = `SELECT ${listColumns()}, e.id AS "enrollmentId", e.academic_year_id AS "academicYearId", e.class_section_id AS "classSectionId",
                cs.name AS "sectionName", e.roll_number AS "rollNumber", e.status AS "enrollmentStatus",
                (SELECT a.status FROM attendance a WHERE a.student_id = s.id AND a.date = :today) AS "todayStatus", count(*) OVER()::int AS total
         FROM enrollments e
         JOIN students s ON s.id = e.student_id
         JOIN class_sections cs ON cs.id = e.class_section_id
         JOIN grades g ON g.id = cs.grade_id
         WHERE e.school_id = :s AND ${where.join(' AND ')}
         ORDER BY ${orderBy(sort ?? 'class', dir, 'inYear')}
         LIMIT :limit OFFSET :offset`;
    } else {
      // All years: each child once, with their most recent class.
      if (status !== 'all') where.push('s.status = :status');
      sql = `SELECT ${listColumns()}, le.id AS "enrollmentId", le.academic_year_id AS "academicYearId", le.class_section_id AS "classSectionId",
                le.section_name AS "sectionName", le.roll_number AS "rollNumber", le.status AS "enrollmentStatus", NULL AS "todayStatus",
                count(*) OVER()::int AS total
         FROM students s
         LEFT JOIN LATERAL (
           SELECT e.id, e.academic_year_id, e.class_section_id, cs.name AS section_name, e.roll_number, e.status
           FROM enrollments e JOIN class_sections cs ON cs.id = e.class_section_id JOIN academic_years y ON y.id = e.academic_year_id
           WHERE e.student_id = s.id ORDER BY y.start_date DESC LIMIT 1) le ON true
         WHERE ${where.join(' AND ')}
         ORDER BY ${orderBy(sort ?? 'name', dir, 'allYears')}
         LIMIT :limit OFFSET :offset`;
    }
    const rows = await m.sequelize.query(sql, { replacements: r, type: QueryTypes.SELECT });
    const data = await Promise.all(rows.map(listDto));
    // count(*) OVER() comes with the rows; only a page past the end needs a separate count.
    let total = rows[0]?.total ?? 0;
    if (!rows.length && offset) {
      const all = sql.replace(/LIMIT :limit OFFSET :offset$/, '');
      [{ total }] = await m.sequelize.query(`SELECT count(*)::int AS total FROM (${all}) x`, { replacements: r, type: QueryTypes.SELECT });
    }
    res.json({ data, meta: { total } });
  },
);

// ---- Create ----
router.post('/students', requirePerm('students.write'), validate({ body: createBody }), async (req, res) => {
  const { classSectionId, rollNumber, ...fields } = req.v.body;
  const section = await findInSchool(m.ClassSection, classSectionId, req, { include: [m.AcademicYear] });
  assertYearWritable(section.AcademicYear);
  await assertSectionWrite(req, section.id);
  assertDates(req, fields);
  const { result, repeated } = await once(req, async (transaction) => {
    const owner = rollNumber && (await rollOwner(section.id, rollNumber));
    if (owner) throw rollTaken(rollNumber, owner);
    const roll = rollNumber || (await nextRoll(section.id, transaction));
    if (fields.grNumber) await svc.assertGrFree(req.school.id, fields.grNumber, transaction);
    else [fields.grNumber] = await svc.allocateGr(req.school, 1, transaction);
    if (fields.aadhaar) await svc.assertAadhaarFree(req.school.id, [fields.aadhaar], transaction);
    const s = await m.Student.create(
      { ...svc.sealAadhaar(req.school.id, fields), schoolId: req.school.id, admissionDate: fields.admissionDate || todayIn(req.school.timezone) },
      { transaction },
    );
    await m.Enrollment.create(
      {
        schoolId: req.school.id,
        academicYearId: section.academicYearId,
        studentId: s.id,
        classSectionId: section.id,
        rollNumber: roll,
        enrolledOn: firstDay(section.AcademicYear, fields.admissionDate, todayIn(req.school.timezone)),
      },
      { transaction },
    );
    return { id: s.id };
  });
  if (!repeated) await audit(req, 'student.create', { entityType: 'student', entityId: result.id, summary: `${fields.name} → ${section.name}` });
  req.year = section.AcademicYear;
  const { student, enrollment } = await loadStudent(req, result.id);
  res.status(201).json({ data: await svc.studentDto(student, enrollment) });
});

// ---- Possible duplicates (returning children) ----
// Similar name (trigram) or same guardian phone, so the office re-admits instead of creating a second record.
router.get(
  '/students/possible-duplicates',
  requirePerm('students.write'),
  validate({ query: z.object({ name: z.string().trim().max(150).default(''), guardianPhone: z.string().trim().max(20).default('') }) }),
  async (req, res) => {
    const name = req.v.query.name;
    const phone = req.v.query.guardianPhone.replace(/\D/g, '');
    if (name.length < 3 && phone.length < 8) return res.json({ data: [] });
    // Names are compared here and not by Postgres: its measure takes every child with the same surname for a double.
    const known = await m.Student.findAll({ where: { schoolId: req.school.id }, attributes: ['id', 'name', 'nameTranslations', 'guardianPhone'], raw: true });
    const similar = name.length >= 3 ? sounds(name) : () => false;
    const last10 = (n) => (n ?? '').replace(/\D/g, '').slice(-10);
    const same = (s) => phone.length >= 8 && last10(s.guardianPhone) === phone.slice(-10);
    const found = known.flatMap((s) => {
      const [samePhone, alike] = [same(s), [s.name, ...Object.values(s.nameTranslations)].some(similar)];
      return samePhone || alike ? [{ id: s.id, samePhone, rank: (samePhone ? 2 : 0) + (alike ? 1 : 0) }] : [];
    });
    const first = new Map(
      found
        .sort((a, b) => b.rank - a.rank)
        .slice(0, 5)
        .map((x) => [x.id, x]),
    );
    if (!first.size) return res.json({ data: [] });
    const rows = await m.sequelize.query(
      `SELECT s.id, ${childName('s')} AS name, s.gr_number AS "grNumber", s.status, s.guardian_name AS "guardianName", s.guardian_phone AS "guardianPhone",
              (SELECT cs.name FROM enrollments e JOIN class_sections cs ON cs.id = e.class_section_id JOIN academic_years y ON y.id = e.academic_year_id
                WHERE e.student_id = s.id ORDER BY y.start_date DESC LIMIT 1) AS "lastClass"
       FROM students s
       WHERE s.school_id = :school AND s.id IN (:ids)
       ORDER BY s.name`,
      { replacements: { school: req.school.id, ids: [...first.keys()] }, type: QueryTypes.SELECT },
    );
    const data = rows.map((r) => ({ ...r, samePhone: first.get(r.id).samePhone })).sort((a, b) => first.get(b.id).rank - first.get(a.id).rank);
    res.json({ data });
  },
);

// ---- Read ----
router.get('/students/:id', yearScope({ required: false }), async (req, res) => {
  const { student, enrollment } = await loadStudent(req, req.params.id);
  const activities = enrollment ? await enrollment.getActivityGroups({ attributes: ['id', 'name', 'nameTranslations'], joinTableAttributes: [] }) : [];
  res.json({ data: { ...(await svc.studentDto(student, enrollment)), activities } });
});

// The whole number, for forms of the government. Who looked at it stands in the audit log.
router.get('/students/:id/aadhaar', requirePerm('students.aadhaar'), yearScope({ required: false }), async (req, res) => {
  const { student, enrollment } = await loadStudent(req, req.params.id);
  if (enrollment) await assertSectionWrite(req, enrollment.classSectionId);
  else if (!wholeSchool(req)) throw forbidden();
  if (!student.aadhaarEncrypted) throw notFound();
  const aadhaar = decrypt(student.aadhaarEncrypted);
  await audit(req, 'student.aadhaar', { entityType: 'student', entityId: student.id, summary: student.name });
  res.set('Cache-Control', 'private, no-store').json({ data: { aadhaar } });
});

router.get('/students/:id/history', async (req, res) => {
  const student = await findInSchool(m.Student, req.params.id, req);
  res.json({ data: await svc.history(req.school.id, student.id) });
});

// One child's attendance for a month (calendar for parent meetings).
router.get('/students/:id/attendance', validate({ query: z.object({ month: zMonth }) }), async (req, res) => {
  const student = await findInSchool(m.Student, req.params.id, req);
  res.json({ data: await svc.monthAttendance(req.school, student, req.v.query.month) });
});

// ---- Update ----
router.patch('/students/:id', requirePerm('students.write'), yearScope(), validate({ body: updateBody }), async (req, res) => {
  const { student, enrollment } = await loadStudent(req, req.params.id);
  const { classSectionId, rollNumber, activityIds, ...fields } = req.v.body;
  if (enrollment) await assertSectionWrite(req, enrollment.classSectionId);
  else if (!wholeSchool(req)) throw badRequest('VALIDATION');
  if (fields.grNumber && fields.grNumber !== student.grNumber && !can(req, 'students.gr')) throw forbidden();
  // Only what changes is checked, together with what stays: a mistake of years ago must not block a new phone number.
  if (['dob', 'admissionDate'].some((k) => fields[k] && fields[k] !== student[k])) assertDates(req, { ...student.toJSON(), ...fields });
  // Everything that may refuse the change comes before the transaction (which should hold its connection only briefly).
  const place = {};
  if (enrollment && classSectionId && classSectionId !== enrollment.classSectionId) {
    const target = await findInSchool(m.ClassSection, classSectionId, req);
    if (target.academicYearId !== enrollment.academicYearId) throw badRequest('VALIDATION', { fields: { classSectionId: 'INVALID' } });
    await assertSectionWrite(req, target.id);
    place.classSectionId = classSectionId;
  }
  if (enrollment && rollNumber !== undefined && rollNumber !== enrollment.rollNumber) place.rollNumber = rollNumber;
  const roll = place.rollNumber ?? (place.classSectionId && place.rollNumber !== null ? enrollment.rollNumber : null);
  const owner = roll && (await rollOwner(place.classSectionId ?? enrollment.classSectionId, roll, enrollment.id));
  if (owner && place.rollNumber) throw rollTaken(roll, owner);
  const next = Boolean(owner); // moved with the number of the old class, which somebody else has in the new one
  if (Object.keys(place).length || (enrollment && activityIds)) assertYearWritable(req.year);
  const before = student.toJSON();
  await m.sequelize.transaction(async (transaction) => {
    if (fields.grNumber && fields.grNumber !== student.grNumber) await svc.assertGrFree(req.school.id, fields.grNumber, transaction, student.id);
    if (fields.aadhaar) await svc.assertAadhaarFree(req.school.id, [fields.aadhaar], transaction, student.id);
    await student.update(svc.sealAadhaar(req.school.id, fields, student), { transaction });
    if (next) place.rollNumber = await nextRoll(place.classSectionId, transaction);
    if (Object.keys(place).length) await enrollment.update(place, { transaction });
    if (enrollment && activityIds) {
      const groups = await m.ActivityGroup.findAll({ where: { id: activityIds, academicYearId: enrollment.academicYearId }, transaction });
      await enrollment.setActivityGroups(groups, { transaction });
    }
  });
  // The log shows that the number was changed, never the number.
  const { aadhaar, ...after } = req.v.body;
  if (aadhaar !== undefined) after.aadhaarLast4 = student.aadhaarLast4;
  await audit(req, 'student.update', { entityType: 'student', entityId: student.id, summary: student.name, before, after });
  const fresh = await loadStudent(req, student.id);
  res.json({ data: await svc.studentDto(fresh.student, fresh.enrollment) });
});

router.post('/students/:id/photo', requirePerm('students.write'), yearScope({ required: false }), upload.image(), async (req, res) => {
  const { student, enrollment } = await loadStudent(req, req.params.id);
  if (enrollment) await assertSectionWrite(req, enrollment.classSectionId);
  await storage.replaceImage({ buffer: req.file.buffer, oldKey: student.photoKey, folder: `students/${req.school.id}`, thumb: true }, (photoKey) =>
    student.update({ photoKey }),
  );
  res.json({ data: await svc.studentDto(student, enrollment) });
});

// ---- Leave / re-admit (never hard delete) ----
router.post(
  '/students/:id/leave',
  requirePerm('students.leave'),
  yearScope(),
  validate({
    body: z.object({
      date: zDate,
      reason: z.enum(['migrated', 'dropped_out', 'transferred', 'tc_issued', 'other']),
      note: str(500),
      toSchool: str(200),
    }),
  }),
  async (req, res) => {
    assertYearWritable(req.year);
    const { student, enrollment } = await loadStudent(req, req.params.id);
    const { date: leftOn, reason, note, toSchool } = req.v.body;
    const today = todayIn(req.school.timezone);
    if (leftOn > today) throw badRequest('DATE_IN_FUTURE', { fields: { date: 'DATE_IN_FUTURE' } });
    // Whoever is admitted for next year may still change their mind today.
    const since = [student.dob, student.admissionDate < today ? student.admissionDate : today].filter(Boolean).sort().at(-1);
    if (leftOn < since) throw badRequest('VALIDATION', { fields: { date: 'BEFORE_ADMISSION' } });
    await m.sequelize.transaction(async (transaction) => {
      await student.update({ status: 'left', leftOn, leftReason: reason, leftNote: note, leftToSchool: toSchool }, { transaction });
      // In every open year: after the new-year wizard a child also has a place in next year's class.
      await m.sequelize.query(
        `UPDATE enrollments e SET status = 'left', exited_on = :leftOn, updated_at = now() FROM academic_years y
         WHERE y.id = e.academic_year_id AND e.student_id = :student AND ${inClass('e')} AND y.status <> 'closed'`,
        { replacements: { leftOn, student: student.id }, transaction },
      );
      if (enrollment && req.year.status === 'closed') await enrollment.update({ status: 'left', exitedOn: leftOn }, { transaction });
    });
    await enrollment?.reload();
    await audit(req, 'student.leave', { entityType: 'student', entityId: student.id, summary: student.name, after: { reason } });
    res.json({ data: await svc.studentDto(student, enrollment) });
  },
);

router.post('/students/:id/readmit', requirePerm('students.leave'), validate({ body: z.object({ classSectionId: z.number().int() }) }), async (req, res) => {
  const student = await findInSchool(m.Student, req.params.id, req);
  const section = await findInSchool(m.ClassSection, req.v.body.classSectionId, req, { include: [m.AcademicYear] });
  assertYearWritable(section.AcademicYear);
  await m.sequelize.transaction(async (transaction) => {
    // Leaving also ended the places the new-year wizard had given them in later years: those come back.
    await m.sequelize.query(
      `UPDATE enrollments e SET status = 'active', exited_on = NULL, updated_at = now() FROM academic_years y
       WHERE y.id = e.academic_year_id AND e.student_id = :student AND e.status = 'left' AND e.exited_on = :leftOn
         AND y.status <> 'closed' AND y.start_date > :start`,
      { replacements: { student: student.id, leftOn: student.leftOn, start: section.AcademicYear.startDate }, transaction },
    );
    await student.update({ status: 'active', leftOn: null, leftReason: null, leftNote: null, leftToSchool: null }, { transaction });
    const [enrollment, created] = await m.Enrollment.findOrCreate({
      where: { studentId: student.id, academicYearId: section.academicYearId },
      defaults: { schoolId: req.school.id, classSectionId: section.id, enrolledOn: firstDay(section.AcademicYear, null, todayIn(req.school.timezone)) },
      transaction,
    });
    const free = !created && enrollment.rollNumber && !(await rollOwner(section.id, enrollment.rollNumber, enrollment.id));
    const rollNumber = free ? enrollment.rollNumber : await nextRoll(section.id, transaction);
    await enrollment.update({ classSectionId: section.id, status: 'active', exitedOn: null, rollNumber }, { transaction });
  });
  await audit(req, 'student.readmit', { entityType: 'student', entityId: student.id, summary: `${student.name} → ${section.name}` });
  res.json({ data: { ok: true } });
});

// ---- Import / export ----
const sectionsOf = (req) =>
  m.ClassSection.findAll({
    where: { academicYearId: req.year.id },
    include: [{ model: m.Grade, attributes: [] }],
    order: m.SECTION_ORDER,
  });

router.get('/students-import/template', requirePerm('students.import'), yearScope(), async (req, res) => {
  const buf = await imp.template((await sectionsOf(req)).map((s) => s.name));
  res.attachment('students-template.xlsx').type('xlsx').send(Buffer.from(buf));
});

router.post('/students-import/preview', requirePerm('students.import'), yearScope(), upload.sheet(), async (req, res) => {
  const rows = imp.validateRows(await imp.readSheet(req.file), await sectionsOf(req), todayIn(req.school.timezone));
  // Children are never deleted, so nobody may get a second record: compared with everybody the school ever had.
  const known = await m.sequelize.query(
    `SELECT s.name, s.dob, s.guardian_phone AS "guardianPhone", e.class_section_id AS "classSectionId"
     FROM students s LEFT JOIN enrollments e ON e.student_id = s.id AND e.academic_year_id = :y AND s.status = 'active' AND ${inClass('e')}
     WHERE s.school_id = :s`,
    { replacements: { s: req.school.id, y: req.year.id }, type: QueryTypes.SELECT },
  );
  imp.markKnown(rows, known);
  const grs = rows.map((r) => !r.already && r.data.grNumber).filter(Boolean);
  if (grs.length) {
    const taken = new Set((await m.Student.findAll({ where: { schoolId: req.school.id, grNumber: grs }, attributes: ['grNumber'] })).map((s) => s.grNumber));
    rows.forEach((r) => {
      if (!r.already && taken.has(r.data.grNumber)) r.errors.gr_number = 'DUPLICATE';
    });
  }
  const byLookup = new Map(rows.filter((r) => !r.already && r.data.aadhaar).map((r) => [lookupOf(req.school.id, r.data.aadhaar), r]));
  if (byLookup.size) {
    const taken = await m.Student.findAll({
      where: { schoolId: req.school.id, aadhaarLookup: [...byLookup.keys()] },
      attributes: ['aadhaarLookup'],
      raw: true,
    });
    taken.forEach((s) => (byLookup.get(s.aadhaarLookup).errors.aadhaar = 'DUPLICATE'));
  }
  res.json({ data: { rows, valid: rows.filter((r) => !Object.keys(r.errors).length).length, total: rows.length } });
});

router.post(
  '/students-import',
  requirePerm('students.import'),
  yearScope(),
  validate({
    body: z.object({
      rows: z
        .array(createBody.extend({ grNumber: str(30) }))
        .min(1)
        .max(imp.MAX_ROWS),
    }),
  }),
  async (req, res) => {
    assertYearWritable(req.year);
    req.v.body.rows.forEach((r) => assertDates(req, r));
    const sectionIds = new Set((await sectionsOf(req)).map((s) => s.id));
    const rows = req.v.body.rows;
    if (rows.some((r) => !sectionIds.has(r.classSectionId))) throw badRequest('VALIDATION', { fields: { classSectionId: 'INVALID' } });
    // Two bulk inserts for the whole file (was two queries per child).
    const { result, repeated } = await once(req, async (transaction) => {
      const manual = rows.map((r) => r.grNumber).filter(Boolean);
      const twice = manual.find((gr, i) => manual.indexOf(gr) !== i);
      if (twice)
        throw conflict('GR_DUPLICATE', { params: { gr: twice, name: rows.find((r) => r.grNumber === twice).name }, fields: { grNumber: 'DUPLICATE' } });
      if (manual.length) {
        await svc.lockGr(req.school.id, transaction);
        const taken = await m.Student.findOne({ where: { schoolId: req.school.id, grNumber: manual }, attributes: ['grNumber', 'name'], transaction });
        if (taken) throw conflict('GR_DUPLICATE', { params: { gr: taken.grNumber, name: taken.name }, fields: { grNumber: 'DUPLICATE' } });
      }
      const numbers = rows.map((r) => r.aadhaar && digitsOf(r.aadhaar)).filter(Boolean);
      if (new Set(numbers).size !== numbers.length) throw badRequest('VALIDATION', { fields: { aadhaar: 'DUPLICATE' } });
      await svc.assertAadhaarFree(req.school.id, numbers, transaction);
      const auto = await svc.allocateGr(req.school, rows.length - manual.length, transaction, manual);
      const today = todayIn(req.school.timezone);
      const students = await m.Student.bulkCreate(
        rows.map(({ classSectionId: _c, rollNumber: _r, ...fields }) => ({
          ...svc.sealAadhaar(req.school.id, fields),
          grNumber: fields.grNumber || auto.shift(),
          schoolId: req.school.id,
          admissionDate: fields.admissionDate || today,
        })),
        { transaction, returning: ['id'] },
      );
      await m.Enrollment.bulkCreate(
        rows.map(({ classSectionId, rollNumber, admissionDate }, i) => ({
          schoolId: req.school.id,
          academicYearId: req.year.id,
          studentId: students[i].id,
          classSectionId,
          rollNumber,
          enrolledOn: firstDay(req.year, admissionDate, today),
        })),
        { transaction, returning: false },
      );
      return { created: students.length };
    });
    if (!repeated) await audit(req, 'student.import', { entityType: 'student', after: { count: result.created } });
    res.status(201).json({ data: result });
  },
);

router.get(
  '/students-export',
  requirePerm('reports.view'),
  yearScope(),
  // The same choice as in the list: the file holds what the screen shows.
  validate({
    query: z
      .object({
        sectionId: z.coerce.number().int().optional(),
        q: z.string().trim().max(100).optional(),
        status: z.enum(['active', 'left', 'graduated', 'all']).default('all'),
      })
      .passthrough(),
  }),
  async (req, res) => {
    const { sectionId, q, status } = req.v.query;
    const search = q && svc.searchSql(q);
    const where = [
      sectionId && 'cs.id = :sec',
      status === 'active' && inClass('e'),
      ['left', 'graduated'].includes(status) && 's.status = :status',
      search && search.sql,
    ].filter(Boolean);
    const rows = await m.sequelize.query(
      `SELECT s.gr_number, s.name, cs.name AS class, e.roll_number, s.gender, s.dob, s.estimated_birth_year, s.guardian_name, s.guardian_phone,
            s.father_name, s.mother_name, s.address, s.admission_date, e.status
     FROM enrollments e JOIN students s ON s.id = e.student_id JOIN class_sections cs ON cs.id = e.class_section_id JOIN grades g ON g.id = cs.grade_id
     WHERE e.academic_year_id = :y AND e.school_id = :sc ${where.map((w) => `AND ${w}`).join(' ')}
     ORDER BY g.sort_order, cs.sort_order, cs.name, e.roll_number NULLS LAST, s.name`,
      { replacements: { y: req.year.id, sc: req.school.id, sec: sectionId, status, ...search?.values }, type: QueryTypes.SELECT },
    );
    const cols = Object.keys(rows[0] || { gr_number: 1, name: 1, class: 1 });
    const body = await xlsx([{ name: req.year.name, columns: cols.map((c) => [c, 18]), rows: rows.map((r) => cols.map((c) => r[c])) }]);
    res
      .attachment(`students-${safeName(req.year.name)}.xlsx`)
      .type('xlsx')
      .send(body);
  },
);

module.exports = router;
