// Single source of truth for who may do what. Roles are per school (user_schools.role).
// A trust can change what the built-in roles may do and add roles of its own (staff_roles): then this is only the standard.
// `support` is staff who do not teach (helpers, drivers, cooks): in the list of staff, without a login and without any permission.
const ROLES = ['owner', 'admin', 'clerk', 'teacher', 'support'];

const P = {
  'org.manage': ['owner'],
  'school.manage': ['owner', 'admin'],
  'years.manage': ['owner', 'admin'],
  'structure.manage': ['owner', 'admin'],
  'users.manage': ['owner', 'admin'],
  'staff.attendance': ['owner', 'admin'], // see when the staff came, and connect the machine at the door
  'work.review': ['owner', 'admin'], // see and judge the work of the teachers; they never see what is written there
  'students.write': ['owner', 'admin', 'clerk', 'teacher'],
  'students.leave': ['owner', 'admin', 'clerk'],
  'students.import': ['owner', 'admin', 'clerk'],
  'students.aadhaar': ['owner', 'admin', 'clerk'], // read the whole number; to enter it, students.write is enough
  'students.gr': ['owner', 'admin', 'clerk'], // change the register (GR) number of a child who is there already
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

// What a role can be given. The owner always has everything, so that nobody can lock everybody out; managing the trust and its roles
// is only for owners. Those who work with their own classes cannot get what concerns the whole school.
const EVERYTHING = Object.keys(P);
const OFFERED = {
  trust: EVERYTHING, // not a choice: a role 'trust' is an owner under another name
  school: EVERYTHING.filter((perm) => perm !== 'org.manage'),
  classes: [
    'students.write',
    'students.aadhaar',
    'students.gr',
    'attendance.write',
    'diary.write',
    'health.write',
    'syllabus.complete',
    'syllabus.edit',
    'marks.write',
    'books.manage',
    'reports.view',
  ],
};
const EDITABLE = ['admin', 'clerk', 'teacher'];
// Which built-in role an own one of the trust stands on.
const BASE = { classes: 'teacher', school: 'clerk', trust: 'owner' };
const scopeOf = (role) => (role === 'teacher' ? 'classes' : 'school');
const standard = (role) => EVERYTHING.filter((perm) => P[perm].includes(role));

// What somebody may do with a role. `own`: the row of staff_roles that belongs to it, a role of the trust or what it changed.
function permissionsOf(role, own) {
  if (role === 'support') return [];
  if (role === 'owner' || !own) return standard(role);
  const usual = own.builtin ? standard(role) : [];
  return OFFERED[scopeOf(role)].filter((perm) => own.permissions[perm] ?? usual.includes(perm));
}

// `who`: a request, a membership (both have `permissions`) or the name of a built-in role.
const can = (who, perm) => (typeof who === 'string' ? standard(who) : (who.permissions ?? [])).includes(perm);

// The rights that run a school. Nobody gives a role, or gets into the account of somebody, with one of these that they do not have.
const POWERS = ['org.manage', 'school.manage', 'years.manage', 'structure.manage', 'users.manage', 'audit.view'];
const mayManage = (who, theirs) => POWERS.every((perm) => !theirs.includes(perm) || can(who, perm));

module.exports = { ROLES, P, STAFF, BASE, EDITABLE, OFFERED, scopeOf, standard, permissionsOf, can, mayManage };
