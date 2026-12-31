const { QueryTypes } = require('sequelize');
const { sequelize } = require('../db/models');
const { inClass } = require('./enrollment');

// Roll numbers. A class either uses them or it does not: nobody in a class with numbers stays without one.

// Whoever gives numbers in a class holds its row, so that two people never give the same one.
const lock = (ids, transaction) =>
  sequelize.query(`SELECT id FROM class_sections WHERE id IN (:ids) ORDER BY id FOR NO KEY UPDATE`, { replacements: { ids }, transaction });

// The number for a child who comes into this class: after the last one; null while the class uses none.
async function nextRoll(sectionId, transaction) {
  await lock([sectionId], transaction);
  const [{ last }] = await sequelize.query(`SELECT max(e.roll_number) AS last FROM enrollments e WHERE e.class_section_id = :sectionId AND ${inClass('e')}`, {
    replacements: { sectionId },
    transaction,
    type: QueryTypes.SELECT,
  });
  return last === null ? null : last + 1;
}

const FIRST = { name: '', girls: `s.gender IS DISTINCT FROM 'F',`, boys: `s.gender IS DISTINCT FROM 'M',` };

// Numbers the children of these classes by the alphabet, each class for itself (`order`: girls or boys may come first).
// Without `anew` everybody keeps their number, and those who have none get the numbers after the last one.
// Returns how many children got a number.
async function giveRolls(sectionIds, { order = 'name', anew = false, transaction }) {
  if (!sectionIds.length) return 0;
  await lock(sectionIds, transaction);
  const [, result] = await sequelize.query(
    `UPDATE enrollments e SET roll_number = v.roll, updated_at = now() FROM (
       SELECT e.id, row_number() OVER (PARTITION BY e.class_section_id ORDER BY ${FIRST[order]} s.name, s.id)
              + ${anew ? '0' : `coalesce((SELECT max(o.roll_number) FROM enrollments o WHERE o.class_section_id = e.class_section_id AND ${inClass('o')}), 0)`} AS roll
       FROM enrollments e JOIN students s ON s.id = e.student_id
       WHERE e.class_section_id IN (:ids) AND ${inClass('e')} ${anew ? '' : 'AND e.roll_number IS NULL'}) v
     WHERE v.id = e.id`,
    { replacements: { ids: sectionIds }, transaction },
  );
  return result.rowCount;
}

module.exports = { nextRoll, giveRolls };
