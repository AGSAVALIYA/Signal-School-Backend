# Signal School API (v1)

Student management for schools that teach under-privileged children — attendance in a few taps (even offline),
student records with history across years, syllabus, marks, health check-ups, leaving certificates, and a principal's
dashboard, in English, हिंदी, मराठी and ગુજરાતી. Web app: **Signal-School-Frontend**.

Node.js 26 · Express 5 · PostgreSQL 19 (Sequelize, SQL migrations) · zod · JWT with rotating refresh tokens.

## Screenshots

| Teacher's phone: attendance, one tap per child | Same app in Marathi | Login with language choice |
|---|---|---|
| <img src="docs/screenshots/phone-take-attendance.png" width="240" alt="Attendance sheet on a phone with P, A, L buttons for each child"> | <img src="docs/screenshots/phone-teacher-today-marathi.png" width="240" alt="Teacher home screen in Marathi"> | <img src="docs/screenshots/phone-login.png" width="240" alt="Login screen with English, Hindi, Marathi and Gujarati buttons"> |

| Principal's day | Child's profile | New academic year wizard |
|---|---|---|
| <img src="docs/screenshots/desktop-dashboard.png" width="320" alt="Today: a greeting that says what is missing, the school in six numbers, and a table of the classes"> | <img src="docs/screenshots/desktop-student-profile.png" width="320" alt="A child's page: this month's calendar beside the year's attendance and marks"> | <img src="docs/screenshots/desktop-new-year-wizard.png" width="320" alt="New academic year wizard with four steps"> |

| Children as a table | Attendance register of a month | Results of a class | Search finds everything |
| --- | --- | --- | --- |
| <img src="docs/screenshots/desktop-students.png" width="230" alt="Table of the children with photo, GR number, class, roll number and parent"> | <img src="docs/screenshots/desktop-register.png" width="230" alt="Attendance register: children by days with totals"> | <img src="docs/screenshots/desktop-results.png" width="230" alt="Results of a class: every child with every subject, total, percent and attendance"> | <img src="docs/screenshots/desktop-search.png" width="230" alt="Search with a child, its health tab and pages"> |

The design is Material 3 Expressive. The school chooses **one colour** (a tap, a slider, or taken from its logo) and the app works
out all others so that everything stays readable; everybody can also have their own colours, and an "easier to read" switch.

<img src="docs/screenshots/looks.png" alt="Teacher home screen in six colours">

The whole system explained for teachers, office and principals, with flows and an index: `docs/Signal-School-Guide.pdf` in the web repo.

Screenshots use demo data (`npm run db:seed -- --school-day`) and are regenerated with `npm run screenshots` in the
web repo.

## Run with Docker (whole app, one command)

```bash
npm run stack                   # clones the web app, builds, starts Postgres + API + web → http://localhost:18080
npm run stack -- demo           # demo data (wipes the stack's database), or:
npm run stack -- owner --org "Trust" --school "School" --name "Owner" --phone 98XXXXXXXX
sh scripts/stack.sh update      # later, on a live server: backup, newest version, rebuild, restart
```

Details, HTTPS and backups: [deployment](docs/deployment.md#docker).

## Run locally

```bash
cp .env.example .env            # set DATABASE_URL and JWT_SECRET
npm ci
npm run db:migrate              # SQL migrations in src/db/migrations
npm run db:seed                 # demo data, wipes the database (password: password123)
npm run db:seed:qa              # or: demo data plus the fixed records of the web app's manual-qa/ test pack
npm run dev                     # http://localhost:3000/health
```

The demo seed builds a Signal Shala with two schools (Thane, Nerul), three academic years with promotions, children who
joined, moved away or finished school, drawn faces (never real photos), daily attendance, syllabus progress, marks,
health check-ups, diary notes and an activity log. Logins (password `password123`): `owner@demo.test`,
`principal@demo.test`, `clerk@demo.test`, `sunita@demo.test` (class teacher, Std 1 A), `rahul@demo.test`,
`imran@demo.test` (Nerul).

Real school: `npm run create-owner -- --org "Trust" --school "School" --name "Owner" --phone 98XXXXXXXX`.

## Checks

```bash
npm run lint && npm run format:check
npm test          # needs Postgres: TEST_DATABASE_URL (default postgres://postgres:postgres@localhost:5432/signal_test)
npm audit
```

## Documentation

New here (human or AI agent)? Start with [AGENTS.md](AGENTS.md), then [CONTRIBUTING.md](CONTRIBUTING.md).

See [`docs/`](docs/README.md): user stories, user guide, architecture, API reference, security, testing strategy,
deployment.

| Path | Purpose |
|---|---|
| `src/config` | env validation, DB, permission matrix (`permissions.js`) |
| `src/db/migrations` | `NNNN-name.up.sql` / `.down.sql` pairs (never `sync`) |
| `src/db/models` | models; associations only in `models/index.js` |
| `src/middlewares` | `authenticate`, `schoolScope` (X-School-Id), `yearScope` (X-Academic-Year), `requirePerm`, `validate` (zod), uploads, errors |
| `src/modules/<feature>` | routes (+ service): auth, schools, users, structure, years, students, attendance, diary, syllabus, marks, health, search, dashboard |
| `src/utils` | errors (stable codes), scope checks, dates (school timezone), audit, storage (S3 or signed local files, thumbnails), cache (in memory) |
| `scripts` | migrate, seed + `demo/` (demo school, dev only), create-owner, stack (Docker), thumbnails, perf-seed + bench + loadtest |
| `tests` | Jest + supertest against Postgres, incl. an automatic cross-school scope matrix |
