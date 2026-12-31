# AGENTS.md — working in Signal-School-Backend

Brief for anyone (human or AI coding agent) changing this repository. Read this first; details live in `docs/`.

## What this is
REST API (`/api/v1`) for Signal School: student management for schools teaching under-privileged, often migrant,
children. Users are mostly non-technical teachers on cheap phones. The web app is the sibling repo
**Signal-School-Frontend** (React). Version 1.x, Node 26, Express 5, PostgreSQL 19, Sequelize 6, zod 4, Jest.

## Commands
```bash
npm ci
cp .env.example .env                  # DATABASE_URL + JWT_SECRET (16+ chars; 32+ in production)
npm run db:migrate                    # apply SQL migrations
npm run db:seed                       # demo data — WIPES the target database; refuses NODE_ENV=production
npm run dev                           # http://localhost:3000/health  (for web e2e runs: LOGIN_RATE_LIMIT=1000)
npm test                              # Jest, 4 workers; needs Postgres at TEST_DATABASE_URL (default
                                      # postgres://postgres:postgres@localhost:5432/signal_test). Drops and recreates that
                                      # database's schema and those of signal_test_2 … _4 (created when missing)
npm run check                         # lint, format, audit (must stay at 0) and tests: run it before pushing, there is no CI
npm run db:load -- --name … --phone … < data/school.json   # REPLACES the database by the data of a file (see docs/deployment.md)
npm run stack                         # whole app in Docker (db, api, web on :18080); `-- demo` loads demo data (WIPES),
                                      # `-- update` = backup, git pull, rebuild, restart on a live server
npm run db:seed:perf && node scripts/bench.js   # 1,200-child benchmark per endpoint (see docs/performance.md)
node scripts/loadtest.js                        # school-morning load test with rising users (see docs/performance.md)
npm run thumbnails                    # create missing list thumbnails for existing photos
```
Postgres for tests: `docker run -d -p 5432:5432 -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=signal_test postgres:19`.
Demo logins after seeding (password `password123`): `owner@demo.test`, `principal@demo.test`, `clerk@demo.test`,
`sunita@demo.test` (class teacher Std 1 A), `rahul@demo.test`, `imran@demo.test` (second school). The seed
(`scripts/seed.js` + `scripts/demo/`) is deterministic and is what the web app's e2e tests and screenshots run on.
`--qa` (`npm run db:seed:qa`) adds the fixed children and logins of `scripts/demo/qa.js`, which the web app's
`manual-qa/` Excel and guide name: change them together.

## Map
| Path | What |
|---|---|
| `src/app.js` | Express app: helmet, CORS, request id, pino, rate limit, `/health`, signed `/files`, `/api/v1` |
| `src/routes.js` | Mounts modules. Everything after `auth` runs through `authenticate` + `schoolScope` |
| `src/config/permissions.js` | **The** role → permission matrix (mirrored in the web app's `shared/utils/permissions.js`): the standard. A trust changes it and adds roles (`staff_roles`, `src/modules/roles/`), so ask `can(req, 'area.action')`, never by the role's name |
| `src/modules/<feature>/` | `<feature>.routes.js` (+ `.service.js`): auth, schools, users, structure, years, students, attendance, diary, syllabus, marks, health, books, search, dashboard. `years.service.js` decides which year is current, `rollover.service.js` prepares the next one |
| `src/db/migrations/` | `NNNN-name.up.sql` / `.down.sql`. Never use `sequelize.sync()` |
| `src/db/models/` | Model definitions; associations only in `models/index.js` |
| `src/modules/teacher-work/` | What teachers did, with photos: `works.service.js` (made when topics are ticked), `report.service.js` (for owner and principal) |
| `src/modules/staff-attendance/` | Attendance of the staff from the machine at the door: `machine.js` (its protocol), `iclock.routes.js` (where it calls: `/iclock`, outside `/api/v1`, no login), `staffAttendance.service.js` (in, out, absent) |
| `src/utils/` | `language` (the language that asks, names of children in it), `names` (do two names sound the same), `errors` (codes), `scope` (tenant/teacher/closed-year checks), `dates` (school timezone, `zDate`), `enrollment` (who is in a class, which days count), `http` (`page`, `likeSafe`, file names), `phone` (one spelling per number), `audit`, `storage` (photos + thumbnails), `cache` (response cache), `once` (saves sent twice), `rollNumbers` (the next one, or a whole class), `xlsx` (writes our Excel files; ExcelJS only reads the import), `text`, `logger`, `passwords` |
| `scripts/load-school.js`, `scripts/add-to-school.js` | A file with a school's own data: for a new server / staff and books for one in use (only adds). Shared checks in `scripts/lib/dataFile.js` |
| `Dockerfile`, `docker-compose.yml`, `scripts/stack.sh` | API image; full stack (Postgres, API, web via nginx); the script clones the web app into `.stack/frontend` |
| `tests/` | API tests; `helpers.js` → `makeSchool()` builds a full school; `security.test.js` auto-tests every route |
| `docs/` | user stories, user guide, architecture, API, security, testing, deployment |

## Invariants — do not break
1. **Tenant isolation.** Every query is filtered by `req.school.id`. Load records with `findInSchool(Model, id, req)` so
   other schools' ids return **404** (not 403). Raw SQL must include `school_id = :s` (or join through a scoped row).
2. **Permissions.** Gate writes with `requirePerm('area.action')`, inside a handler `can(req, …)`; `req.role` is only the kind of work (`teacher`: own classes). A new
   permission goes into `P`, `OFFERED` and the web app's `features/staff/roles.js` with its words. Whatever gives power over people goes through `mayManage`.
   teachers also need `assertSectionWrite(req, sectionId, subjectId?)`.
3. **Closed academic years are read-only**: call `assertYearWritable(year)` before writing year-scoped data, or
   `assertYearIdWritable(yearId)` when the record only knows its year's id (subject, activity, assignment).
   **The dates decide which year is current**; nobody switches it by hand and no route sets `status`. Whatever adds, changes
   or removes a year calls `settleYears()` afterwards (`years.service.js`; a job does it every 5 minutes as well). The day
   from which a child is in a register comes from `firstDay()`, so nobody is in class before the year begins.
4. **Errors are codes**, never prose: `throw badRequest('CODE')` / `new AppError(status, 'CODE')`. A new code needs an
   English message in `src/utils/errors.js` **and** translations in the web app's 4 locale files.
5. **Validate input with zod** via `validate({ body, query, params })`; read parsed values from `req.v.*` (Express 5 `req.query` is read-only).
   Dates and months use `zDate` / `zMonth` (a pattern alone lets 31 February through to Postgres), phone numbers go
   through `normalizePhone`.
6. **Never hard-delete children**; leaving/readmission change status. Aadhaar numbers are stored encrypted only (`src/utils/aadhaar.js`, key `AADHAAR_KEY`, which never
   changes): write them with `sealAadhaar`, answer with the last 4 digits; the whole number leaves the server only through `GET /students/:id/aadhaar`
   (`students.aadhaar`, audited). Never in logs, lists, exports, caches or the audit log.
   Ask who is in a class with `IN_CLASS` / `inClass(alias)`, and whether a child is still at school with `atSchool(alias)`,
   not `status = 'active'`: the new-year wizard marks children promoted, left or graduated while the old year still runs.
   Attendance totals use `countedDay(alias)`, so holidays don't count.
7. **Dates** are `YYYY-MM-DD` in the school's timezone: use `todayIn(req.school.timezone)`, not `new Date()`.
8. **Audit** meaningful changes: `await audit(req, 'area.verb', { entityType, entityId, summary })` (never throws).
9. Files: `storage.saveImage()` (re-encodes, strips EXIF); return URLs with `storage.urlFor(key)` — never public paths.
   Change a photo with `storage.replaceImage()`, which deletes the old file only after the new one is recorded.
   Photos shown as avatars are saved with `{ thumb: true }`; lists return `thumbUrl` (`storage.thumbUrlFor`), not `photoUrl`.
10. **Schools use this with real data, and every push to `main` reaches them as an update.** An update never loses or resets data:
    - Schema changes **add a new migration pair** with the next number in `src/db/migrations/`; released ones are never edited (`migrations.test.js`
      holds their checksums; add the new one). They work on a full database: a new required column has a default or is filled, data in a
      column or table that goes is moved first. Test the step with rows in it, as `migrations.test.js` does for 0012.
    - Phones still run the web app of yesterday and hold attendance that was taken offline: `POST` of attendance keeps accepting the old form.
    - No script deletes data of a database with real accounts unless somebody asks for it with `--replace`, and `stack.sh` backs up first.
11. **Cached reads** (`cacheResponse(name)` after `yearScope`) are invalidated by any successful write request in the same
    school. A cached route whose data can change in another way (another school, a background job, a non-HTTP write)
    must not be cached, or needs `{ perUser: true }` when the answer depends on who asks.
12. Lists that can grow (students, staff, notes, follow-ups) are paged with `page()` (`src/utils/http.js`) and return `meta.total`, so
    nothing is cut off silently. They are plain SQL returning lean rows; don't load model trees per row.
    Rows that show a child's face add `st.photo_key AS "photoKey"` and go through `storage.withThumbs(rows)`.
13. A `look` (school's or a person's) is one colour, a tone and "easier to read" (`src/modules/schools/look.js`); the web app's
    `src/theme/look.js` knows the same three fields and works out all shades. Never store shades.
14. **Logs hold no personal data**: request lines and errors go through the serializers in `src/utils/logger.js`. Don't log
    request bodies, headers, search words or rows.
15. **Accounts and sessions** change inside `auth.withUser(id, work)`, which holds the user's row: a login or refresh at the
    same moment cannot outlive a password reset. Hash passwords before it, not inside.
16. A create that nobody can undo (children are never deleted) runs through `once(req, work)`, so that a save repeated after a
    lost answer happens once.
17. `req.user`, `req.school` and `req.year` are remembered for up to 5 seconds (`src/middlewares/auth.js`). Their `update()` reads
    the row again first; do the same (`reload()`) before you use an old value of theirs, e.g. for the audit log.

18. **The syllabus is a plan by month**: subject → month (1–12) → topics, no chapters. The order of the months comes from the first day
    of the year (`monthsOf`, `syllabus.service.js`). Open topics count as late only from the month in which the first child of the class came.
19. **This repository is public.** Real data of a school (names, lists, the file for `db:load`) stays in `data/`, which git ignores, or outside.
    Tests, docs and the seed use made-up names.
20. **The places of the school's printed card** (`src/modules/marks/forms.js`, web app `src/features/cards/designs/`) are numbers that saved answers belong to:
    never renumber or reorder lines. A changed design is a new form with a name of its own.
21. **Names of children in lists** come from `childName(alias)` / `childNameAttribute()` (`src/utils/language.js`), never `st.name` alone; sort by `st.name`. Only `GET /students/:id`
    gives `name` as entered, so that a form never saves a translation. Never send a child's name to a service outside.

22. **`/iclock` is spoken to by machines, not people**: plain text, no redirect, an answer to everything (what gets an error is sent again for ever), and nothing about
    anybody is told there. Punches are the machine's own times without a timezone; never delete them, also not with their machine.

23. **Teachers never learn what the school thinks of their work.** `rating`, `remark` and `reviewed_at` of `taught_works`, and `teacher_reviews`, are read only behind
    `requirePerm('work.review')`. Whatever else answers with a work goes through `plain()` (`works.service.js`). Ticks are only written by `markTaught` and `unmark`, which keep
    works, photos and ticks together. The keys of the monthly review (`points.js`, web app `features/work/points.js`) belong to saved reviews: never rename one, and keep removed points in the list.

## Adding an endpoint (checklist)
- [ ] Route in the module's `*.routes.js` (static paths like `/students/possible-duplicates` **before** `/students/:id`).
- [ ] `requirePerm`, zod `validate`, `findInSchool`, teacher/closed-year checks as needed.
- [ ] Permission key added to both permission files if new.
- [ ] Test in `tests/` using `makeSchool()` (a bug fix: in `regressions.test.js`, a race in `concurrency.test.js`, and see it fail first); if the route uses a new kind of id, add its prefix to `fill()` in `security.test.js`.
- [ ] Document it in `docs/api.md`; user-visible behaviour in `docs/user-stories.md` / `docs/user-guide.md`.
- [ ] `npm run check` green; `CHANGELOG.md` entry.

## Definition of done
Lint, format, tests and audit green; docs updated; no secrets or real children's data committed; commit message says
why, and references the issue (`Fixes #n`).

## Gotchas
- Sequelize `replacements` in raw SQL: in JS template literals write regex backslashes as `\\D`.
- `pg_trgm` and `citext` extensions are created by the first migration (index for searching names, case-insensitive email).
- Test files run in parallel, each worker in its own database (`tests/env.js`); tests in one file share state from
  `beforeAll` — keep them order-independent where possible.
- `trust proxy` is 1: rate limits assume exactly one reverse proxy in front (the web container's nginx in Docker).
- The response cache is off in tests (`CACHE_TTL=0`) except `tests/cache.test.js`; check `X-Cache` headers when debugging stale data.
- `npm run dev` uses `node --watch` (no nodemon).
