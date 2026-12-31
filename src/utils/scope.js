const { TeacherAssignment, AcademicYear } = require('../db/models');
const { STAFF } = require('../config/permissions');
const { notFound, forbidden, AppError } = require('./errors');

// Load a record only if it belongs to the caller's school; otherwise 404 (no existence leak).
async function findInSchool(Model, id, req, options = {}) {
  const row = await Model.findOne({ ...options, where: { ...(options.where || {}), id, schoolId: req.school.id } });
  if (!row) throw notFound();
  return row;
}

const isStaff = (req) => STAFF.includes(req.role);

// Teachers write only to sections they are assigned to (class teacher, or subject teacher for that subject). For the others it is
// `requirePerm` that says whether they may write at all.
const wholeSchool = (req) => req.role !== 'teacher';
async function assertSectionWrite(req, classSectionId, subjectId) {
  if (wholeSchool(req)) return;
  const rows = await TeacherAssignment.findAll({ where: { userId: req.user.id, classSectionId }, attributes: ['role', 'subjectId'], raw: true });
  const ok = rows.some((r) => r.role === 'class_teacher' || subjectId === undefined || r.subjectId === subjectId);
  if (!ok) throw forbidden();
}

// Closed years are read-only unless an admin has unlocked them temporarily.
function assertYearWritable(year) {
  const unlocked = year.unlockedUntil && new Date(year.unlockedUntil) > new Date();
  if (year.status === 'closed' && !unlocked) throw new AppError(423, 'YEAR_CLOSED');
}

// Same check for a record that only knows its year's id (subject, activity, assignment, …).
const assertYearIdWritable = async (yearId) => assertYearWritable(await AcademicYear.findByPk(yearId));

module.exports = { findInSchool, isStaff, wholeSchool, assertSectionWrite, assertYearWritable, assertYearIdWritable };
