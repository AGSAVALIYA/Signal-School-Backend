const { DEFAULT_LOOK } = require('../../modules/schools/look');
const { normalizePhone } = require('../../utils/phone');

module.exports = (sequelize, DT) => {
  const Organization = sequelize.define(
    'Organization',
    {
      name: { type: DT.TEXT, allowNull: false },
      headOffice: DT.TEXT,
      contactNumber: DT.TEXT,
      settings: { type: DT.JSONB, defaultValue: {} },
    },
    { tableName: 'organizations' },
  );

  const School = sequelize.define(
    'School',
    {
      organizationId: { type: DT.INTEGER, allowNull: false },
      name: { type: DT.TEXT, allowNull: false },
      address: DT.TEXT,
      contactNumber: DT.TEXT,
      location: DT.TEXT,
      udiseCode: DT.TEXT,
      logoKey: DT.TEXT,
      defaultLanguage: { type: DT.TEXT, defaultValue: 'en' },
      timezone: { type: DT.TEXT, defaultValue: 'Asia/Kolkata' },
      grPrefix: { type: DT.TEXT, defaultValue: '' },
      nextGrNumber: { type: DT.INTEGER, defaultValue: 1 },
      attendanceEditDays: { type: DT.INTEGER, defaultValue: 7 },
      weeklyOffs: { type: DT.ARRAY(DT.INTEGER), defaultValue: [0] },
      look: { type: DT.JSONB, allowNull: false, defaultValue: DEFAULT_LOOK },
      status: { type: DT.TEXT, defaultValue: 'active' },
    },
    { tableName: 'schools' },
  );

  const User = sequelize.define(
    'User',
    {
      organizationId: { type: DT.INTEGER, allowNull: false },
      name: { type: DT.TEXT, allowNull: false },
      email: {
        type: DT.CITEXT,
        set(v) {
          this.setDataValue('email', v ? String(v).trim().toLowerCase() : null);
        },
      },
      phone: {
        type: DT.TEXT,
        set(v) {
          this.setDataValue('phone', normalizePhone(v));
        },
      },
      username: {
        type: DT.CITEXT,
        set(v) {
          this.setDataValue('username', v ? String(v).trim().toLowerCase() : null);
        },
      },
      passwordHash: { type: DT.TEXT, allowNull: false },
      mustChangePassword: { type: DT.BOOLEAN, defaultValue: true },
      status: { type: DT.TEXT, defaultValue: 'active' },
      preferredLanguage: DT.TEXT,
      look: DT.JSONB,
      photoKey: DT.TEXT,
      tokenVersion: { type: DT.INTEGER, defaultValue: 0 },
      lastLoginAt: DT.DATE,
      failedLoginCount: { type: DT.INTEGER, defaultValue: 0 },
      lockedUntil: DT.DATE,
    },
    {
      tableName: 'users',
      defaultScope: { attributes: { exclude: ['passwordHash'] } },
      scopes: { withSecret: { attributes: { include: ['passwordHash'] } } },
    },
  );

  const UserSchool = sequelize.define(
    'UserSchool',
    {
      userId: { type: DT.INTEGER, allowNull: false },
      schoolId: { type: DT.INTEGER, allowNull: false },
      role: { type: DT.TEXT, allowNull: false },
      staffRoleId: DT.INTEGER,
      isDefault: { type: DT.BOOLEAN, defaultValue: false },
    },
    { tableName: 'user_schools' },
  );

  const StaffRole = sequelize.define(
    'StaffRole',
    {
      organizationId: { type: DT.INTEGER, allowNull: false },
      builtin: DT.TEXT,
      name: DT.TEXT,
      nameTranslations: { type: DT.JSONB, defaultValue: {} },
      scope: DT.TEXT,
      permissions: { type: DT.JSONB, defaultValue: {} },
    },
    { tableName: 'staff_roles' },
  );

  const RefreshToken = sequelize.define(
    'RefreshToken',
    {
      userId: { type: DT.INTEGER, allowNull: false },
      tokenHash: { type: DT.TEXT, allowNull: false },
      expiresAt: { type: DT.DATE, allowNull: false },
      revokedAt: DT.DATE,
      rotatedAt: DT.DATE,
    },
    { tableName: 'refresh_tokens' },
  );

  return { Organization, School, User, UserSchool, StaffRole, RefreshToken };
};
