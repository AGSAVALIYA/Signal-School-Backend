module.exports = (sequelize, DT) => {
  // An attendance machine for the staff. Its punches have no model: they are only written and read in bulk (staffAttendance.service.js).
  const StaffMachine = sequelize.define(
    'StaffMachine',
    {
      schoolId: { type: DT.INTEGER, allowNull: false },
      name: { type: DT.TEXT, allowNull: false },
      serial: { type: DT.TEXT, allowNull: false },
      stamp: { type: DT.TEXT, allowNull: false, defaultValue: '0' },
      fetchAll: { type: DT.BOOLEAN, allowNull: false, defaultValue: true },
      commands: { type: DT.JSONB, allowNull: false, defaultValue: [] },
      problem: DT.TEXT,
      lastSeenAt: DT.DATE,
      removedAt: DT.DATE,
    },
    { tableName: 'staff_machines' },
  );

  // Somebody the machine knows. `userId`: who of the staff that is; `ignored`: nobody of the staff.
  const MachinePerson = sequelize.define(
    'MachinePerson',
    {
      schoolId: { type: DT.INTEGER, allowNull: false },
      machineId: { type: DT.INTEGER, allowNull: false },
      number: { type: DT.TEXT, allowNull: false },
      name: { type: DT.TEXT, allowNull: false, defaultValue: '' },
      userId: DT.INTEGER,
      ignored: { type: DT.BOOLEAN, allowNull: false, defaultValue: false },
    },
    { tableName: 'machine_people' },
  );

  return { StaffMachine, MachinePerson };
};
