// Single source of truth for who may do what. Roles are per school (user_schools.role).
// `support` is staff who do not teach (helpers, drivers, cooks): in the list of staff, without a login and without any permission.
const ROLES = ['owner', 'admin', 'clerk', 'teacher', 'support'];

const P = {
  'org.manage': ['owner'],
  'school.manage': ['owner', 'admin'],
  'years.manage': ['owner', 'admin'],
  'structure.manage': ['owner', 'admin'],
  'users.manage': ['owner', 'admin'],
  'students.write': ['owner', 'admin', 'clerk', 'teacher'],
  'students.leave': ['owner', 'admin', 'clerk'],
  'students.import': ['owner', 'admin', 'clerk'],
  'attendance.write': ['owner', 'admin', 'teacher'],
  'attendance.override': ['owner', 'admin'],
  'diary.write': ['owner', 'admin', 'teacher'],
  'health.write': ['owner', 'admin', 'clerk', 'teacher'],
  'syllabus.edit': ['owner', 'admin'],
  'syllabus.complete': ['owner', 'admin', 'teacher'],
  'marks.write': ['owner', 'admin', 'teacher'],
  'books.manage': ['owner', 'admin'], // a book of all schools: owner only
  'reports.view': ['owner', 'admin', 'clerk', 'teacher'],
  'audit.view': ['owner', 'admin'],
};

const STAFF = ['owner', 'admin']; // roles that bypass teacher section assignment checks

const can = (role, perm) => Boolean(P[perm] && P[perm].includes(role));

module.exports = { ROLES, P, STAFF, can };
