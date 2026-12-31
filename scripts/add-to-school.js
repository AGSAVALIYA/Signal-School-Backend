// Adds staff and books to a server in use. Never replaces, changes or deletes anything that is there, and may run twice: who and
// what is there already is left alone. Everything is checked first and added as a whole or not at all.
//
// Usage: npm run db:add -- <folder> --check      only checks the folder and says what would be added
//        npm run db:add -- <folder>              adds it and prints the new logins, once
// The folder holds additions.json and books/<folder>/<page>.webp: docs/deployment.md, "Add staff and books to a live server".
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const sharp = require('sharp');
const { Op } = require('sequelize');
const { z } = require('zod');
const m = require('../src/db/models');
const { ROLES } = require('../src/config/permissions');
const { hashPassword, tempPassword } = require('../src/modules/auth/auth.service');
const { addWholeBook, beyondLastPage, contentsLine, contentsOf, isForLevel, MAX_PAGES } = require('../src/modules/books/books.service');
const { USERNAME } = require('../src/modules/users/users.service');
const audit = require('../src/utils/audit');
const { isPhone, normalizePhone, phoneVariants } = require('../src/utils/phone');
const storage = require('../src/utils/storage');
const { key, quote, text, whole, named, formatIs, refuse, readFile } = require('./lib/dataFile');

const FORMAT = 'signal-school-additions/1';
const FILE = 'additions.json';

// ---- The folder ----

const person = z
  .strictObject({
    name: text(100),
    role: z.enum(ROLES),
    schools: z.union([z.literal('all'), z.array(text(300)).min(1)], { error: 'must be "all" or a list of names of schools' }),
    username: z.string().trim().toLowerCase().regex(USERNAME, { error: 'must be 3 to 40 of a-z, 0-9, ".", "_" and "-", with a letter' }).nullish(),
    phone: z.string().trim().refine(isPhone, { error: 'is not a phone number' }).nullish(),
    email: z.email({ error: 'is not an email address' }).max(200).nullish(),
    classTeacherOf: z.array(text(100)).default([]),
  })
  .refine((p) => p.role === 'support' || p.username || p.phone || p.email, {
    path: ['username'],
    error: 'is missing, and "phone" and "email" too: with one of them somebody logs in',
  })
  .refine((p) => p.role !== 'support' || !p.classTeacherOf.length, { path: ['classTeacherOf'], error: 'is not for the role "support"' });
const schema = z.strictObject({
  format: formatIs(FORMAT),
  organization: text(300).nullish(), // needed only when the server has several
  staff: named(person).default([]),
  // Names of children in other languages: for everybody with exactly this name, and only where there is none yet.
  childNames: named(
    z.strictObject({ name: text(150), mr: text(150).nullish(), hi: text(150).nullish(), gu: text(150).nullish(), en: text(150).nullish() }),
  ).default([]),
  books: named(
    z
      .strictObject({
        title: text(200),
        folder: z.string().regex(/^[\w-]{1,100}$/, { error: 'must be the name of a folder in "books", of letters, digits, "-" and "_"' }),
        pages: whole(1, MAX_PAGES),
        levels: z.array(text(100)).max(50).default([]),
        contents: contentsOf(contentsLine.strict()).default([]),
        frontPages: whole(0, MAX_PAGES - 1).default(0),
      })
      .superRefine((b, ctx) => {
        const beyond = beyondLastPage(b, b.pages);
        if (beyond) ctx.addIssue({ code: 'custom', path: [beyond], message: 'is about a page after the last one' });
      }),
    0,
    'title',
  ).default([]),
});

// A tar of the folder itself has it one level deeper.
function findFolder(folder) {
  const inside = fs.existsSync(folder) ? fs.readdirSync(folder, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.')) : [];
  const found = [folder, ...(inside.length === 1 ? [path.join(folder, inside[0].name)] : [])].find((f) => fs.existsSync(path.join(f, FILE)));
  if (!found) throw new Error(`There is no ${FILE} in ${folder}`);
  return found;
}

const pageFile = (folder, book, n) => path.join(folder, 'books', book.folder, `${n}.webp`);

async function pictureMistakes(folder, book) {
  const wrong = [];
  for (let n = 1; n <= book.pages; n += 1) {
    const file = pageFile(folder, book, n);
    const name = path.relative(folder, file);
    if (!fs.existsSync(file)) wrong.push(`${name} is missing`);
    else if (
      !(await sharp(file)
        .metadata()
        .then(
          (x) => x.width && x.height,
          () => null,
        ))
    )
      wrong.push(`${name} is not a picture`);
  }
  if (fs.existsSync(pageFile(folder, book, book.pages + 1))) wrong.push(`there are more pictures than the ${book.pages} of "pages"`);
  const shown = wrong.slice(0, 3).join(', ');
  return wrong.length ? [`Book ${quote(book.title)}: ${shown}${wrong.length > 3 ? ` and ${wrong.length - 3} more` : ''}`] : [];
}

async function readFolder(given) {
  const folder = findFolder(given);
  const data = readFile(fs.readFileSync(path.join(folder, FILE), 'utf8'), () => schema, { empty: `${FILE} is empty` });
  const mistakes = [];
  // Two people with one login.
  for (const [field, of] of [
    ['username', (p) => p.username],
    ['phone', (p) => p.phone && normalizePhone(p.phone)],
    ['email', (p) => p.email?.toLowerCase()],
  ])
    for (const [value, all] of Map.groupBy(data.staff, of))
      if (value && all.length > 1) mistakes.push(`${quote(field)} ${quote(value)} is there for ${all.map((p) => p.name).join(' and ')}`);
  for (const book of data.books) mistakes.push(...(await pictureMistakes(folder, book)));
  if (mistakes.length) refuse(mistakes);
  return { folder, data };
}

// ---- The database ----

async function findOrganization(data, transaction) {
  const all = await m.Organization.findAll({ order: ['id'], transaction });
  const named = data.organization ? all.filter((o) => key(o.name) === key(data.organization)) : all;
  if (named.length === 1) return named[0];
  if (!all.length) throw new Error('This server has no school yet. Start with "owner" or "load" (docs/deployment.md)');
  throw new Error(`"organization" must be one of ${all.map((o) => quote(o.name)).join(', ')}`);
}

// Which school, class and level every name in the file means. Refuses the file when one means nothing.
async function lookUp(data, transaction) {
  const organization = await findOrganization(data, transaction);
  const schools = await m.School.findAll({ where: { organizationId: organization.id, status: 'active' }, order: ['id'], transaction });
  const schoolId = schools.map((s) => s.id);
  const grades = await m.Grade.findAll({ where: { schoolId }, attributes: ['name'], transaction });
  const classes = await m.ClassSection.findAll({
    where: { schoolId },
    include: [
      { model: m.AcademicYear, where: { status: 'active' }, attributes: [] },
      { model: m.Grade, attributes: ['name'] },
    ],
    order: ['id'],
    transaction,
  });
  const mistakes = [];
  const staff = data.staff.map((p) => {
    const wrong = (what) => mistakes.push(`Person ${quote(p.name)}: ${what}`);
    const theirs =
      p.schools === 'all'
        ? schools
        : p.schools
            .map(
              (name) =>
                schools.find((s) => key(s.name) === key(name)) ??
                wrong(`there is no school ${quote(name)}, only ${schools.map((s) => quote(s.name)).join(', ')}`),
            )
            .filter((s) => s?.id);
    const sections = p.classTeacherOf.flatMap((name) => {
      const found = theirs.flatMap((s) => {
        const here = classes.filter((c) => c.schoolId === s.id);
        const exact = here.filter((c) => key(c.name) === key(name));
        const ofLevel = here.filter((c) => key(c.Grade.name) === key(name));
        if (!exact.length && ofLevel.length > 1) wrong(`${quote(name)} has several classes: ${ofLevel.map((c) => c.name).join(', ')}`);
        return exact.length ? exact : ofLevel;
      });
      if (!found.length && theirs.length) wrong(`there is no class ${quote(name)} this year`);
      return found;
    });
    return { ...p, schools: theirs, sections };
  });
  for (const { title, levels } of data.books)
    for (const level of levels)
      if (!grades.some((g) => isForLevel({ levels: [level] }, g.name))) mistakes.push(`Book ${quote(title)}: there is no class level ${quote(level)}`);
  if (mistakes.length) refuse(mistakes);
  return { organization, schools, staff };
}

// The account that somebody has already: the same login, or the same name in the same organization.
async function findPerson({ name, username, phone, email }, organizationId, transaction) {
  const logins = [username && { username }, phone && { phone: phoneVariants(phone) }, email && { email: email.toLowerCase() }].filter(Boolean);
  const byLogin = logins.length ? await m.User.findOne({ where: { [Op.or]: logins }, order: ['id'], transaction }) : null;
  if (byLogin && byLogin.organizationId !== organizationId) refuse([`Person ${quote(name)}: this login belongs to somebody in another organization`]);
  if (byLogin) return byLogin;
  const all = await m.User.findAll({ where: { organizationId }, attributes: ['id', 'name', 'status'], order: ['id'], transaction });
  return all.find((u) => key(u.name) === key(name)) ?? null;
}

async function addPerson(p, organizationId, { check, transaction }) {
  let user = await findPerson(p, organizationId, transaction);
  const isNew = !user;
  let password = null;
  if (isNew) {
    const first = tempPassword();
    if (p.role !== 'support') password = first;
    const { name, username, phone, email } = p;
    const passwordHash = check ? '-' : await hashPassword(first); // with --check all of it is taken back
    user = await m.User.create({ organizationId, name, username, phone, email, passwordHash }, { transaction });
  }
  const said = [];
  if (user.status === 'active') {
    const has = new Map((await m.UserSchool.findAll({ where: { userId: user.id }, transaction })).map((x) => [x.schoolId, x.role]));
    for (const school of p.schools) {
      if (has.has(school.id)) continue;
      await m.UserSchool.create({ userId: user.id, schoolId: school.id, role: p.role, isDefault: !has.size }, { transaction });
      has.set(school.id, p.role);
      await audit({ school }, 'user.create', { entityType: 'user', entityId: user.id, summary: user.name, after: { role: p.role } }, transaction);
      said.push(`in ${school.name}`);
    }
    for (const section of p.sections) {
      // Held, so that a class teacher chosen in the app at this moment is seen.
      await m.ClassSection.findByPk(section.id, { transaction, lock: transaction.LOCK.UPDATE });
      const where = { classSectionId: section.id, role: 'class_teacher' };
      const there = await m.TeacherAssignment.findOne({ where, include: [{ model: m.User, attributes: ['id', 'name'] }], transaction });
      if (there && there.userId !== user.id) said.push(`${section.name} keeps its class teacher, ${there.User.name}`);
      if (there || has.get(section.schoolId) === 'support') continue;
      await m.TeacherAssignment.create({ ...where, schoolId: section.schoolId, academicYearId: section.academicYearId, userId: user.id }, { transaction });
      said.push(`class teacher of ${section.name}`);
    }
  }
  const other = !isNew && key(user.name) !== key(p.name) ? ` (as ${user.name})` : '';
  const more = said.length ? `: ${said.join('; ')}` : '';
  return {
    line: `  ${p.name}, ${p.role}${isNew ? '' : `, is there already${other}`}${more}`,
    login: password && { name: p.name, id: user.username ?? user.phone ?? user.email, password },
  };
}

async function addBook(book, folder, { organization, schools, check, transaction, made }) {
  const all = await m.Book.findAll({ where: { organizationId: organization.id }, attributes: ['title', 'ready'], transaction });
  const there = all.find((b) => key(b.title) === key(book.title));
  if (there) return `  ${book.title} is there already${there.ready ? '' : ', but not complete'}`;
  const marked = book.contents.length ? `, contents with ${book.contents.length} lines` : '';
  const line = `  ${book.title}: ${book.pages} pages, ${book.levels.join(', ') || 'every class'}${marked}`;
  if (check) return line;
  const fields = {
    organizationId: organization.id,
    title: book.title,
    levels: book.levels,
    contents: book.contents,
    frontPages: book.frontPages,
    pageCount: book.pages,
  };
  let at;
  const page = (n) => fs.promises.readFile(pageFile(folder, book, (at = n)));
  const row = await addWholeBook(fields, page, { transaction, keep: true }).catch((e) => {
    throw e.code === 'FILE_TYPE' ? new Error(`Book ${quote(book.title)}: page ${at} is not a picture. Nothing was changed.`, { cause: e }) : e;
  });
  made.push(row);
  await audit({ school: schools[0] }, 'book.create', { entityType: 'book', entityId: row.id, summary: row.title }, transaction);
  return line;
}

async function addChildNames(list, schools, transaction) {
  if (!list.length) return null;
  const children = await m.Student.findAll({
    where: { schoolId: schools.map((s) => s.id) },
    attributes: ['id', 'schoolId', 'name', 'nameTranslations'],
    transaction,
  });
  const byName = Map.groupBy(children, (c) => key(c.name));
  const perSchool = new Map(schools.map((s) => [s, 0]));
  const unknown = [];
  for (const { name, ...names } of list) {
    const theirs = byName.get(key(name)) ?? [];
    if (!theirs.length) unknown.push(name);
    for (const child of theirs) {
      const missing = Object.entries(names).filter(([language, s]) => s && !child.nameTranslations[language]);
      if (!missing.length) continue;
      await child.update({ nameTranslations: { ...child.nameTranslations, ...Object.fromEntries(missing) } }, { transaction });
      const school = schools.find((s) => s.id === child.schoolId);
      perSchool.set(school, perSchool.get(school) + 1);
    }
  }
  for (const [school, count] of perSchool) if (count) await audit({ school }, 'student.names', { entityType: 'student', after: { count } }, transaction);
  const lines = [...perSchool].map(([s, count]) => `  ${s.name}: ${count} children`);
  return unknown.length ? [...lines, `  Not found, so left out: ${unknown.join(', ')}`] : lines;
}

const CHECKED = Symbol('checked');

async function add(folder, data, check) {
  const made = [];
  const result = {};
  try {
    await m.sequelize.transaction(async (transaction) => {
      // Only one at a time: two would not see each other's additions.
      await m.sequelize.query(`SELECT pg_advisory_xact_lock(hashtext('signal-school-additions'))`, { transaction });
      const { organization, schools, staff } = await lookUp(data, transaction);
      const people = [];
      for (const p of staff) people.push(await addPerson(p, organization.id, { check, transaction }));
      const books = [];
      for (const book of data.books) books.push(await addBook(book, folder, { organization, schools, check, transaction, made }));
      const names = await addChildNames(data.childNames, schools, transaction);
      Object.assign(result, { people: people.map((p) => p.line), logins: people.map((p) => p.login).filter(Boolean), books, names });
      if (check) throw CHECKED; // takes everything back
    });
  } catch (e) {
    for (const book of made) await storage.removePages(book.folder, book.pageCount);
    if (e !== CHECKED) throw e;
  }
  return result;
}

// ---- The command ----

// Returns what to print.
async function run(argv) {
  const { values, positionals } = parseArgs({ args: argv, options: { check: { type: 'boolean', default: false } }, allowPositionals: true });
  if (positionals.length !== 1) throw new Error('Usage: npm run db:add -- <folder> [--check]');
  const { folder, data } = await readFolder(positionals[0]);
  const { people, logins, books, names } = await add(folder, data, values.check);
  const lines = [values.check ? 'The folder is fine. This would be added:' : 'Added:'];
  if (people.length) lines.push('Staff', ...people);
  if (books.length) lines.push('Books, for all schools', ...books);
  if (names) lines.push('Names of children in other languages', ...names);
  if (values.check) return [...lines, 'Nothing was changed.'].join('\n');
  if (logins.length) {
    const wide = (of) => Math.max(...logins.map((l) => of(l).length));
    const [name, id] = [wide((l) => l.name), wide((l) => l.id)];
    lines.push(
      'New logins. The passwords are shown only now; each is asked to be changed at the first login:',
      ...logins.map((l) => `  ${l.name.padEnd(name)}  ${l.id.padEnd(id)}  ${l.password}`),
    );
  }
  return lines.join('\n');
}

async function main() {
  try {
    console.log(await run(process.argv.slice(2)));
  } catch (e) {
    console.error(e.message || e);
    process.exitCode = 1;
  } finally {
    await m.sequelize.close();
  }
}

if (require.main === module) main();

module.exports = { run };
