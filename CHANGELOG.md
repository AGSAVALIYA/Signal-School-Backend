# Changelog

All notable changes to the Signal School API. Dates are release dates; the format follows
[Keep a Changelog](https://keepachangelog.com/) and versions follow [Semantic Versioning](https://semver.org/).

## Unreleased

### Points of the monthly review

- **`GET` and `PUT /teacher-work/points`**: the trust adds, renames, reorders and removes the points a month is judged on. Kept in the settings of the trust, no migration. A report
  says its `points`; removed ones stay in the months that were rated on them.

### Report cards for every class

- Three more printed cards of the school: `jkg` (Nursery, Junior KG), `low` (Std 1–4) and `mid` (Std 5–7). `reportForm` of a section says which one it has; what was filled in stays.

### Monthly review of teachers

- A month of a teacher is judged on seven points, each with stars and a remark; the average is worked out. In the report, its PDF and Excel, and for all teachers side by side in
  the Excel of `/teacher-work`. Migration `0022-review-points` adds a column; what was written about a month stays.

### Names from the attendance machine

- A machine that speaks FKWeb is asked again for names that did not come, and more forms of its answer are understood: in parts, without the number, or with the person
  further inside. An answer without a name is described on the page of the machine.

### Work of the teachers

- **Teachers need one to three photos to mark a topic as taught** (`POST /syllabus/photos`, then `photoIds` with `/syllabus/taught`), one activity at a time. Phones with the web
  app of before get `PHOTOS_NEEDED` until they load the new one. Owner and principal may leave them out.
- **Reports** (`/teacher-work`): what each teacher did, with photos, numbers and Excel; ratings and remarks for an activity and for a month, which teachers never see. New right
  `work.review` (owner, principal). `/my-work` for the teachers themselves.
- Migration `0021-teacher-work` adds three tables and a column, and makes a work of everything that was ticked before.

### Attendance of the staff

- **Attendance machines** (ZKTeco/eSSL "ADMS" push) send punches to `/iclock/…`. `/staff-attendance`: in, out and between by day, month or person, as Excel too; linking the
  people of a machine with the staff. New right `staff.attendance` (owner, principal). Migration `0020-staff-machines` adds three tables and changes nothing else.
- Machines that speak **FKWeb** (Cloud ID, `fk_device`) are understood as well as ADMS ones.
- The activity log can be filtered by roles again.

### Names, papers and comments

- **Names of children in every language** (`nameTranslations`, migration `0019-child-names-documents`): lists answer in the language of `Accept-Language`, search finds all
  names. `db:add` takes `childNames` for children who are there already.
- **Documents of a child** (`/students/:id/documents`, `/documents/:id`): photos and PDFs, opened one by one, audited.
- **Comments** beside the grades of the printed card (`<place>.note`).
- The new right **`students.gr`** to change a register number; capital letters make no difference any more when one is compared.

### Aadhaar numbers

- **The whole Aadhaar number** of a child is stored, encrypted (migration `0018-aadhaar`, `AADHAAR_KEY`; `scripts/stack.sh update` creates the key). Checked by
  its last digit, once per school. `GET /students/:id/aadhaar` for the new right `students.aadhaar`, audited. The Excel template has a column for it. Phones
  with the web app of before still send the last 4 digits.

### Roles and permissions

- **Names of roles in every language** (`nameTranslations`), with suggestions from `POST /roles/translate`. Optional `GOOGLE_TRANSLATE_KEY`.
- **Project Head**: a role with `scope: 'trust'` is an owner under another name. Migration `0017-role-names` adds it to trusts that are there; nobody has it until
  an owner gives it.
- **A trust decides what its roles may do** (`PUT /roles/:role`) **and adds roles of its own** (`POST /roles`), for the own classes or the whole school. Migration
  `0015-staff-roles`: nothing changes for anybody until an owner changes something.
- `GET /me` says what the person may do in every school. Nobody can give a role, or change the account of somebody, that runs more of the school than they do.
- Changing attendance of locked days is a right of its own (`attendance.override`).

### Photos and PDFs for health check-ups

- `POST /health/:id/files`: up to six photos or PDFs for a check-up, `DELETE /health/files/:id`. Migration `0016-health-files`.

### The school's own report card

- **`GET` and `PUT /report-forms`**: what teachers fill in on the printed card (गुणपत्रिका) of Senior KG and Std 8–10, by place on the card. Migration `0014-report-forms`
  adds one table and changes nothing else.
- `/report-cards` of these classes also has the photo, and attendance, weight and height by month. `GET /sections` says which card a class has.

### Locked out

- `stack.sh reset-password <login>` gives a new temporary password on the server, for when the only owner forgot it.

### Books, login names, and staff who do not teach

- **Textbooks in the app.** `GET /books` and `/books/:id/pages/:n`: every page as a picture in three sizes, for one school or all schools of the trust, and
  for the class levels it is for. Principals and owners add them page by page (`books.manage`). Migration `0013-books`.
- **From a topic to its page**: the `contents` of a book name the topics of the plan that a page explains, by month and subject.
- Pictures of pages have a rate limit of their own, so that phones that keep whole books do not use up that of the school.
- **Login names** (`username`) for staff without a phone or email of their own; they work at the login like the others.
- **Role `support`** for staff who do not teach: in the list, without login, password or any permission.
- **`stack.sh add additions.tar`** (`npm run db:add`) brings staff and books to a server in use: only adds, may run twice, `--check` first. See
  `docs/deployment.md`.
- The demo has two drawn books.

### The syllabus is a plan by month

- **A subject has topics for every month of the school year; chapters are gone.** That is how the schools plan. Migration `0012-plan-by-month` spreads the
  chapters of existing subjects over the year and puts their names in front of the topics, so nothing is lost.
- `GET /syllabus/plan`: a month of a class, or of everything a teacher teaches, with the year at a glance. `GET /syllabus/progress` has the month, the year
  and what is still open from earlier months. Months before the first child of a class came do not count as open.
- `POST /syllabus/taught` and `/syllabus/not-taught` take several topics at once, for teachers with several classes in one room.
- `PUT /syllabus/subjects/:id` saves the plan of the year, on request also for the same subject of other classes (`alsoFor`).
- A new class takes over the subjects and the plan of another one (`POST /sections` with `likeId`). The new-year plan offers a class for a level that
  children move into and that has none yet.

### Safe on a live server

- `stack.sh demo` and `qa` refuse a database with real accounts and make a backup first. `down -v` makes a backup and asks before it deletes.
- New: `stack.sh restore <file>` puts a backup back, as a whole or not at all, after a backup of the present state. `backup --photos` saves the photos too.
- `update` says what to do when a new version does not start. Released migrations are checked for changes by a test.

### Start with your own data

- **`npm run stack -- load data/school.json --name "…" --phone …`** replaces the demo data by the schools, classes, children and yearly plans of a file, after a
  backup. `--check` lists every mistake in the file first. Real accounts are only replaced with `--replace`. See `docs/deployment.md`.
- `create-owner.js` refuses phone numbers that are none and misspelt options.

### Logos

- A see-through logo that is uploaded gets white behind it. It could turn black.
- The organisation of the demo data is called Samarth Bharat Vyaspeeth.

### Results of a class, roll numbers, and a year change without loose ends

- **Roll numbers by themselves when a new year begins.** Until now every child lost the number with the year, and somebody had to type a new one
  for each. Classes are numbered by name on the first day; numbers given before stay. `POST /sections/:id/roll-numbers` does it for a class at any
  time: only for those who have none, or for everybody anew (by name, girls first, boys first). A new child gets the next number.
- `GET /results`: a class with all subjects, totals, percent and attendance, and which marks are missing; without a class one line for each, with
  the teacher to ask. Also as Excel. `term=YEAR` adds all terms up.
- `GET /report-cards?sectionId=`: the cards of a whole class in one answer. Cards have a total, and one of the whole year shows its terms side by side.
- The plan of the new year says how each child came and learnt (`attendance`, `result`), to decide who moves up. Activities are taken over too.

### Search, register, order

- `GET /search?q=`: children, staff, classes, subjects, topics, holidays, activities and years in one answer, with one query.
- `GET /attendance/register` takes `from` and `to` (up to a year) besides `month`. Without `sectionId` it gives one line per class, and as Excel the
  whole school: all classes, all children, and up to a month a sheet per class. The sheets have a header that stays in sight, print on
  one page's width with lines, and say "Present" or "Absent" in full for a single day.
- `GET /students` can be ordered: `sort=class|name|gr`, `dir=asc|desc`; rows have `guardianName`.
- **The database counts days in India's time.** From midnight to 5:30 in the morning a child who had left that day was still in class.
- **Downloading a big Excel file no longer holds up everybody else.** The register of the whole school stopped the API for 0.25 s, five at
  once for more than a second; now nobody waits longer than without them. `src/utils/xlsx.js` writes the files instead of ExcelJS (four times as fast, half the memory, the same
  to the reader). Registers, the student list and the search also ask the database for less. The load test plays searching, registers and
  downloads too: a third more requests per second, and about 600 people can use one server at the same moment (`docs/performance.md`).

### Lighter and newer

- **No Redis any more.** One process is as fast as two with Redis were and needs 170 MB less; the response cache lives in it.
  `REDIS_URL` and `WEB_CONCURRENCY` are gone, and `/health` has no `redis`.
- **PostgreSQL 19, Node 26, nginx 1.30** and the newest version of every library. PostgreSQL 19 starts with an empty volume;
  docs/deployment.md, "Upgrades", says how to take data over from 16.
- **Both Docker images are built from nothing in 13 seconds instead of 44**, and a start waits for the services second by second.
  `stack.sh update` also brings the newest patches of PostgreSQL, Node and nginx. Needs Docker 25 or newer.
- `stack.sh demo` starts the current version first: after a `git pull` it filled the old database and then changed to the new, empty
  one. `stack.sh down` also removes what an older version had started (Redis).
- `sh scripts/stack.sh update` makes a live server newer in one go: backup of the database, newest version of both repositories,
  rebuild, restart. `backup` makes only the backup.

### Found by using the app as owner, principal, clerk and teacher

- **No child twice.** The import recognises children who left or are in another class, the same child twice in one file, and
  children whose birth date or phone is missing in the file. A file without the template's headings says so once.
- Refused with a reason: a roll number somebody else has, impossible dates of birth, admission and leaving, seven weekly
  holidays, phone numbers like 1234567890, `std 1` next to `Std 1`, levels that lead in a circle, a topic taught outside the year.
- A school or a person saved again after a lost answer is there once (`Idempotency-Key`); the first password is known again.
- Search takes the words of a name in any order and phone numbers in any spelling. The Excel file holds what the list shows.
- A holiday added later no longer counts in the two-week chart or as a day in a row, and the answer says that attendance had
  been taken. Topics count once for a class teacher who also teaches the subject. A new child's diary begins with their first day.
- The dashboard counts classes without a class teacher or subjects, and years say whether they can still be taken back.
- The activity log names the person or class; numbers, dates and reasons are data that the app says in every language.
- "Is this child already here?" compares how names sound (`utils/names.js`): Deepak is Dipak, "Sonu" may be "Sonu Pawar", and
  children who only share a surname are no longer listed. `score` is gone from the answer.
- `/me` holds each school's `logoUrl`. A report card has the approximate birth year, and a parent's name without a guardian.

### Own colours instead of six looks

- `look` (`{ color, tone, strong }`) replaces `theme`: on the school (`PATCH /school`) and, new, on each person (`PATCH /me`,
  `null` = the school's). Migration `0011-look` turns every old theme into its nearest colour.
- Meals are gone from the documents and the demo notes: the app no longer counts them.
- `npm run check` runs lint, format, audit and tests in one go. The GitHub Actions workflow is removed.

### For teachers, not for messages

- The app follows each child's studies and writes to nobody. `guardianLanguage` is gone from the API and the database (migration
  `0010-no-guardian-language`).
- `GET /attendance/today`, `/dashboard`, `/health/follow-ups` and `/students` no longer hold guardians' names or numbers; they
  are on the child's own page (`GET /students/:id`).

### Academic years: the dates decide

- **Nobody switches the year any more.** A prepared year starts by itself on its first day and the old one closes; `/activate` and
  `/close` are gone. An empty year never takes over, so no teacher stands without a class. Between two years the old one stays
  current.
- The old year can be corrected for 30 days after the new one began (results are often written late); `/lock` ends it earlier.
- Children who were admitted after the new year was prepared move up by themselves when their next class is clear. The others are
  counted on the dashboard (`counts.withoutClass`) and listed with a suggestion (`GET /academic-years/:id/unplaced`).
- Children can be admitted, imported and readmitted into the prepared year; they are in its registers from its first day.
- A prepared year can be discarded and prepared again until it begins or a child was admitted into it.
- Children move along when a year's first or last day changes; dates that would leave attendance outside are refused
  (`YEAR_DATES_IN_USE`).

### Added

- `GET /attendance/calendar`: a class's month with how many came, forgotten days and holidays. `missed` in `/today`,
  `/attendance/today` and `/dashboard`: earlier school days without attendance that can still be filled in.
- A child's month says where each day was marked and counts late arrivals; the history gives the state and first day of each year.
- The demo data has a class that forgot a day; `--school-day` keeps the school's weekly holiday.

### Performance

- Discarding a prepared year of 1,200 children: 2.8 → 0.11 s (migration `0009-cascade-indexes`). A third load test compares the
  old and new version: no request failed and nothing became slower (`docs/performance.md`).

### Changed

- `guardianRelation` is one of `father`, `mother`, `grandfather`, `grandmother`, `uncle`, `aunt`, `sibling`, `other`
  (migration `0008-guardian-relation` translates what was typed before; unknown words become `other`), so that every
  language shows its own word.
- `GET /attendance/today` and `/dashboard` name each class's teacher (`teacherName`), `/today` also counts children on leave.
- The activity log names the child of a health check-up instead of only its date.

### Documentation

- User guide, user stories, performance notes and pictures follow the web app's new screens (they read like a paper register),
  its one-tap install, the movement of pages and dialogs, and other academic years being opened under Academic years instead of
  a box on every screen.

### Fixed

- **Lost or wrong data:** CSV import swapped day and month and dropped leading zeros; a refused photo or diary save deleted
  the old photo; attendance marked offline was refused as a whole when one child had left meanwhile; two phones saving
  the same class at the same moment could fail with a server error.
- After the new-year wizard ran, the year still running looked empty everywhere (class lists, attendance, exports).
- "Create the new year" tapped twice could answer the second tap with "the dates overlap" although the year was created; it now
  gets the result of the first.
- A language, school name or other setting changed back within a few seconds was sometimes answered with "saved" but not written:
  the row of the user or school remembered for 5 seconds could be the old one. Such rows are now read again before a change.
- Automatic register (GR) numbers skip numbers typed by hand; before, admissions got stuck on the first one in use.
- Import preview reports everything the import would refuse, with the row number of the sheet; files with more than
  2,000 children are refused instead of being cut off.
- A refresh whose answer was lost on a bad connection logged the user out; it can now be repeated for 60 seconds
  (migration `0005-refresh-rotation`).
- Login works however the mobile number is typed (`+91 …`, `0…`, spaces), and one number cannot get two accounts. Only
  failed logins count towards the login limit, so a school behind one address can log in together.
- Attendance percentages no longer count days later declared a holiday; exam days and events are school days.
- Leaving and coming back around the new-year wizard: a readmitted child gets the place in next year's class back and is
  in its register; a child who left while the wizard was open stays left; children who will leave or finish at the end of
  the year stay in every list and on the doctor follow-ups until then; nobody is promoted into a closed year.
- Holidays of a closed year can no longer be added or deleted: they changed that year's attendance totals.
- Adding a person whose mobile number is already used says so on the mobile number, not on the email.
- The import preview marks children who are already in the class (`already: true`), so a corrected file can be uploaded whole
  again; before, everybody in it was added a second time.
- Adding a child or a file of children again after a lost answer no longer adds them twice (`Idempotency-Key`,
  migration `0007-request-keys`).
- A full file of 2,000 children in an Indian script was accepted by the preview and refused by the import (413); an empty
  column in the sheet was a server error.
- One half emoji or invisible character in a remark refused the attendance of the whole class.
- Two admissions at the same moment, one with a typed register number, could fail with a server error.
- A password changed on one device was undone (logged out everywhere) when another logged-in device woke up later.
- A burst of correct logins from one address got "too many requests"; they now wait their turn.
- The overview of all schools counted holidays in the attendance percentage.
- A topic ticked at the moment the syllabus was saved without it was lost silently.
- Impossible dates (31 February), huge ids, broken URLs and other wrong input get a 400 with the field, not a 500.
- Excel exports fail no more when a year or class is called `2026/27` or contains `[ ]`.
- While the database restarts the API answers `503 UNAVAILABLE` instead of a 500, so phones keep attendance and retry.
- Random 502s behind a tunnel or load balancer that reuses connections: the API keeps idle ones open longer than they do.
  Stopping it finishes the requests that are running and cuts no connection.
- `create-owner` normalises the mobile number and refuses an existing account, a wrong email or a short password.
- `npm run stack` on a fresh machine: the private permissions used for `.env.stack` also applied to the web app it
  cloned, so nginx could not read its files and the web container kept restarting. Both images now make their code
  readable whatever the checkout's permissions; `stack -- logs` follows only in a terminal; CI stack job has a timeout.
- Student import refused .xlsx/.csv files that phones send as a generic file type (picked from WhatsApp or Drive),
  and a damaged or renamed file gave a server error instead of "This file type is not allowed".
- Closed academic years showed "0 students" in Academic years and Classes: children who moved up, stayed back or
  finished school that year are counted now (only those who left during the year are not).
- Clerks could not admit children, edit them or add photos (refused by the teacher class check).
- Student list: the status filter was ignored within a year, the order ignored class level, and `%`/`_` in a search
  matched every child.

### Security

- A principal could reset the password of somebody who is an owner in another school of the trust, and so take over the
  trust. Only owners can now change, reset or deactivate them, and nobody changes their own role.
- A principal could add a person of another school to their own, reset their password and so get into the other school.
  An account that is also used elsewhere can now be changed only by an owner or the principal of all its schools
  (`403 SHARED_ACCOUNT`).
- A login or refresh that ran during a password reset could keep its session, a session already ended elsewhere could
  still set a new password for 5 seconds, and guesses made at the same moment counted as one towards the account lock.
- Logs no longer contain login tokens, search words (children's names, phone numbers), photo-link signatures or SQL values.
- An owner cannot archive the last open school they can work in, also not two at the same moment (it locked them out); `POST /schools/:id/restore` reopens one.
- `proxy-addr` 2.0.8 (critical: IP spoofing through IPv4-mapped IPv6 trust subnets, via Express).
- Migrations run by a small built-in runner instead of umzug, removing its command-line dependency tree (`argparse`
  1 → `sprintf-js`, a moderate advisory with no fixed version); the `schema_migrations` table is unchanged. The same
  advisory in the test tooling is closed with an override to `js-yaml` 4. `npm audit`: 0 vulnerabilities.

### Added

- Pages for lists that were cut off or loaded whole: `GET /users`, `GET /health/follow-ups`, `GET /diary/students/:id`.
- `POST /holidays` takes a range (`endDate`), `DELETE /holidays?ids=` removes one; `GET /users/:id`.
- First login: a teacher with a temporary password chooses their own without typing the temporary one again; the new
  password must differ from the old one.
- Activity log entries for changes to class levels, classes, subjects, activity groups, holidays and restored schools.
- `npm run db:seed:qa` / `npm run stack -- qa`: the demo plus fixed children and logins (`scripts/demo/qa.js`) that the
  web app's manual QA pack refers to; today is always a school day.
- `S3_ENDPOINT` for Cloudflare R2 and other S3-compatible storage. Docker Compose can use an outside database and
  Redis (`EXTERNAL_DATABASE_URL`, `EXTERNAL_REDIS_URL`).
- School look (`schools.theme`, migration `0003-school-theme`): set with `PATCH /school { theme }` by the principal,
  returned per school by `/me`; the web app has six looks with Signal Shala as the default.
- Demo seed rebuilt as a working Signal Shala: two schools, three academic years with promotions, detentions, children
  who joined mid-year, moved away or finished school, drawn faces (`scripts/demo/avatars.js`, never real photos),
  attendance for every school day with holidays, syllabus progress, marks, health check-ups, diary notes, activity
  groups and an activity log. Deterministic, ~15 s. New logins `principal@demo.test` and `imran@demo.test`.
- Faces in the dashboard's absence-streak and low-attendance lists and in today's absentees (`thumbUrl`).
- `scripts/loadtest.js`: a school-morning load test (logins, attendance, lists, dashboard) with rising users.
- `WEB_CONCURRENCY` (number or `auto`): several API processes sharing Redis; Docker Compose runs 2.
- `GET /students/possible-duplicates` — similar name or same guardian phone, so returning children are re-admitted (#3).
- Dashboard `consecutiveAbsences`: children absent on their latest 3+ marked school days (#4).
- `GET /students/:id/attendance?month=YYYY-MM` — one child's month with holidays and totals (#5).
- `GET /audit?areas=` filter by area of the app.
- `AGENTS.md`, `CONTRIBUTING.md`, screenshots in the docs (#6).
- Seed data: guardian languages and an absence streak per class for demos.
- Docker: `Dockerfile`, `docker-compose.yml` (Postgres, Redis, API, web) and `npm run stack`, which clones the web
  app, creates secrets, builds and starts everything; `demo`, `owner`, `thumbnails`, `logs`, `down` sub-commands.
  CI starts the whole stack on every push.
- Photo thumbnails (160 px) made at upload, replacing the old Lambda-filled thumbnail bucket; lists return
  `thumbUrl`; `npm run thumbnails` backfills older photos.
- Optional Redis (`REDIS_URL`): shared rate limits and a response cache for dashboard, today, class list, syllabus
  progress and today's absentees, invalidated by every write in the school (`CACHE_TTL`, default 60 s).
  `/health` reports `redis`.
- Gzip compression; `API_RATE_LIMIT`; load-test tooling (`npm run db:seed:perf`, `scripts/bench.js`) and
  [docs/performance.md](docs/performance.md).

### Changed

- Attendance: a save uses fewer queries and plain rows; saving a syllabus is a few statements whatever its size.
- Dashboard: its 30-day query reads the index only, as intended by `0004`; Postgres vacuumed the attendance table too
  rarely for that (migration `0006-attendance-vacuum`: 43 → 8 ms for 1,200 children).
- Tests run in parallel, one database per worker: 56 → 20 s.
- Docker Compose publishes the web app on port **18080** (was 8080; the container still listens on 8080) and takes
  `WEB_BIND` (e.g. `127.0.0.1` behind a tunnel or reverse proxy on the same host). Existing `.env.stack` files keep
  their own `WEB_PORT`. The API alone is also published on `127.0.0.1:18081` (`API_BIND`, `API_PORT`), for a
  separate tunnel hostname; `REAL_IP_HEADER`/`REAL_IP_FROM` give the web container the visitor's IP behind
  Cloudflare Tunnel, so login and request limits count each visitor, not the tunnel. Cloudflare Tunnel set-up in
  `docs/deployment.md`.
- Load test fixes (`docs/performance.md`): 216 → 333 requests/s in one process, ~430 with two; 40 simultaneous logins
  4.2 → 1.4 s. Passwords use scrypt on the thread pool (bcrypt hashes upgraded at login); user, school and year
  lookups are cached 5 s per process; the JWT key and date formatter are made once; the dashboard's low-attendance
  list counts from a covering index (migration `0004-attendance-cover`, 34 → 9 ms).
- API image ~370 → ~210 MB on disk (100 → 70 MB to download): Node without npm/yarn/corepack, pruned production
  dependencies, Alpine security updates, layer and npm caches for fast rebuilds. Compose runs the API read-only with
  no capabilities, `no-new-privileges` and `init`; the web container runs nginx unprivileged on port 8080.
- Student list is a single SQL query with lean rows (p50 90 → 34 ms, 38 KB → 2.3 KB for 50 children); dashboard
  69 ms → 19 ms with the cache. Faster absence streaks, report cards and history; new indexes (migration 0002).
- Excel import and the new-year rollover use bulk statements: 1,200-row import 2.0 s → 0.2 s, rollover of a
  1,200-child school (2,400 enrollments) 46 s → 0.9 s. The per-class promotion screen uses the same code.
- Attendance sheet and register read in parallel with plain rows; `DB_POOL_MAX` sets the connection pool.
- `npm run dev` uses `node --watch` instead of nodemon (unpatched advisory in its `braces` dependency).

## 1.0.0

First release for Signal School.

### Added

- Schools and trusts with roles (owner, admin, clerk, teacher) and per-school permissions.
- Students with yearly enrollments, GR numbers, approximate age, Excel import/export, leaving and re-admission with destination school.
- One-call attendance per class with offline-safe "newest mark wins", edit window, holidays and weekly offs, monthly register.
- Diary notes with photos, syllabus with "taught" ticks, marks and report cards, health check-ups with follow-ups.
- Academic years with a rollover wizard (copy classes, subjects, syllabus, teachers; promote/detain/leave/graduate), read-only past years and timed unlock.
- Principal dashboard, teacher home, activity log.

### Security

- JWT pinned to HS256, rotating refresh tokens with reuse detection, constant-time login, lockout and rate limits.
- Private files via S3 signed URLs or HMAC-signed local links; images re-encoded; strict tenant scoping tested on every route.
