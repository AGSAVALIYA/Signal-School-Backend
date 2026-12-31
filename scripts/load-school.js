// Starts a server with the school's own data: schools, class levels, classes with their subjects and plan by month, children,
// and one owner who can log in. REPLACES everything in the database, like the demo data; when it holds real accounts, only
// with --replace. The file is checked completely before anything is changed, and it is loaded as a whole or not at all.
//
// Usage: npm run db:load -- --check < data/school.json          only checks the file and says what is in it
//        npm run db:load -- --name "Owner Name" --phone 98XXXXXXXX [--email …] [--password …] [--replace] < data/school.json
// What the file looks like: docs/deployment.md, "Start with your own data". It holds children's names: keep it private.
const { QueryTypes } = require('sequelize');
const { text: readAll } = require('node:stream/consumers');
const { z } = require('zod');
const m = require('../src/db/models');
const { allocateGr } = require('../src/modules/students/students.service');
const { firstDay, settleYears } = require('../src/modules/years/years.service');
const { isDate, todayIn } = require('../src/utils/dates');
const { giveRolls } = require('../src/utils/rollNumbers');
const { list, key, quote, text, whole, oneOf, named, formatIs, readFile } = require('./lib/dataFile');
const { ownerFrom, readOptions, saveOwner } = require('./lib/owner');
const realAccounts = require('./lib/realAccounts');

const FORMAT = 'signal-school-data/1';

// ---- The file ----

const day = z.string().refine((v) => isDate(`2025-${v}`), { error: 'must be a day written as MM-DD, for example "06-15"' });

// The names that classes and plans may have are taken from the file itself, so that every mistake is found in one go.
function schemaFor(raw) {
  const levels = list(raw?.levels).map((l) => String(l?.name).trim());
  const plans = Object.keys(raw?.plans ?? {});
  return z.strictObject({
    format: formatIs(FORMAT),
    organization: text(300),
    year: z.strictObject({ start: day, end: day }).refine((y) => y.start !== y.end, { error: 'must not end on the day it starts' }),
    levels: named(
      z.strictObject({
        name: text(100),
        plan: oneOf(plans, 'plans'),
        translations: z.partialRecord(z.enum(['en', 'mr', 'hi', 'gu']), z.string().trim().max(100)).default({}),
      }),
      1,
    ),
    plans: z.record(
      z.string(),
      named(z.strictObject({ name: text(100), months: z.array(z.strictObject({ month: whole(1, 12), topics: z.array(text(500)) })) })),
    ),
    schools: named(
      z.strictObject({
        name: text(300),
        location: text(300).nullish(),
        grPrefix: z.string().trim().max(20).default(''),
        language: z.enum(['en', 'mr', 'hi', 'gu']).default('en'),
        children: z.array(z.strictObject({ name: text(150), class: oneOf(levels, 'levels'), age: whole(2, 25).nullish() })),
      }),
      1,
    ),
  });
}

// The checked data of a file and what somebody should look at. Throws with every mistake in it.
function readData(content) {
  const data = readFile(content, schemaFor, { empty: 'No data came in. Give the file with:  < data/school.json' });
  const warnings = data.schools.flatMap((school) => {
    const same = Map.groupBy(school.children, (c) => key(c.name));
    return [...same.values()]
      .filter((all) => all.length > 1)
      .map(
        (all) => `School ${quote(school.name)}: ${quote(all[0].name)} is there ${all.length} times (${all.map((c) => c.class).join(', ')}). All are loaded.`,
      );
  });
  return { data, warnings };
}

// The school year that today belongs to; between two years the next one.
function yearFor({ start, end }, today) {
  const sameYear = start < end; // January to December
  for (let y = Number(today.slice(0, 4)) - 1; ; y += 1) {
    const endDate = `${sameYear ? y : y + 1}-${end}`;
    if (endDate >= today) return { name: sameYear ? `${y}` : `${y}-${String(y + 1).slice(2)}`, startDate: `${y}-${start}`, endDate };
  }
}

const topicsOf = (subject) => subject.months.flatMap(({ month, topics }) => topics.map((content) => ({ month, content })));

// What is in the file, without anybody's name.
function describe(data, today = todayIn()) {
  const year = yearFor(data.year, today);
  const lines = [`${data.organization}, school year ${year.name} (${year.startDate} to ${year.endDate})`];
  for (const school of data.schools) {
    const used = data.levels.map((l) => ({ ...l, children: school.children.filter((c) => c.class === l.name).length })).filter((l) => l.children);
    const topics = used.flatMap((l) => data.plans[l.plan].flatMap(topicsOf)).length;
    lines.push(`  ${school.name}: ${school.children.length} children in ${used.length} classes, ${topics.toLocaleString('en-IN')} topics planned`);
    if (used.length) lines.push(`    ${used.map((l) => `${l.name}: ${l.children}`).join(', ')}`);
    const ageless = school.children.filter((c) => c.age == null).length;
    if (ageless) lines.push(`    ${ageless} without an age`);
  }
  return lines;
}

// ---- The database ----

async function clear(replace, transaction) {
  const select = (sql, replacements) => m.sequelize.query(sql, { replacements, transaction, type: QueryTypes.SELECT });
  const real = await realAccounts(transaction);
  if (real && !replace)
    throw new Error(
      `This database is in use: it has ${real} ${real === 1 ? 'account that is' : 'accounts that are'} not from the demo. Nothing was changed.\n` +
        `Loading the file DELETES everything in it: children, attendance, marks, accounts. If you want that, make a backup and add --replace.`,
    );
  const [users] = await select(`SELECT last_value AS last, is_called AS called FROM users_id_seq`);
  await m.sequelize.query(`TRUNCATE organizations RESTART IDENTITY CASCADE`, { transaction });
  // Only the numbers of the accounts go on. A login lasts up to 15 minutes without asking the database, so whoever is logged
  // in to the demo as account 1 would otherwise be the new account 1: the owner of the real school.
  await select(`SELECT setval('users_id_seq', :last, :called)`, users);
}

async function loadSchool(data, { children, language, ...fields }, organizationId, transaction) {
  const school = await m.School.create({ ...fields, organizationId, defaultLanguage: language }, { transaction });
  const today = todayIn(school.timezone);
  // "Planned" until settleYears() has looked at the calendar.
  const year = await m.AcademicYear.create({ ...yearFor(data.year, today), schoolId: school.id, status: 'planned' }, { transaction });
  const scope = { schoolId: school.id, academicYearId: year.id };

  const classes = new Map();
  let next = null; // from the last level to the first, because each one names the next
  for (const [sortOrder, level] of [...data.levels.entries()].reverse()) {
    const grade = await m.Grade.create(
      { schoolId: school.id, name: level.name, nameTranslations: level.translations, sortOrder, nextGradeId: next?.id ?? null, isFinal: !next },
      { transaction },
    );
    next = grade;
    if (!children.some((c) => c.class === level.name)) continue;
    const section = await m.ClassSection.create({ ...scope, gradeId: grade.id, name: level.name }, { transaction });
    classes.set(level.name, section.id);
    const subjects = await m.Subject.bulkCreate(
      data.plans[level.plan].map(({ name }, i) => ({ ...scope, classSectionId: section.id, name, sortOrder: i })),
      { transaction, returning: ['id'] },
    );
    const topics = data.plans[level.plan].flatMap((subject, i) =>
      topicsOf(subject).map((topic, place) => ({ ...topic, schoolId: school.id, subjectId: subjects[i].id, sortOrder: place })),
    );
    await m.Topic.bulkCreate(topics, { transaction, returning: false });
  }

  // Only what the file says: no gender, birthday, parents or day of admission is made up.
  const numbers = await allocateGr(school, children.length, transaction);
  const students = await m.Student.bulkCreate(
    children.map(({ name, age }, i) => ({
      schoolId: school.id,
      grNumber: numbers[i],
      name,
      dobIsApproximate: age != null,
      estimatedBirthYear: age == null ? null : Number(today.slice(0, 4)) - age,
    })),
    { transaction, returning: ['id'] },
  );
  await m.Enrollment.bulkCreate(
    children.map((c, i) => ({ ...scope, studentId: students[i].id, classSectionId: classes.get(c.class), enrolledOn: firstDay(year, null, today) })),
    { transaction },
  );
  await giveRolls([...classes.values()], { transaction });
  return school;
}

async function load(data, account, { replace = false } = {}) {
  const schools = await m.sequelize.transaction(async (transaction) => {
    await clear(replace, transaction);
    const organization = await m.Organization.create({ name: data.organization }, { transaction });
    const made = [];
    for (const school of data.schools) made.push(await loadSchool(data, school, organization.id, transaction));
    await saveOwner(account, made, transaction);
    return made;
  });
  // After the commit, because it has transactions of its own.
  for (const { id } of schools) await settleYears(id);
}

// ---- The command ----

// Does what the options say with the content of the file and returns what to print.
async function run(argv, content) {
  const { check, replace, ...options } = readOptions(argv, { check: { type: 'boolean' }, replace: { type: 'boolean' } });
  const { data, warnings } = readData(content);
  const notes = warnings.map((w) => `Please check: ${w}`);
  if (check) return ['The file is fine. This would be loaded:', ...describe(data), ...notes, 'Nothing was changed.'].join('\n');
  const { account, login } = await ownerFrom(options);
  const started = Date.now();
  await load(data, account, { replace });
  return [`Loaded in ${((Date.now() - started) / 1000).toFixed(1)} s:`, ...describe(data), ...notes, login].join('\n');
}

async function main() {
  try {
    console.log(await run(process.argv.slice(2), process.stdin.isTTY ? '' : await readAll(process.stdin)));
  } catch (e) {
    console.error(e.message || e);
    process.exitCode = 1;
  } finally {
    await m.sequelize.close();
  }
}

if (require.main === module) main();

module.exports = { readData, yearFor, describe, load, run };
