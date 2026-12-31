const crypto = require('node:crypto');
const m = require('../../db/models');
const { badRequest } = require('../../utils/errors');

// The points on which a school judges a month of a teacher. These seven are there from the start; a trust can rename, reorder and remove them and add
// its own (`settings.reviewPoints` of the organization, the same in all its schools). Saved reviews belong to the keys: never rename one here. The
// web app shows those without a `name` in its own words (`work.points` in its locale files); the names here are for Excel.
const STANDARD = {
  syllabus: 'Syllabus completed / अभ्यासक्रम पूर्तता',
  innovation: 'Innovation / नाविन्यता',
  teaching: 'Quality of teaching / दर्जात्मक अध्यापन',
  children: 'Bond with the children / मुलांसोबतचे नाते',
  parents: 'Contact with parents / पालकांशी संवाद',
  programmes: 'Part in the programmes of the organisation / संस्थेच्या कार्यक्रमातील सहभाग',
  goals: 'Commitment to the goals of the school / सिग्नल शाळेच्या उद्दिष्टांशी बांधिलकी',
};
const KEYS = Object.keys(STANDARD);
const MOST = 20;

const listOf = (settings) => settings?.reviewPoints ?? KEYS.map((key) => ({ key, name: null, removed: false }));
// All points of the trust in their order, those that were removed last: months that were judged on them still show them.
const pointsOf = async (req) => listOf((await m.Organization.findByPk(req.school.organizationId, { attributes: ['settings'], raw: true })).settings);
const titleOf = ({ key, name }) => name ?? STANDARD[key];

// `wanted`: the points there should be, in order; one without a key is new. What is left out is removed, and can come back with its key.
async function savePoints(req, wanted) {
  return m.sequelize.transaction(async (transaction) => {
    const trust = await m.Organization.findByPk(req.school.organizationId, { transaction, lock: transaction.LOCK.UPDATE });
    const before = listOf(trust.settings);
    const known = new Set(before.map((p) => p.key));
    const names = wanted.map((p) => (p.name ?? STANDARD[p.key])?.toLowerCase());
    if (wanted.some((p) => (p.key ? !known.has(p.key) : !p.name) || (!p.name && !STANDARD[p.key])))
      throw badRequest('VALIDATION', { fields: { points: 'INVALID' } });
    if (new Set(names).size < names.length || new Set(wanted.map((p) => p.key).filter(Boolean)).size < wanted.filter((p) => p.key).length)
      throw badRequest('DUPLICATE', { fields: { points: 'DUPLICATE' } });
    const now = wanted.map((p) => ({ key: p.key ?? `p${crypto.randomBytes(5).toString('hex')}`, name: p.name ?? null, removed: false }));
    const gone = before.filter((p) => !now.some((x) => x.key === p.key)).map((p) => ({ ...p, removed: true }));
    await trust.update({ settings: { ...trust.settings, reviewPoints: [...now, ...gone] } }, { transaction });
    return [...now, ...gone];
  });
}

// The stars of a month: the average of the points, or what was given for the month as a whole when no point has any.
function ratingOf({ points, rating }) {
  const stars = Object.values(points ?? {}).flatMap((p) => p.rating ?? []);
  return stars.length ? Math.round((10 * stars.reduce((a, b) => a + b, 0)) / stars.length) / 10 : rating;
}

module.exports = { MOST, pointsOf, savePoints, titleOf, ratingOf };
