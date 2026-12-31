module.exports = (sequelize, DT) => {
  // No school: for all schools of the organization. `pages`: { "1": [bytes small, medium, large], … }, written by books.service.js.
  const Book = sequelize.define(
    'Book',
    {
      organizationId: { type: DT.INTEGER, allowNull: false },
      schoolId: DT.INTEGER,
      title: { type: DT.TEXT, allowNull: false },
      levels: { type: DT.ARRAY(DT.TEXT), allowNull: false, defaultValue: [] },
      pageCount: { type: DT.INTEGER, allowNull: false },
      ratio: DT.REAL,
      folder: { type: DT.TEXT, allowNull: false },
      pages: { type: DT.JSONB, allowNull: false, defaultValue: {} },
      bytes: { type: DT.JSONB, allowNull: false, defaultValue: { s: 0, m: 0, l: 0 } },
      contents: { type: DT.JSONB, allowNull: false, defaultValue: [] },
      frontPages: { type: DT.INTEGER, allowNull: false, defaultValue: 0 },
      ready: { type: DT.BOOLEAN, allowNull: false, defaultValue: false },
      sortOrder: { type: DT.INTEGER, allowNull: false, defaultValue: 0 },
      createdBy: DT.INTEGER,
    },
    { tableName: 'books' },
  );

  return { Book };
};
