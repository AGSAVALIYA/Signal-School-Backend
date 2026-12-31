// The points on which the school judges a month of a teacher, in this order. Saved reviews belong to these keys: never rename one. The web app
// shows them in its own words (`work.points` in its locale files); the names here are for Excel.
const POINTS = {
  syllabus: 'Syllabus completed / अभ्यासक्रम पूर्तता',
  innovation: 'Innovation / नाविन्यता',
  teaching: 'Quality of teaching / दर्जात्मक अध्यापन',
  children: 'Bond with the children / मुलांसोबतचे नाते',
  parents: 'Contact with parents / पालकांशी संवाद',
  programmes: 'Part in the programmes of the organisation / संस्थेच्या कार्यक्रमातील सहभाग',
  goals: 'Commitment to the goals of the school / सिग्नल शाळेच्या उद्दिष्टांशी बांधिलकी',
};

// The stars of a month: the average of the points, or what was given for the month as a whole when no point has any.
function ratingOf({ points, rating }) {
  const stars = Object.values(points ?? {}).flatMap((p) => p.rating ?? []);
  return stars.length ? Math.round((10 * stars.reduce((a, b) => a + b, 0)) / stars.length) / 10 : rating;
}

module.exports = { POINTS, KEYS: Object.keys(POINTS), ratingOf };
