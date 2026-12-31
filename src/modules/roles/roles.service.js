const { StaffRole } = require('../../db/models');
const { permissionsOf } = require('../../config/permissions');

// The rows of a trust: its own roles, and what it changed about the built-in ones.
const rolesOf = (organizationId, options) => StaffRole.findAll({ where: { organizationId }, raw: true, ...options });

// Memberships (plain rows) with `permissions` and, for an own role of the trust, `roleName` and `roleNames`, its name in other languages.
const withPermissions = (memberships, roles) =>
  memberships.map((m) => {
    const own = roles.find((r) => (m.staffRoleId ? r.id === m.staffRoleId : r.builtin === m.role));
    return { ...m, roleName: own?.name ?? null, roleNames: own?.name ? own.nameTranslations : {}, permissions: permissionsOf(m.role, own) };
  });

module.exports = { rolesOf, withPermissions };
