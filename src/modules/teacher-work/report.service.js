const { Op } = require('sequelize');
const m = require('../../db/models');
const xlsx = require('../../utils/xlsx');
const storage = require('../../utils/storage');
const { safeName } = require('../../utils/http');
const { rolesOf, withPermissions } = require('../roles/roles.service');
const staffAttendance = require('../staff-attendance/staffAttendance.service');
const { WITH, plain, select } = require('./works.service');
const { pointsOf, titleOf, ratingOf } = require('./points');

// What the teachers did in some time, and what the school thinks of it: only for those with the right `work.review`.
const round = (n) => (n === null ? null : Math.round(Number(n) * 10) / 10);
const monthsIn = (frame) => [...new Set(frame.days.map((d) => d.slice(0, 7)))];
// The topics planned in these months for the subjects somebody teaches: theirs, or all of the class whose class teacher they are.
const PLANNED = `teacher_assignments ta JOIN subjects sb ON sb.class_section_id = ta.class_section_id AND (ta.role = 'class_teacher' OR ta.subject_id = sb.id)
  JOIN topics t ON t.subject_id = sb.id LEFT JOIN topic_completions tc ON tc.topic_id = t.id`;
const argsOf = (req, year, { from, to, ...frame }) => {
  // Only months of the academic year on screen: June of last year has another plan.
  const months = year ? monthsIn(frame).filter((x) => x >= year.startDate.slice(0, 7) && x <= year.endDate.slice(0, 7)) : [];
  return { s: req.school.id, y: year?.id ?? 0, from, to, months: months.length ? months.map((x) => Number(x.slice(5))) : [0], yearMonths: monthsIn(frame) };
};

// One line for each teacher.
async function overview(req, year, frame) {
  const rows = await select(
    `SELECT u.id AS "userId", u.name, u.photo_key AS "photoKey", us.role, us.staff_role_id AS "staffRoleId",
            coalesce(w.activities, 0)::int AS activities, coalesce(w.photos, 0)::int AS photos, coalesce(w.bare, 0)::int AS "withoutPhotos",
            coalesce(w.open, 0)::int AS "toReview", w.rating, coalesce(p.planned, 0)::int AS planned, coalesce(p.done, 0)::int AS done, r.rating AS "monthRating", r.points
     FROM users u JOIN user_schools us ON us.user_id = u.id AND us.school_id = :s
     LEFT JOIN LATERAL (
       SELECT count(*) FILTER (WHERE x.withdrawn_at IS NULL) AS activities, sum(ph.n) FILTER (WHERE x.withdrawn_at IS NULL) AS photos,
              count(*) FILTER (WHERE x.withdrawn_at IS NULL AND ph.n = 0) AS bare, count(*) FILTER (WHERE x.withdrawn_at IS NULL AND x.reviewed_at IS NULL) AS open,
              avg(x.rating) FILTER (WHERE x.withdrawn_at IS NULL) AS rating
       FROM taught_works x CROSS JOIN LATERAL (SELECT count(*) AS n FROM work_photos wp WHERE wp.work_id = x.id) ph
       WHERE x.school_id = :s AND x.user_id = u.id AND x.taught_on BETWEEN :from AND :to) w ON true
     LEFT JOIN LATERAL (SELECT count(DISTINCT t.id) AS planned, count(DISTINCT tc.topic_id) AS done FROM ${PLANNED}
       WHERE ta.user_id = u.id AND ta.academic_year_id = :y AND t.month IN (:months)) p ON true
     LEFT JOIN LATERAL (
       SELECT avg(coalesce((SELECT avg((x.value->>'rating')::numeric) FROM jsonb_each(tr.points) x), tr.rating)) AS rating,
              (SELECT json_object_agg(y.key, y.stars) FROM (
                 SELECT x.key, round(avg((x.value->>'rating')::numeric), 1)::float AS stars FROM teacher_reviews t2 CROSS JOIN LATERAL jsonb_each(t2.points) x
                 WHERE t2.school_id = :s AND t2.user_id = u.id AND t2.month IN (:yearMonths) GROUP BY x.key) y) AS points
       FROM teacher_reviews tr WHERE tr.school_id = :s AND tr.user_id = u.id AND tr.month IN (:yearMonths)) r ON true
     WHERE w.activities > 0 OR (u.status = 'active' AND (us.role = 'teacher' OR p.planned > 0)) ORDER BY u.name, u.id`,
    argsOf(req, year, frame),
  );
  const roles = await rolesOf(req.school.organizationId);
  return withPermissions(await storage.withThumbs(rows), roles).map(({ permissions: _p, staffRoleId: _s, ...x }) => ({
    ...x,
    rating: round(x.rating),
    monthRating: round(x.monthRating),
    points: x.points ?? {},
  }));
}

// Everything about one teacher in that time.
async function report(req, year, frame, user, membership) {
  const { from, to } = frame;
  const args = { ...argsOf(req, year, frame), u: user.id };
  const [works, reviews, [plan], [other], assignments, staff, roles] = await Promise.all([
    m.TaughtWork.findAll({
      where: { schoolId: req.school.id, userId: user.id, taughtOn: { [Op.between]: [from, to] } },
      include: [...WITH, { model: m.User, as: 'reviewer', attributes: ['name'] }],
      order: [
        ['taughtOn', 'ASC'],
        ['id', 'ASC'],
      ],
    }),
    m.TeacherReview.findAll({ where: { schoolId: req.school.id, userId: user.id, month: args.yearMonths }, order: [['month', 'ASC']] }),
    select(
      `SELECT count(DISTINCT t.id)::int AS planned, count(DISTINCT tc.topic_id)::int AS done FROM ${PLANNED}
       WHERE ta.user_id = :u AND ta.academic_year_id = :y AND t.month IN (:months)`,
      args,
    ),
    select(
      `SELECT (SELECT count(*) FROM attendance_sessions WHERE school_id = :s AND submitted_by = :u AND date BETWEEN :from AND :to)::int AS registers,
              ((SELECT count(*) FROM daily_logs WHERE school_id = :s AND created_by = :u AND date BETWEEN :from AND :to)
               + (SELECT count(*) FROM class_daily_logs WHERE school_id = :s AND created_by = :u AND date BETWEEN :from AND :to))::int AS notes`,
      args,
    ),
    select(
      `SELECT cs.name AS class, ta.role, sb.name AS subject FROM teacher_assignments ta JOIN class_sections cs ON cs.id = ta.class_section_id JOIN grades g ON g.id = cs.grade_id
       LEFT JOIN subjects sb ON sb.id = ta.subject_id WHERE ta.user_id = :u AND ta.academic_year_id = :y ORDER BY ta.role, g.sort_order, cs.sort_order, cs.name, sb.name`,
      args,
    ),
    staffAttendance.register(req, frame, user.id),
    rolesOf(req.school.organizationId),
  ]);
  const [{ role, roleName, roleNames }] = withPermissions([membership], roles);
  const done = works.filter((w) => !w.withdrawnAt);
  const rated = done.filter((w) => w.rating);
  const [present] = staff.staff;
  return {
    month: frame.month,
    from,
    to,
    teacher: { id: user.id, name: user.name, thumbUrl: await storage.thumbUrlFor(user.photoKey), role, roleName, roleNames, assignments },
    totals: {
      activities: done.length,
      photos: done.reduce((n, w) => n + w.photos.length, 0),
      withoutPhotos: done.filter((w) => !w.photos.length).length,
      toReview: done.filter((w) => !w.reviewedAt).length,
      rating: rated.length ? round(rated.reduce((n, w) => n + w.rating, 0) / rated.length) : null,
      ...plan,
      ...other,
      // From the attendance machine, when the person is linked there.
      attendance: present?.linked ? present.totals : null,
    },
    points: await pointsOf(req),
    reviews: reviews.map((r) => ({ month: r.month, rating: ratingOf(r), remark: r.remark, points: r.points })),
    works: await Promise.all(
      works.map(async (w) => ({
        ...(await plain(w)),
        rating: w.rating,
        remark: w.remark,
        reviewedAt: w.reviewedAt,
        reviewer: w.reviewer?.name ?? null,
        withdrawn: Boolean(w.withdrawnAt),
      })),
    ),
  };
}

// ---- Excel ----
const nameOf = ({ month, from, to }) => month ?? `${from}-to-${to}`;

async function overviewFile(req, rows, frame) {
  const points = (await pointsOf(req)).filter((p) => !p.removed || rows.some((r) => r.points[p.key]));
  const sheet = {
    name: 'Teachers',
    filter: true,
    columns: [
      ['Teacher', 30],
      ['Activities', 11],
      ['Photos', 9],
      ['Without photo', 14],
      ['Not reviewed', 13],
      ['Rating (1-5)', 13],
      ['Topics planned', 15],
      ['Topics taught', 14],
      ['Review of the month', 20],
      ...points.map((p) => [titleOf(p), 24]),
    ],
    rows: rows.map((r) => [
      r.name,
      r.activities,
      r.photos,
      r.withoutPhotos,
      r.toReview,
      r.rating,
      r.planned,
      r.done,
      r.monthRating,
      ...points.map((p) => r.points[p.key]),
    ]),
  };
  return { name: safeName(`teachers-work-${nameOf(frame)}.xlsx`), body: await xlsx([sheet]) };
}

async function reportFile(data) {
  const { totals: x, teacher } = data;
  const work = {
    name: 'Work',
    filter: true,
    columns: [
      ['Date', 12],
      ['Subject', 16],
      ['Classes', 20],
      ['Topic', 50],
      ["Teacher's note", 40],
      ['Photos', 8],
      ['Rating (1-5)', 13],
      ['Remark', 50],
      ['Taken back', 11],
    ],
    rows: data.works.map((w) => [
      w.taughtOn,
      w.subjectName,
      w.classNames.join(', '),
      w.content,
      w.note,
      w.photos.length,
      w.rating,
      w.remark,
      w.withdrawn ? 'Yes' : null,
    ]),
  };
  const summary = {
    name: 'Summary',
    landscape: false,
    columns: [
      [teacher.name, 30],
      [`${data.from} to ${data.to}`, 26],
    ],
    rows: [
      ['Topics planned', x.planned],
      ['Topics taught', x.done],
      ['Activities', x.activities],
      ['Photos', x.photos],
      ['Average rating', x.rating],
      ['Attendance taken (classes)', x.registers],
      ['Diary notes', x.notes],
      ...(x.attendance
        ? [
            ['Days present', x.attendance.came],
            ['Days absent', x.attendance.absent],
          ]
        : []),
      ...data.reviews.map((r) => [`Review of ${r.month}`, r.rating]),
    ],
  };
  const review = {
    name: 'Review of the month',
    columns: [
      ['Month', 10],
      ['Point', 62],
      ['Rating (1-5)', 13],
      ['Remark', 60],
    ],
    rows: data.reviews.flatMap((r) => [
      ...data.points.filter((p) => !p.removed || r.points[p.key]).map((p) => [r.month, titleOf(p), r.points[p.key]?.rating, r.points[p.key]?.remark]),
      [r.month, 'The whole month', r.rating, r.remark],
    ]),
  };
  return { name: safeName(`work-${teacher.name}-${nameOf(data)}.xlsx`), body: await xlsx(data.reviews.length ? [summary, review, work] : [summary, work]) };
}

module.exports = { overview, report, overviewFile, reportFile };
