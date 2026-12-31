const { QueryTypes } = require('sequelize');
const m = require('../../db/models');
const storage = require('../../utils/storage');
const xlsx = require('../../utils/xlsx');
const { PRESENT } = require('../attendance/attendance.service');
const { inClass, countedDay } = require('../../utils/enrollment');
const { safeName } = require('../../utils/http');
const forms = require('./forms');
const { childName } = require('../../utils/language');

// Results: what the marks of a term, or of all terms together (YEAR), come to for a child, a class and the whole school.
const TERMS = ['S1', 'S2', 'ANNUAL'];
const YEAR = 'YEAR';
const termsOf = (term) => (term === YEAR ? TERMS : [term]);

const q = (sql, replacements) => m.sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
const GIVEN = `(r.marks IS NOT NULL OR coalesce(r.grade, '') <> '')`; // a remark alone is no result
const round = (n) => Math.round(n * 100) / 100;
const percentOf = (part, whole) => (whole ? Math.round((100 * part) / whole) : null);
const isGiven = (r) => Boolean(r) && ((r.marks ?? null) !== null || Boolean(r.grade));

// The term people are working on: the latest one with a result.
async function latestTerm(req, year) {
  const rows = await q(
    `SELECT t.term FROM (VALUES ('S1'), ('S2'), ('ANNUAL')) t(term)
     WHERE EXISTS (SELECT 1 FROM subjects sb JOIN report_entries r ON r.subject_id = sb.id AND r.term = t.term
                   WHERE sb.school_id = :s AND sb.academic_year_id = :y AND ${GIVEN})`,
    { s: req.school.id, y: year.id },
  );
  return TERMS.findLast((term) => rows.some((r) => r.term === term)) ?? TERMS[0];
}

// Several results of one child in one subject as one: marks are added up, grades stand beside each other.
function together(list) {
  if (list.length === 1) return list[0];
  const marked = list.filter((r) => r.marks !== null);
  const whole = marked.length > 0 && marked.every((r) => r.maxMarks !== null);
  return {
    grade:
      list
        .map((r) => r.grade)
        .filter(Boolean)
        .join(', ') || null,
    marks: marked.length ? round(marked.reduce((sum, r) => sum + r.marks, 0)) : null,
    maxMarks: whole ? round(marked.reduce((sum, r) => sum + r.maxMarks, 0)) : null,
    remarks: list.findLast((r) => r.remarks)?.remarks ?? null,
  };
}

// The sum over all subjects that have marks and a maximum. Subjects with a grade only do not count; null when there is nothing to add up.
function totalOf(results) {
  const counted = results.filter((r) => r && r.marks !== null && r.maxMarks !== null);
  if (!counted.length) return null;
  const [marks, maxMarks] = ['marks', 'maxMarks'].map((k) => round(counted.reduce((sum, r) => sum + r[k], 0)));
  return { marks, maxMarks, percent: percentOf(marks, maxMarks) };
}

const subjectsOf = (ids) =>
  q(
    `SELECT sb.id, sb.name, sb.class_section_id AS "sectionId",
            coalesce((SELECT string_agg(DISTINCT u.name, ', ') FROM teacher_assignments ta JOIN users u ON u.id = ta.user_id WHERE ta.subject_id = sb.id),
                     (SELECT min(u.name) FROM teacher_assignments ta JOIN users u ON u.id = ta.user_id
                      WHERE ta.class_section_id = sb.class_section_id AND ta.role = 'class_teacher')) AS teacher
     FROM subjects sb WHERE sb.class_section_id IN (:ids) ORDER BY sb.sort_order, sb.name`,
    { ids },
  );

// The results of children by subject and term, and how often they came. `who`: SQL about the enrollment e.
async function childrenOf(req, who, values, term) {
  const r = { ...values, s: req.school.id, terms: termsOf(term), present: PRESENT };
  const [children, results, attendance] = await Promise.all([
    q(
      `SELECT e.id AS "enrollmentId", e.class_section_id AS "sectionId", e.student_id AS "studentId", e.roll_number AS "rollNumber", ${childName('st')} AS name, st.name_translations->>'mr' AS "marathiName", st.gr_number AS "grNumber",
              st.dob, st.estimated_birth_year AS "estimatedBirthYear", coalesce(nullif(st.guardian_name, ''), nullif(st.father_name, ''), st.mother_name) AS "guardianName"
       FROM enrollments e JOIN students st ON st.id = e.student_id
       WHERE e.school_id = :s AND ${who} ORDER BY e.roll_number NULLS LAST, st.name, st.id`,
      r,
    ),
    q(
      `SELECT r.enrollment_id AS id, json_agg(json_build_object('subjectId', r.subject_id, 'term', r.term, 'grade', r.grade, 'marks', r.marks::float,
              'maxMarks', r.max_marks::float, 'remarks', r.remarks)) AS list
       FROM report_entries r JOIN enrollments e ON e.id = r.enrollment_id
       WHERE e.school_id = :s AND ${who} AND r.term IN (:terms) GROUP BY 1`,
      r,
    ),
    q(
      // Child by child: Postgres then takes their rows from the index; in one join it reads the attendance of the whole school.
      `SELECT e.id, c.total, c.present FROM enrollments e CROSS JOIN LATERAL (
         SELECT count(*)::int AS total, count(*) FILTER (WHERE a.status IN (:present))::int AS present FROM attendance a
         WHERE a.enrollment_id = e.id AND ${countedDay('a')}) c
       WHERE e.school_id = :s AND ${who}`,
      r,
    ),
  ]);
  const listOf = new Map(results.map((x) => [x.id, x.list]));
  const cameOf = new Map(attendance.map((x) => [x.id, x]));
  return children.map(({ sectionId, ...child }) => {
    const bySubject = new Map();
    for (const { subjectId, term: of, ...result } of listOf.get(child.enrollmentId) ?? []) {
      if (!bySubject.has(subjectId)) bySubject.set(subjectId, {});
      bySubject.get(subjectId)[of] = result;
    }
    const { present = 0, total = 0 } = cameOf.get(child.enrollmentId) ?? {};
    return { child, sectionId, bySubject, attendance: { present, total, percent: percentOf(present, total) } };
  });
}
const inOrder = (byTerm = {}) => TERMS.map((term) => byTerm[term]).filter(Boolean);

// Children × subjects of one or several classes, with totals and what is still missing.
async function sheets(req, sections, term) {
  if (!sections.length) return [];
  const ids = sections.map((s) => s.id);
  const [subjects, children] = await Promise.all([subjectsOf(ids), childrenOf(req, `e.class_section_id IN (:ids) AND ${inClass('e')}`, { ids }, term)]);
  return sections.map((section) => {
    const columns = subjects.filter((x) => x.sectionId === section.id).map(({ id, name, teacher }) => ({ id, name, teacher, missing: 0 }));
    const students = children
      .filter((x) => x.sectionId === section.id)
      .map(({ child: { dob: _d, estimatedBirthYear: _e, guardianName: _g, ...child }, bySubject, attendance }) => {
        const results = {};
        for (const column of columns) {
          const given = inOrder(bySubject.get(column.id)).filter(isGiven);
          if (given.length) results[column.id] = together(given);
          else column.missing += 1;
        }
        return { ...child, results, total: totalOf(Object.values(results)), missing: columns.length - Object.keys(results).length, attendance };
      });
    return { section: { id: section.id, name: section.name }, term, subjects: columns, students };
  });
}

// Every class of a year in one line: whose results are complete, and whom to ask for the others.
async function overview(req, year, term) {
  const [sections, subjects] = await Promise.all([
    q(
      `SELECT cs.id, cs.name, (SELECT count(*) FROM enrollments e WHERE e.class_section_id = cs.id AND ${inClass('e')})::int AS children
       FROM class_sections cs JOIN grades g ON g.id = cs.grade_id WHERE cs.school_id = :s AND cs.academic_year_id = :y ORDER BY g.sort_order, cs.sort_order, cs.name`,
      { s: req.school.id, y: year.id },
    ),
    q(
      `SELECT sb.id, count(DISTINCT r.enrollment_id)::int AS given, sum(r.marks) FILTER (WHERE r.max_marks IS NOT NULL)::float AS marks,
              sum(r.max_marks) FILTER (WHERE r.marks IS NOT NULL)::float AS "maxMarks"
       FROM subjects sb JOIN report_entries r ON r.subject_id = sb.id AND r.term IN (:terms) AND ${GIVEN}
       JOIN enrollments e ON e.id = r.enrollment_id AND e.class_section_id = sb.class_section_id AND ${inClass('e')}
       WHERE sb.school_id = :s AND sb.academic_year_id = :y GROUP BY sb.id`,
      { s: req.school.id, y: year.id, terms: termsOf(term) },
    ),
  ]);
  const names = sections.length ? await subjectsOf(sections.map((s) => s.id)) : [];
  const countOf = new Map(subjects.map((x) => [x.id, x]));
  const rows = sections.map((section) => {
    const all = names.filter((x) => x.sectionId === section.id).map((x) => ({ ...x, ...(countOf.get(x.id) ?? { given: 0, marks: 0, maxMarks: 0 }) }));
    const missing = section.children ? all.filter((x) => x.given < section.children) : [];
    const sum = (k) => all.reduce((n, x) => n + (x[k] ?? 0), 0);
    return {
      ...section,
      subjects: all.length,
      missing: missing.map(({ id, name, teacher, given }) => ({ id, name, teacher, children: section.children - given })),
      percent: percentOf(sum('marks'), sum('maxMarks')),
    };
  });
  return { term, sections: rows };
}

// What stands on report cards: of one child, or of everybody in a class.
async function cards(req, year, { enrollmentId, section }, term) {
  const who = enrollmentId ? 'e.id = :id' : `e.class_section_id = :id AND ${inClass('e')}`;
  const form = forms.formOf((await m.Grade.findByPk(section.gradeId, { attributes: ['name'], raw: true }))?.name);
  const [subjects, children, logoUrl, filled] = await Promise.all([
    subjectsOf([section.id]),
    childrenOf(req, who, { id: enrollmentId ?? section.id }, term),
    storage.urlFor(req.school.logoKey),
    form && forms.filled(req, year, who, { id: enrollmentId ?? section.id }),
  ]);
  const none = { grade: null, marks: null, maxMarks: null, remarks: null };
  const list = children.map(({ child: { rollNumber, studentId, enrollmentId: id, ...student }, bySubject, attendance }) => {
    const lines = subjects.map((s) => {
      const given = inOrder(bySubject.get(s.id));
      return { subject: s.name, ...(given.length ? together(given) : none), ...(term === YEAR && { terms: bySubject.get(s.id) ?? {} }) };
    });
    return {
      student: { id: studentId, ...student },
      section: section.name,
      rollNumber,
      subjects: lines,
      total: totalOf(lines),
      attendance,
      ...filled?.get(id),
    };
  });
  return {
    form, // the printed card of the school that this class has, or null
    school: { name: req.school.name, address: req.school.address, logoUrl },
    year: { id: year.id, name: year.name, startDate: year.startDate, endDate: year.endDate },
    term,
    // The terms side by side on a card of the whole year: only those in which the class has a result.
    ...(term === YEAR && { terms: TERMS.filter((of) => list.some((c) => c.subjects.some((s) => isGiven(s.terms[of])))) }),
    cards: list,
  };
}

// Attendance and result of the whole year for each child, to decide who moves up: { enrollmentId: { attendance, result } } in percent.
async function yearsWork(school, yearId) {
  const rows = await q(
    `SELECT e.id, a.percent AS attendance, r.percent AS result FROM enrollments e
     LEFT JOIN (SELECT enrollment_id, round(100.0 * count(*) FILTER (WHERE status IN (:present)) / count(*))::int AS percent
                FROM attendance a WHERE a.school_id = :s AND a.academic_year_id = :y AND ${countedDay('a')} GROUP BY 1) a ON a.enrollment_id = e.id
     LEFT JOIN (SELECT enrollment_id, round(100.0 * sum(marks) / nullif(sum(max_marks), 0))::int AS percent
                FROM report_entries WHERE school_id = :s AND academic_year_id = :y AND marks IS NOT NULL AND max_marks IS NOT NULL GROUP BY 1) r ON r.enrollment_id = e.id
     WHERE e.school_id = :s AND e.academic_year_id = :y`,
    { s: school, y: yearId, present: PRESENT },
  );
  return new Map(rows.map(({ id, ...work }) => [id, work]));
}

// ---- Excel ----
const cell = (r) => (!r ? null : (r.marks ?? r.grade));
function sheetOf({ section, subjects, students }) {
  return {
    name: section.name,
    still: 3,
    columns: [
      ['Roll', 6],
      ['GR', 11],
      ['Name', 28],
      ...subjects.map((s) => {
        // "Maths (50)" when everybody was marked out of the same.
        const most = new Set(students.map((c) => c.results[s.id]?.maxMarks).filter(Boolean));
        return [most.size === 1 ? `${s.name} (${[...most][0]})` : s.name, Math.max(10, Math.min(24, s.name.length + 6))];
      }),
      ['Total', 8],
      ['Out of', 8],
      ['%', 6],
      ['Attendance %', 13],
    ],
    rows: students.map((c) => [
      c.rollNumber,
      c.grNumber,
      c.name,
      ...subjects.map((s) => cell(c.results[s.id])),
      c.total?.marks ?? null,
      c.total?.maxMarks ?? null,
      c.total?.percent ?? null,
      c.attendance.percent,
    ]),
  };
}

async function file(req, year, section, term) {
  const sections = section
    ? [section]
    : await m.ClassSection.findAll({
        where: { schoolId: req.school.id, academicYearId: year.id },
        include: [{ model: m.Grade, attributes: [] }],
        order: m.SECTION_ORDER,
      });
  const list = (await sheets(req, sections, term)).map(sheetOf);
  if (!section) {
    const { sections: rows } = await overview(req, year, term);
    list.unshift({
      name: 'Classes',
      columns: [
        ['Class', 16],
        ['Children', 10],
        ['Subjects', 10],
        ['Average %', 11],
        ['Marks missing in', 60],
      ],
      rows: rows.map((r) => [r.name, r.children, r.subjects, r.percent, r.missing.map((x) => x.name).join(', ')]),
    });
  }
  return { name: safeName(`results-${section ? `${section.name}-` : ''}${year.name}-${term}.xlsx`), body: await xlsx(list) };
}

module.exports = { TERMS, YEAR, latestTerm, sheets, overview, cards, yearsWork, file };
