const { Op, literal } = require('sequelize');

// A child belongs to their class for the whole year unless they left. The other statuses (promoted, detained, graduated)
// are set by the new-year wizard, often weeks before the running year ends, and are what a closed year shows for good.
// Children the wizard marks as leaving stay in class until their last day, the end of the year (exited_on).
// So "who is in this class" is always asked with one of these two, never with status = 'active'.
const IN_CLASS = { [Op.or]: [{ status: { [Op.notIn]: ['left', 'transferred'] } }, { exitedOn: { [Op.gt]: literal('CURRENT_DATE') } }] };
const inClass = (alias) => `(${alias}.status NOT IN ('left', 'transferred') OR ${alias}.exited_on > CURRENT_DATE)`;

// The same question about a child instead of a class (`alias`: students): the wizard already sets students.status to
// graduated or left while the old year still runs.
const atSchool = (alias) =>
  `(${alias}.status = 'active' OR EXISTS (SELECT 1 FROM enrollments oe JOIN academic_years oy ON oy.id = oe.academic_year_id AND oy.status <> 'closed'
    WHERE oe.student_id = ${alias}.id AND ${inClass('oe')}))`;

// SQL condition for attendance rows that count in totals: marks on a day later declared a holiday, or on a weekly off,
// do not. Exam days and events are school days. `school` is the replacement :s or a column holding the school's id.
const countedDay = (alias, school = ':s') =>
  `${alias}.date NOT IN (SELECT date FROM holidays WHERE school_id = ${school} AND type = 'holiday')
   AND extract(dow FROM ${alias}.date)::int <> ALL ((SELECT weekly_offs FROM schools WHERE id = ${school})::int[])`;

// The counted days from :from to :to as a subquery, for `date IN (…)` over many children: Postgres then visits only those
// days in the (school_id, date) index instead of checking every row.
const countedDays = `SELECT d.date FROM (SELECT generate_series(CAST(:from AS date), CAST(:to AS date), '1 day')::date AS date) d WHERE ${countedDay('d')}`;

module.exports = { IN_CLASS, inClass, atSchool, countedDay, countedDays };
