const { QueryTypes } = require('sequelize');
const m = require('../../db/models');
const storage = require('../../utils/storage');
const { inClass, countedDay } = require('../../utils/enrollment');
const { PRESENT } = require('../attendance/attendance.service');
const { childName } = require('../../utils/language');

// The printed cards of the school (गुणपत्रिका): six pages with skills graded A, B or C in four terms. Which class has which card is
// decided here, by the name of its level; what stands on a card, and where, is in the web app (features/cards).
const FORMS = [
  ['high', /^(std|class|इयत्ता)\.?\s*(8|9|10|८|९|१०)(?![\d०-९])/i],
  ['mid', /^(std|class|इयत्ता)\.?\s*[5-7५-७](?![\d०-९])/i],
  ['low', /^(std|class|इयत्ता)\.?\s*[1-4१-४](?![\d०-९])/i],
  ['kg', /^(senior|sr\.?|upper)\s*kg|^ukg|^balwadi|मोठा शिशु|बालवाडी/i],
  ['jkg', /^(junior|jr\.?|lower)\s*kg|^lkg|^nursery|छोटा शिशु|नर्सरी/i], // Nursery has no card of its own
];
const formOf = (level = '') => FORMS.find(([, name]) => name.test(level.trim()))?.[0] ?? null;

// The places of a card and what may stand there. Terms are 1–4 (quarter, half year, three quarters, year).
const GRADE = /^[ABC]$/;
const PLACES = [
  [/^\d{1,2}\.\d{1,2}\.[1-4]$/, GRADE], // skill: section, line, term
  [/^nature\.\d{1,2}\.[1-4]$/, /^Y$/],
  [/^(care|home)\.[1-4]\.[12]$/, GRADE], // behaviour of the child, of the parents: column, half
  [/^meet\.[1-3]\.who$/, /^(mother|father|both)$/],
  [/^meet\.[1-3]\.topic$/, /^.{1,80}$/su],
  [/^(about\.[12]|skills)$/, /^.{1,180}$/su],
  [/^remark\.[12]$/, GRADE],
  // A few words beside a grade.
  [/^(\d{1,2}\.\d{1,2}\.[1-4]|(care|home)\.[1-4]\.[12])\.note$/, /^.{1,60}$/su],
  [/^remark\.[12]\.note$/, /^.{1,120}$/su],
];
const fits = (place, value) => PLACES.some(([name, allowed]) => name.test(place) && (value === null || allowed.test(value)));

const q = (sql, replacements) => m.sequelize.query(sql, { replacements, type: QueryTypes.SELECT });

// The children of a class with what is filled in.
async function sheet(req, section, form) {
  const rows = await q(
    `SELECT e.id AS "enrollmentId", e.student_id AS "studentId", e.roll_number AS "rollNumber", ${childName('st')} AS name, st.photo_key AS "photoKey",
            coalesce(f.answers, '{}') AS answers
     FROM enrollments e JOIN students st ON st.id = e.student_id LEFT JOIN report_forms f ON f.enrollment_id = e.id
     WHERE e.school_id = :s AND e.class_section_id = :id AND ${inClass('e')} ORDER BY e.roll_number NULLS LAST, st.name, st.id`,
    { s: req.school.id, id: section.id },
  );
  return { section: { id: section.id, name: section.name }, form, children: await storage.withThumbs(rows) };
}

// Only the places that are sent change, in one statement: two teachers can fill in the same card at the same time. null empties one.
async function save(req, enrollment, answers) {
  const [row] = await q(
    `INSERT INTO report_forms AS f (school_id, academic_year_id, enrollment_id, answers, updated_by)
     VALUES (:s, :y, :e, jsonb_strip_nulls(CAST(:a AS jsonb)), :u)
     ON CONFLICT (enrollment_id) DO UPDATE SET answers = jsonb_strip_nulls(f.answers || CAST(:a AS jsonb)), updated_by = :u, updated_at = now()
     RETURNING answers`,
    { s: req.school.id, y: enrollment.academicYearId, e: enrollment.id, a: JSON.stringify(answers), u: req.user.id },
  );
  return row.answers;
}

// What a card shows besides the marks, by enrollment. `who`: SQL about the enrollment e. Months are 1–12; of several weighings in a
// month the last one counts.
async function filled(req, year, who, values) {
  const r = { ...values, s: req.school.id, present: PRESENT, from: year.startDate, to: year.endDate };
  const [children, days, checks] = await Promise.all([
    q(
      `SELECT e.id, st.photo_key AS "photoKey", coalesce(f.answers, '{}') AS answers
       FROM enrollments e JOIN students st ON st.id = e.student_id LEFT JOIN report_forms f ON f.enrollment_id = e.id WHERE e.school_id = :s AND ${who}`,
      r,
    ),
    q(
      `SELECT e.id, c.* FROM enrollments e CROSS JOIN LATERAL (
         SELECT extract(month FROM a.date)::int AS month, count(*) FILTER (WHERE a.status IN (:present))::int AS present,
                count(*) FILTER (WHERE a.status NOT IN (:present))::int AS absent
         FROM attendance a WHERE a.enrollment_id = e.id AND ${countedDay('a')} GROUP BY 1) c
       WHERE e.school_id = :s AND ${who}`,
      r,
    ),
    q(
      `SELECT e.id, extract(month FROM h.checked_on)::int AS month, (array_agg(h.weight_kg::float ORDER BY h.checked_on DESC, h.id DESC) FILTER (WHERE h.weight_kg IS NOT NULL))[1] AS weight,
              (array_agg(h.height_cm::float ORDER BY h.checked_on DESC, h.id DESC) FILTER (WHERE h.height_cm IS NOT NULL))[1] AS height
       FROM enrollments e JOIN health_checks h ON h.student_id = e.student_id AND h.checked_on BETWEEN :from AND :to
       WHERE e.school_id = :s AND ${who} GROUP BY 1, 2`,
      r,
    ),
  ]);
  const months = new Map(children.map((c) => [c.id, {}]));
  for (const { id, month, ...what } of [...days, ...checks]) Object.assign((months.get(id)[month] ??= {}), what);
  const list = await Promise.all(
    children.map(async (c) => [c.id, { photoUrl: await storage.urlFor(c.photoKey), answers: c.answers, months: months.get(c.id) }]),
  );
  return new Map(list);
}

module.exports = { formOf, fits, sheet, save, filled };
