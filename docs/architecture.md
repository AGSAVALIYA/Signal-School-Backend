# Architecture

## Overview

```
 Phone / laptop browser                                   Server
┌──────────────────────────────┐   HTTPS JSON   ┌──────────────────────────────┐    ┌──────────────┐
│ React 19 + MUI 9 PWA         │ ─────────────► │ Express 5 API  (/api/v1)     │ ─► │ PostgreSQL   │
│ TanStack Query, i18next      │ ◄───────────── │ zod validation, Sequelize 6  │    └──────────────┘
│ IndexedDB offline queue      │                │ JWT + rotating refresh tokens│    ┌──────────────┐
│ Service worker (app shell)   │ ── photos ───► │ sharp (re-encode, strip EXIF,│ ─► │ S3 (private) │
└──────────────────────────────┘                │ 160 px thumbnails)           │    │ or local disk│
                                                │ response cache in memory     │    └──────────────┘
                                                └──────────────────────────────┘
```

With Docker (`docker-compose.yml`) an nginx container serves the web app and forwards `/api` and `/files` to the API,
so browser and API share one origin.

| Layer | Choice | Why |
|---|---|---|
| Runtime | Node.js 26 LTS (also tested with 22), one process | Supported until April 2029, built-in `fetch`, fast startup on small servers |
| API | Express 5 | Async errors handled natively; tiny, well known |
| Validation | zod 4 | One schema = parsing + error codes per field |
| Database | PostgreSQL 19 (also tested with 16) + Sequelize 6, plain SQL migrations (`src/db/migrator.js`, ~50 lines) | Relational data with strong constraints; migrations are reviewable SQL, never `sync()` |
| Auth | Short-lived JWT access token (15 min, HS256 pinned) + opaque refresh token (30 days, stored hashed, rotated, reuse detection) | Works offline-ish on phones without long-lived bearer tokens |
| Files | Private S3 with signed URLs, or local disk with HMAC-signed expiring links; thumbnails made at upload | Children's photos are never public; lists stay light on mobile data |
| Cache | Per-school versioned response cache in the API's memory | Dashboard and class lists are read constantly; writes invalidate at once ([performance](performance.md)) |
| Web | React 19, MUI 9, React Router 8, TanStack Query 5, react-hook-form + zod, i18next, Vite 8, own offline worker | Mainstream, accessible components, small bundles per screen |

## Back-end layout

```
src/
  app.js             express app: helmet, CORS, request id, logging, rate limit, /health, /files, /api/v1
  routes.js          mounts every module; everything after auth runs as one member of one school
  config/            env (validated), db, permissions.js (the standard of every role; `staff_roles` holds what a trust changed or added)
  db/migrations/     NNNN-name.up.sql / .down.sql
  db/models/         people, structure, students, records + associations in index.js
  middlewares/       authenticate, schoolScope (X-School-Id), yearScope (X-Academic-Year), requirePerm, validate, upload, errorHandler
  modules/<feature>/ <feature>.routes.js (+ .service.js for logic)
  utils/             errors (stable codes), scope (findInSchool, teacher checks, closed years), dates (school timezone), audit, storage
scripts/             migrate, seed (dev only), create-owner, load-school (a new server), add-to-school (a server in use)
tests/               jest + supertest against a real Postgres
```

Feature modules: `auth`, `schools`, `users` (staff + teacher assignments), `structure` (class levels, classes, subjects,
activities), `years` (academic years + rollover), `students` (+ import/export), `attendance` (+ holidays, register),
`diary`, `syllabus`, `marks` (+ report cards, `forms.js`: the school's own printed cards), `health`, `books`, `search` (children, staff, classes, topics … in one query), `dashboard`
(+ teacher home, audit log).

## Request pipeline

1. `X-Request-Id` (validated) → log line per request (pino).
2. Per-IP rate limit on `/api/v1` (600/min; pictures of book pages have one of their own, 12,000/min) and stricter limits on failed logins (20 / 15 min) and refresh.
3. `authenticate` — verifies the JWT and that the user is still active and the token version matches (password change,
   reset and deactivation end every session immediately).
4. `schoolScope` — picks the school from `X-School-Id` among the user's memberships (default school otherwise) and sets
   `req.role` for that school.
5. `yearScope` (where needed) — academic year from `X-Academic-Year`, default the active one.
6. `requirePerm('…')` — role check from `config/permissions.js`.
7. Handler — loads every record with `findInSchool` (404 for other schools' ids, so existence never leaks), checks
   teacher assignment for writes (`assertSectionWrite`) and closed years (`assertYearWritable`).
8. Errors → `{ error: { code, message, fields, params, requestId } }`. The web app translates `code`.

## Data model

```
organizations ─< schools ─< user_schools >─ users ─< refresh_tokens
                    │
                    ├─< academic_years ─< class_sections ─< subjects ─< topics (month) ─ topic_completions
                    │          │               │                │
                    │          │               └─< teacher_assignments (user, section, subject?, class/subject teacher)
                    ├─< grades (class levels, next level, final)
                    ├─< students ─< enrollments (one per year: section, roll no, status, previous enrollment)
                    │       ├─< attendance (one per child per day)        attendance_sessions (per class per day, counts)
                    │       ├─< daily_logs (child diary)                   class_daily_logs (class diary)
                    │       ├─< report_entries (subject × term)            health_checks ─< health_files
                    ├─< books (pages in the file storage; without a school: of all schools of the organization)
                    ├─< holidays, activity_groups ─< activity_members
                    ├─< taught_works (what a teacher did, rating, remark) ─< work_photos;  topic_completions.work_id;  teacher_reviews (per month)
                    ├─< staff_machines ─< machine_people (who of the staff), machine_punches
                    └─< audit_logs, rollover_runs, request_keys (idempotency)
```

Key decisions:

- **Student vs. enrollment.** A child is created once (`students`, permanent: GR number, family, photo). Each academic year
  gets an `enrollment` (class, roll number, status). Promotion creates the next enrollment and links the previous one,
  so history and attendance stay attached to the right year.
- **Class level vs. class.** `grades` are permanent levels (Balwadi, Std 1 … with "next level"); `class_sections` are the
  classes of one year (Std 1 A in 2026-27). Ordering everywhere is level order, then section.
- **Never delete children.** Leaving sets status, date, reason and destination school; re-admission is one click.
- **Approximate age.** `dob_is_approximate` + `estimated_birth_year` for children without documents.
- **Aadhaar** is stored encrypted, with the last 4 digits readable. A keyed hash (`aadhaar_lookup`) is the same for the same number in a school, so that a
  child who is added twice is noticed without a readable number in the database.
- **Tenancy.** Every table carries `school_id`; queries always filter by the request's school. Users belong to one
  organization; a teacher in two schools of the same trust has two memberships.
- **Work of a teacher.** Marking topics as taught makes one `taught_works` row per activity, however many classes, with the photos and the words as they were on that day.
  `src/modules/teacher-work/works.service.js` is what teachers see (`plain`, never a rating), `report.service.js` what the school sees. Taking a tick back deletes the work
  and its photos, unless it was rated: then it stays for those who rated it, marked as taken back.
  A month is judged on the points of the trust (`points.js`, `organizations.settings.reviewPoints`; seven until it changes them). `teacher_reviews.points` belongs to their keys, and a
  removed point keeps its place in the list, so that earlier months still show it.
- **Books** are pictures of their pages in three sizes, because a PDF of a textbook is 20–100 MB and slow on a cheap phone. The pictures come
  through the API and not by signed links: their address never changes, so a phone keeps them for good, also for reading offline.
  A book of all schools is matched to a class by the name of its level, and its contents to the plan by the text of the topics, so they
  fit every school and every year without being linked again.
- **Staff who do not teach** (`support`) are only in the list. `authenticate` leaves these memberships out, so no check of a role can forget them.
- **Concurrency.** GR numbers are allocated with an atomic `UPDATE … RETURNING`; attendance upserts keep the newest
  `marked_at` (offline saves never overwrite newer marks); rollover runs once per idempotency key.

## Attendance machines

The staff punch in at a machine (fingerprint, card or face), and it sends every punch to `/iclock/…` by itself (`src/modules/staff-attendance/`). `machine.js` knows
the words of ZKTeco's "ADMS" or "cloud server" protocol, which eSSL and others use too; `iclock.routes.js` answers; the rest is ordinary API.

- A machine says only its serial number, so somebody has to add that first. Then it is asked, one question each time it calls, for its people and all punches since three
  years ago. The same punch sent twice is one row.
- Two languages are understood. Machines with a "Cloud ID" that call themselves `fk_device` speak **FKWeb** (`fk.js`): a POST without a path, what it wants in the headers
  `request_code`, `dev_id` and `trans_id`, the body a length and JSON. nginx (`underscores_in_headers`) and `src/app.js` lead it to `/iclock/fk`. A proxy in front must pass
  these headers on. Names are asked for one number at a time (`nextName`), again after
  2 minutes, an hour and then daily while there is none. Makers name the fields differently, so `fk.js` knows several names. What it
  cannot use is described in `problem` and the log by its shape (`user_id=99, io_time=9999…`: a 9 for each digit, an a for each letter), never by what it says.
- Punches are kept as the machine sent them (number and time on its clock). Who that is stands in `machine_people.user_id`, so linking somebody later counts for all old
  punches, and in, out and between are worked out when somebody looks.
- Removing a machine only sets `removed_at`; its punches still count.
- What is not understood is written into `staff_machines.problem` and the log as method, path and table, without its content. That is where to look when another make of
  machine is connected.

## Academic years

`planned → active → closed`, and **the dates decide**. There is no button to switch the year: a school that forgot it worked
in the wrong year for weeks. `settleYears()` (`years.service.js`) runs after every change of a year and every 5 minutes for
all schools:

- The current (`active`) year is the latest one with classes whose first day has come. Years before it are `closed`, later ones
  `planned`. Exactly one is active per school (partial unique index). A new school's only year is current from the start.
- A year without classes never takes over from one with classes: an empty year would leave the teachers without a class.
- Between two years the old one stays current (lists, phone numbers and marks keep working); the app says that it is over.
- When a new year begins, the old one closes but can be corrected for 30 more days, because results are often written after
  the last day. Later an admin unlocks it for 5–240 minutes with a reason. Otherwise closed years are read-only for everyone.
- Children who came after the new year was prepared move up by themselves on its first day when their next class is clear.
  The others are counted on the dashboard and placed by the principal (`/unplaced`, `/promotions`).

The wizard builds a plan (`/preview`, no writes), the admin edits it, then `/rollover` applies it in one transaction. Until the
new year has begun it can be discarded whole and prepared again. Children can be admitted into it: they are in its registers
from its first day.

## Offline & performance (web)

- Service worker precaches the app shell and fonts; selected GET endpoints use network-first with an 8 s timeout.
- Attendance saved without network goes to IndexedDB and is uploaded on reconnect / every minute. Temporary errors keep
  the item; refusals are shown to the teacher. Logout clears the queue and the API cache.
- Every screen is a lazy chunk; photos are compressed on the phone; lists paginate.

## Languages

- UI: i18next with `en`, `hi`, `mr`, `gu` JSON files. ESLint forbids literal text in JSX; a unit test fails if a language
  misses a key or a `{{placeholder}}`. Plurals use `_one` / `_other`.
- Server messages: stable error **codes**, translated in the app (`errors.*`, `fieldErrors.*`).
- Data: class levels, subjects and activities have optional `name_translations`. Children's and people's names are never
  machine-translated.
- Dates: dayjs locale follows the app language; printing uses the browser so Devanagari and Gujarati render correctly.

## Adding a feature

1. SQL migration pair in `src/db/migrations` (after v1 is live, never edit `0001-init`).
2. Model in `src/db/models/*.js`, associations in `index.js`.
3. `src/modules/<name>/<name>.routes.js`; add the name to `src/routes.js`.
4. Permission in `src/config/permissions.js` **and** the web app's `shared/utils/permissions.js`.
5. New error codes in `src/utils/errors.js` and the four locale files.
6. Tests in `tests/`. The scope-matrix test automatically checks every new route for login and cross-school isolation.
