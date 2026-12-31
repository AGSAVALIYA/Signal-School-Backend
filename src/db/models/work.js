module.exports = (sequelize, DT) => {
  // One activity of a teacher: a topic that was taught, in one or several classes. `rating` and `remark` are only for those who may review:
  // whoever answers a teacher reads it through `plain` (works.service.js).
  const TaughtWork = sequelize.define(
    'TaughtWork',
    {
      schoolId: { type: DT.INTEGER, allowNull: false },
      academicYearId: { type: DT.INTEGER, allowNull: false },
      userId: DT.INTEGER,
      taughtOn: { type: DT.DATEONLY, allowNull: false },
      subjectName: { type: DT.TEXT, allowNull: false },
      content: { type: DT.TEXT, allowNull: false },
      classNames: { type: DT.ARRAY(DT.TEXT), allowNull: false, defaultValue: [] },
      note: DT.TEXT,
      rating: DT.SMALLINT,
      remark: DT.TEXT,
      reviewedBy: DT.INTEGER,
      reviewedAt: DT.DATE,
      withdrawnAt: DT.DATE,
    },
    { tableName: 'taught_works' },
  );

  const WorkPhoto = sequelize.define(
    'WorkPhoto',
    { schoolId: { type: DT.INTEGER, allowNull: false }, workId: DT.INTEGER, key: { type: DT.TEXT, allowNull: false }, createdBy: DT.INTEGER },
    { tableName: 'work_photos' },
  );

  const TeacherReview = sequelize.define(
    'TeacherReview',
    {
      schoolId: { type: DT.INTEGER, allowNull: false },
      userId: { type: DT.INTEGER, allowNull: false },
      month: { type: DT.TEXT, allowNull: false },
      rating: DT.SMALLINT,
      remark: DT.TEXT,
      points: { type: DT.JSONB, allowNull: false, defaultValue: {} },
      reviewedBy: DT.INTEGER,
    },
    { tableName: 'teacher_reviews' },
  );

  return { TaughtWork, WorkPhoto, TeacherReview };
};
