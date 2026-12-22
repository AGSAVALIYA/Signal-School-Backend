const { Op } = require('sequelize');

// A child belongs to their class for the whole year unless they left. The other statuses (promoted, detained, graduated)
// are set by the new-year wizard, often weeks before the running year ends, and are what a closed year shows for good.
// So "who is in this class" is always asked with one of these two, never with status = 'active'.
const IN_CLASS = { status: { [Op.notIn]: ['left', 'transferred'] } };
const inClass = (alias) => `${alias}.status NOT IN ('left', 'transferred')`;

// SQL condition for attendance rows that count in totals: marks on a day later declared a holiday, or on a weekly off,
// do not. Exam days and events are school days. Needs the replacement :s (school id).
const countedDay = (alias) =>
  `${alias}.date NOT IN (SELECT date FROM holidays WHERE school_id = :s AND type = 'holiday')
   AND extract(dow FROM ${alias}.date)::int <> ALL ((SELECT weekly_offs FROM schools WHERE id = :s)::int[])`;

// The counted days from :from to :to as a subquery, for `date IN (…)` over many children: Postgres then visits only those
// days in the (school_id, date) index instead of checking every row.
const countedDays = `SELECT d.date FROM (SELECT generate_series(CAST(:from AS date), CAST(:to AS date), '1 day')::date AS date) d WHERE ${countedDay('d')}`;

module.exports = { IN_CLASS, inClass, countedDay, countedDays };
