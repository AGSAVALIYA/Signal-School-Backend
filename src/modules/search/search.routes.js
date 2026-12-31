const router = require('express').Router();
const { z } = require('zod');
const { QueryTypes } = require('sequelize');
const validate = require('../../middlewares/validate');
const { yearScope } = require('../../middlewares/auth');
const m = require('../../db/models');
const storage = require('../../utils/storage');
const { can } = require('../../config/permissions');
const { likeSafe, searchTerms } = require('../../utils/http');
const { todayIn } = require('../../utils/dates');
const { searchSql } = require('../students/students.service');
const { childName } = require('../../utils/language');

const EACH = 6; // of every kind: more are found by typing more

// Everything in the school with a name, for the one search box of the web app: children (also those who left), people, classes,
// subjects and topics, holidays, activities, years. One query, so that a search costs one trip to the database; what
// somebody may not open is not searched. The web app finds its own pages, tabs and settings by itself.
router.get(
  '/search',
  yearScope({ required: false }),
  validate({ query: z.object({ q: z.string().trim().min(1).max(100) }).passthrough() }),
  async (req, res) => {
    const { q } = req.v.query;
    const { words } = searchTerms(q);
    const child = searchSql(q);
    const office = can(req, 'users.manage');
    // Every typed word begins a word of these texts, in any order: "maths 5" finds Maths of Std 5 A, "a" does not find Maths.
    // (A space before each word instead of the regular expressions' \m, which does not know Indian letters everywhere.)
    const begins = (texts, joined) => words.map((_, i) => `concat_ws(' ', '', ${texts.join(', ')}) ILIKE :b${i}`).join(joined);
    const all = (...texts) => begins(texts, ' AND ');
    const any = (...texts) => `(${begins(texts, ' OR ')})`;
    const className = `cs.name, regexp_replace(cs.name, '(\\d)\\s+', '\\1', 'g')`; // "Std 5 A" is found as "5a" too
    // The subjects of the year, those of the person's own classes first, with their names in every language: made once, before
    // the topics are read, as the year of a school has thousands of them.
    const taught = `WITH taught AS MATERIALIZED (
      SELECT sb.id, sb.name, cs.id AS "sectionId", cs.name AS "sectionName", concat_ws(' ', ${className}) AS class,
             concat_ws(' ', sb.name, (SELECT string_agg(value, ' ') FROM jsonb_each_text(sb.name_translations))) AS names,
             rank() OVER (ORDER BY NOT EXISTS (SELECT 1 FROM teacher_assignments ta WHERE ta.class_section_id = cs.id AND ta.user_id = :u),
                                   g.sort_order, cs.sort_order, sb.sort_order) AS place
      FROM subjects sb JOIN class_sections cs ON cs.id = sb.class_section_id JOIN grades g ON g.id = cs.grade_id
      WHERE sb.school_id = :s AND sb.academic_year_id = :y)`;
    const kinds = {
      // Those whose name starts so first, and those still at school before those who left.
      students: `SELECT x.*, le.name AS "sectionName" FROM (
                 SELECT s.id, ${childName('s')} AS name, s.gr_number AS "grNumber", s.status, s.photo_key AS "photoKey" FROM students s
                 WHERE s.school_id = :s AND ${child.sql} ORDER BY s.status <> 'active', ${childName('s')} NOT ILIKE :start, s.name, s.id LIMIT ${EACH}) x
               LEFT JOIN LATERAL (
                 SELECT cs.name FROM enrollments e JOIN class_sections cs ON cs.id = e.class_section_id JOIN academic_years y ON y.id = e.academic_year_id
                 WHERE e.student_id = x.id ORDER BY y.start_date DESC LIMIT 1) le ON true
               ORDER BY x.status <> 'active', x.name NOT ILIKE :start, x.name, x.id`,
      staff:
        office &&
        `SELECT u.id, u.name, us.role, sr.name AS "roleName", sr.name_translations AS "roleNames", u.status, u.photo_key AS "photoKey" FROM users u
       JOIN user_schools us ON us.user_id = u.id AND us.school_id = :s LEFT JOIN staff_roles sr ON sr.id = us.staff_role_id
       WHERE (${words.map((_, i) => `u.name ILIKE :w${i}`).join(' AND ')}) OR u.email ILIKE :part OR u.username ILIKE :part OR (:digits <> '' AND u.phone LIKE '%' || :digits || '%')
       ORDER BY u.status <> 'active', u.name NOT ILIKE :start, u.name, u.id LIMIT ${EACH}`,
      sections: `SELECT cs.id, cs.name, u.name AS "teacherName" FROM class_sections cs JOIN grades g ON g.id = cs.grade_id
               LEFT JOIN teacher_assignments ta ON ta.class_section_id = cs.id AND ta.role = 'class_teacher' LEFT JOIN users u ON u.id = ta.user_id
               WHERE cs.school_id = :s AND cs.academic_year_id = :y AND ${all(className)} ORDER BY g.sort_order, cs.sort_order, cs.name LIMIT ${EACH}`,
      subjects: `SELECT id, name, "sectionId", "sectionName" FROM taught WHERE ${any('names')} AND ${all('names', 'class')} ORDER BY place, id LIMIT ${EACH}`,
      topics: `SELECT t.id, t.content AS name, t.month, sb.id AS "subjectId", sb.name AS "subjectName", sb."sectionName"
             FROM taught sb JOIN topics t ON t.subject_id = sb.id
             WHERE ${any('t.content')} AND ${all('t.content', 'sb.names', 'sb.class')}
             ORDER BY sb.place, t.month <> :month, t.sort_order, t.id LIMIT ${EACH}`,
      holidays: `SELECT name, type, min(date)::text AS "from", max(date)::text AS "to" FROM holidays
               WHERE school_id = :s AND date BETWEEN :start_date AND :end_date AND ${all('name')} GROUP BY name, type ORDER BY min(date) LIMIT ${EACH}`,
      activities:
        can(req, 'structure.manage') &&
        `SELECT id, name FROM activity_groups WHERE school_id = :s AND academic_year_id = :y AND ${all('name')} ORDER BY name, id LIMIT ${EACH}`,
      years:
        can(req, 'years.manage') &&
        `SELECT id, name, status FROM academic_years WHERE school_id = :s AND ${all('name')} ORDER BY start_date DESC LIMIT ${EACH}`,
    };
    const asked = Object.entries(kinds).filter(([, sql]) => sql);
    const { digits } = searchTerms(q);
    const [found] = await m.sequelize.query(
      `${taught} SELECT ${asked.map(([kind, sql]) => `(SELECT coalesce(json_agg(r), '[]') FROM (${sql}) r) AS ${kind}`).join(',\n')}`,
      {
        type: QueryTypes.SELECT,
        replacements: {
          month: Number(todayIn(req.school.timezone).slice(5, 7)),
          ...child.values,
          ...Object.fromEntries(words.map((w, i) => [`b${i}`, `% ${w.slice(1)}`])), // w is %word%
          s: req.school.id,
          y: req.year?.id ?? 0,
          u: req.user.id,
          start: `${likeSafe(q)}%`,
          part: `%${likeSafe(q)}%`,
          digits: digits ?? '',
          start_date: req.year?.startDate ?? '1900-01-01',
          end_date: req.year?.endDate ?? '1900-01-01',
        },
      },
    );
    const [students, staff] = await Promise.all([storage.withThumbs(found.students), storage.withThumbs(found.staff ?? [])]);
    res.json({ data: { ...found, students, staff } });
  },
);

module.exports = router;
