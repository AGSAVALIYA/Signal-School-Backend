module.exports = (sequelize, DT) => {
  const Student = sequelize.define(
    'Student',
    {
      schoolId: { type: DT.INTEGER, allowNull: false },
      grNumber: { type: DT.TEXT, allowNull: false },
      name: { type: DT.TEXT, allowNull: false },
      nameTranslations: { type: DT.JSONB, defaultValue: {} },
      gender: DT.TEXT,
      dob: DT.DATEONLY,
      dobIsApproximate: { type: DT.BOOLEAN, defaultValue: false },
      estimatedBirthYear: DT.SMALLINT,
      bloodGroup: DT.TEXT,
      address: DT.TEXT,
      fatherName: DT.TEXT,
      motherName: DT.TEXT,
      guardianName: DT.TEXT,
      guardianRelation: DT.TEXT,
      guardianPhone: DT.TEXT,
      guardianPhone2: { type: DT.TEXT, field: 'guardian_phone_2' },
      aadhaarLast4: { type: DT.CHAR(4), field: 'aadhaar_last4' },
      aadhaarEncrypted: DT.TEXT,
      aadhaarLookup: DT.TEXT,
      photoKey: DT.TEXT,
      admissionDate: DT.DATEONLY,
      status: { type: DT.TEXT, defaultValue: 'active' },
      leftOn: DT.DATEONLY,
      leftReason: DT.TEXT,
      leftNote: DT.TEXT,
      leftToSchool: DT.TEXT,
      consentPhoto: { type: DT.BOOLEAN, defaultValue: false },
    },
    { tableName: 'students' },
  );
  // Answers and the audit log say only that there is a whole number.
  Student.prototype.toJSON = function toJSON() {
    const { aadhaarEncrypted, ...s } = this.get({ plain: true });
    delete s.aadhaarLookup;
    return { ...s, hasAadhaar: Boolean(aadhaarEncrypted) };
  };

  const Enrollment = sequelize.define(
    'Enrollment',
    {
      schoolId: { type: DT.INTEGER, allowNull: false },
      academicYearId: { type: DT.INTEGER, allowNull: false },
      studentId: { type: DT.INTEGER, allowNull: false },
      classSectionId: { type: DT.INTEGER, allowNull: false },
      rollNumber: DT.INTEGER,
      status: { type: DT.TEXT, defaultValue: 'active' },
      enrolledOn: DT.DATEONLY,
      exitedOn: DT.DATEONLY,
      previousEnrollmentId: DT.INTEGER,
    },
    { tableName: 'enrollments' },
  );

  const HealthCheck = sequelize.define(
    'HealthCheck',
    {
      schoolId: { type: DT.INTEGER, allowNull: false },
      studentId: { type: DT.INTEGER, allowNull: false },
      checkedOn: { type: DT.DATEONLY, allowNull: false },
      heightCm: DT.DECIMAL(5, 1),
      weightKg: DT.DECIMAL(5, 1),
      needsFollowUp: { type: DT.BOOLEAN, defaultValue: false },
      notes: DT.TEXT,
      createdBy: DT.INTEGER,
    },
    { tableName: 'health_checks' },
  );

  const HealthFile = sequelize.define(
    'HealthFile',
    {
      schoolId: { type: DT.INTEGER, allowNull: false },
      healthCheckId: { type: DT.INTEGER, allowNull: false },
      kind: { type: DT.TEXT, allowNull: false },
      name: { type: DT.TEXT, allowNull: false },
      key: { type: DT.TEXT, allowNull: false },
      createdBy: DT.INTEGER,
    },
    { tableName: 'health_files' },
  );

  const StudentDocument = sequelize.define(
    'StudentDocument',
    {
      schoolId: { type: DT.INTEGER, allowNull: false },
      studentId: { type: DT.INTEGER, allowNull: false },
      type: { type: DT.TEXT, allowNull: false },
      title: DT.TEXT,
      kind: { type: DT.TEXT, allowNull: false },
      name: { type: DT.TEXT, allowNull: false },
      key: { type: DT.TEXT, allowNull: false },
      createdBy: DT.INTEGER,
    },
    { tableName: 'student_documents' },
  );

  return { Student, Enrollment, HealthCheck, HealthFile, StudentDocument };
};
