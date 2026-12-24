# Performance

Target users are on cheap phones with patchy mobile data, and the server is a small NGO machine. So the goals are
small responses, few round trips, and nothing that slows down as years of attendance pile up.

## How it was measured

```bash
createdb signal_perf
DATABASE_URL=postgres://…/signal_perf npm run db:migrate
DATABASE_URL=postgres://…/signal_perf npm run db:seed:perf     # wipes it: 1 school, 24 classes, 1,200 children,
                                                               # two years of attendance (~470,000 marks), marks, diary
# start the API with NODE_ENV=production and API_RATE_LIMIT / LOGIN_RATE_LIMIT raised, then:
BENCH_URL=http://localhost:3000 node scripts/bench.js 5        # autocannon, 10 parallel clients, 5 s per endpoint
```

Logins: `owner@perf.test` / `teacher@perf.test`, password `password123`. Slow queries were found with
`log_min_duration_statement`, `EXPLAIN ANALYZE` and `node --cpu-prof`.

## Results (median latency at 10 parallel clients, one API process)

| Endpoint                   | Before | After query fixes | With cache | Bytes per response before → after |
| -------------------------- | -----: | ----------------: | ---------: | --------------------------------: |
| Student list (50 children) |  90 ms |             34 ms |          — |                    38,120 → 2,262 |
| Student search             |  89 ms |             26 ms |          — |                    38,163 → 2,300 |
| Student history            |  83 ms |             18 ms |          — |                     1,062 → 1,485 |
| Report card                |  99 ms |             26 ms |          — |                       675 → 1,777 |
| Attendance sheet           |  57 ms |             43 ms |          — |                     7,188 → 2,019 |
| Monthly register           |  59 ms |             43 ms |          — |                    37,150 → 2,493 |
| Today's absentees          |  35 ms |             22 ms |      20 ms |                    16,123 → 1,445 |
| Principal dashboard        | 209 ms |             69 ms |  **19 ms** |                    19,108 → 1,940 |
| Teacher home               |  32 ms |             23 ms |      17 ms |                     3,245 → 1,482 |
| Syllabus progress          |  26 ms |             21 ms |      17 ms |                    13,421 → 2,059 |
| Class list                 |  53 ms |             42 ms |  **17 ms** |                    14,407 → 2,154 |

"Before" bytes are the uncompressed JSON body; "after" bytes are everything read from the socket, headers (~1.2 KB of
security headers) included, with gzip. Small responses grow slightly because of the headers; they were below the 1 KB
compression threshold before as well.

## Writes that touch a whole school

| Operation (1,200-child school)                            |        Before |  After |
| --------------------------------------------------------- | ------------: | -----: |
| Excel import, 1,200 rows                                  |      1,985 ms | 213 ms |
| New-year rollover, 2,400 enrollments (promote + graduate) | **45,729 ms** | 870 ms |

The rollover ran ~7 queries per child inside one transaction; at 45 s it could time out behind a proxy. Promotions are
now a few set-based statements per 1,000 children (`applyPromotions` in `src/modules/years/rollover.service.js`), and
the import inserts all children, then all enrollments, in two statements after one duplicate-GR check. Measure with
`npm run db:seed:perf`, then time `POST /students-import` and `POST /academic-years/rollover`.

## Bottlenecks found and what changed

| Problem                                                                                                                                    | Fix                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| No compression: a 50-child list was 38 KB on mobile data                                                                                   | `compression` for responses over 1 KB (~90% smaller)                                                                      |
| Student list built two Sequelize queries with nested model objects (≈ 15 ms of CPU for 50 rows)                                            | One SQL query with `count(*) OVER()`, plain rows, lean DTO; ordered like the register (class level → class → roll number) |
| List avatars downloaded every child's full 1024 px photo (~150 KB each)                                                                    | 160 px thumbnails created at upload (~6 KB), lazy-loaded                                                                  |
| Absence streaks scanned all of the year's attendance (49 ms)                                                                               | Start from children absent in the last 7 days, count back to their last non-absent mark (6 ms)                            |
| Report card and history loaded every attendance row into Node to count it                                                                  | `count(*) FILTER (…)` in SQL, per enrollment                                                                              |
| Missing indexes for attendance by enrollment, recent absences, enrollments by year/status, subjects by year, report entries, health checks | Migration `0002-performance`                                                                                              |
| Dashboard and class list are read on every screen change by principals and every teacher                                                   | Response cache (below)                                                                                                    |
| Monthly register built ~1,300 model objects per class; sheet and register ran their queries one after another                              | Plain rows, independent queries in parallel (`DB_POOL_MAX`, default 10)                                                   |
| Import and rollover: queries per child                                                                                                     | Bulk statements (above)                                                                                                   |

The remaining floor (~17 ms at 10 parallel clients, ~550 requests/s) is authentication (token check + one user
lookup), school/year resolution and JSON/gzip. That is far above what a school needs (a 40-teacher school
taking attendance at 9 a.m. produces a few requests per second).

## School-morning load test

`scripts/loadtest.js` plays a school morning against the 1,200-child database: 40 staff log in at once, then 70% of
the virtual users are teachers (home screen → attendance sheet → **save attendance** → class list → syllabus
progress) and 30% are the office and principal (dashboard, today's attendance, search, a child's profile and history,
the monthly register). Users never pause, so 10 of them load the API like a few hundred people using phones.

```bash
DATABASE_URL=postgres://…/signal_perf npm run db:seed:perf
NODE_ENV=production PORT=3100 LOGIN_RATE_LIMIT=100000 API_RATE_LIMIT=10000000 npm start   # + WEB_CONCURRENCY/REDIS_URL
LOAD_URL=http://localhost:3100 node scripts/loadtest.js 15 10,25,50,100
```

Measured on a 4-core machine that also runs Postgres and the load generator:

|                                        |                Before | After (1 API process) | After (2 processes + Redis) |
| -------------------------------------- | --------------------: | --------------------: | --------------------------: |
| 40 logins at the same moment           |                 4.2 s |                 1.4 s |                       1.4 s |
| Requests/s at 10 / 25 / 50 / 100 users | 184 / 211 / 218 / 216 | 289 / 333 / 333 / 322 |       348 / 397 / 438 / 424 |
| Save attendance p95 at 10 / 50 users   |          150 / 423 ms |          109 / 448 ms |                 80 / 298 ms |
| Dashboard p95 at 10 / 50 users         |          135 / 442 ms |           79 / 364 ms |                 76 / 249 ms |
| Failed requests                        |                     0 |                     0 |                           0 |

With 2 processes the machine itself is the limit (≈ 90% CPU across API, Postgres and the load generator). A real
school's busiest moment, 40 teachers saving attendance within a few minutes, is a few requests per second.

### Third round

After academic years began to follow the dates, and forgotten days and class calendars were added. Old and new code in both
orders on the same 4-core machine, one API process, the same 1,200-child data; the ranges are the lowest and highest of 2 runs.
No request failed in any run.

|                          | Users |  Before |   After |
| ------------------------ | ----: | ------: | ------: |
| Requests/s               |    10 | 355–380 | 379–387 |
|                          |    50 | 429–455 | 433–450 |
|                          |   100 | 402–449 | 407–471 |
| Save attendance p95 (ms) |    10 |   74–77 |      71 |
|                          |    50 | 314–332 | 304–348 |
|                          |   100 | 600–643 | 495–614 |
| Dashboard p95 (ms)       |    10 |   49–71 |   50–51 |
|                          |    50 | 165–171 | 165–187 |
|                          |   100 |     409 | 357–455 |

So the new features cost nothing measurable. The finished code with 2 processes and Redis, one run that also opens class calendars
and children's months: 419 / 532 / 546 requests/s at 10 / 50 / 100 users, attendance saved in 63 / 235 / 536 ms (p95).

| Whole-school job (1,200 children)                             |                Time |
| ------------------------------------------------------------- | ------------------: |
| Wizard: preview / prepare the next year                       | 62 ms / about 0.3 s |
| The new year starts: close the old one, move up late children |              114 ms |
| The check every 5 minutes when nothing is due                 |                1 ms |
| Discard a prepared year                                       |  2,793 → **114 ms** |

| Bottleneck                                                                                                         | Fix                                                                                                |
| ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| The first version of "forgotten days" asked per class and day: dashboard without cache 64 → 94 ms                  | The gaps of all classes are found in one step (classes × school days, minus the days taken): 61 ms |
| Discarding a prepared year read whole tables for every deleted enrollment, because eight foreign keys had no index | Migration `0009-cascade-indexes`; mostly partial indexes, as most of these links are empty         |

### Second round

Old and new code, one after the other in both orders on the same quiet 4-core machine, each on its own freshly seeded
database (1,200 children, 554,400 marks). The ranges are the lowest and highest of 2 runs (5 runs for 100 users with one
process). Not comparable with the table above, which was measured on another machine.

|                          | Users | Before, 1 process | After, 1 process | Before, 2 processes + Redis | After, 2 processes + Redis |
| ------------------------ | ----: | ----------------: | ---------------: | --------------------------: | -------------------------: |
| Requests/s               |    10 |           246–257 |      **276–284** |                     337–340 |                    354–366 |
|                          |    25 |           244–246 |      **317–323** |                     377–423 |                    422–452 |
|                          |    50 |           257–276 |      **321–337** |                     378–389 |                    401–427 |
|                          |   100 |           249–277 |      **308–331** |                     371–408 |                    392–414 |
| Save attendance p95 (ms) |    10 |           104–111 |        **83–89** |                       75–79 |                      68–69 |
|                          |    50 |           473–540 |      **380–420** |                     328–362 |                    334–365 |
|                          |   100 |         849–1,106 |        761–1,182 |                     725–801 |                    693–768 |
| Dashboard p95 (ms)       |    10 |           103–105 |        **84–94** |                       89–90 |                      69–76 |
|                          |    50 |           432–477 |      **264–287** |                     304–324 |                **225–236** |
|                          |   100 |           747–926 |      **353–565** |                     595–602 |                **392–433** |

No request failed in any run. 40 logins at the same moment take 1.2 s before and after: that is the password hashing, on
purpose. Per endpoint with the cache off (10 clients, median): dashboard 124 → 83 ms, attendance sheet 41 → 31 ms, monthly
register 57 → 47 ms, class list 43 → 38 ms, report card 22 → 19 ms; the student list, search and profile are unchanged.

| Bottleneck                                                                                                                                                                       | Fix                                                                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Saving attendance loaded models and ran a query per step; two saves of one class could deadlock                                                                                  | Plain rows, fewer queries, rows always locked in the same order                                                                                                                                      |
| The covering index of `0004` still read the table: Postgres vacuumed `attendance` only after 20% growth, so the newest days, the ones the dashboard needs, were never index-only | Vacuum after ~2,000 changed marks (migration `0006-attendance-vacuum`): 43 → 8 ms for that query on a database that had grown since its last vacuum. The fresh databases above do not show this gain |
| Saving a syllabus wrote every chapter and topic on its own                                                                                                                       | A few statements whatever its size                                                                                                                                                                   |

### First round

What the profile (`node --cpu-prof`) and `pg_stat_statements` showed, and the fixes:

| Bottleneck                                                                                                               | Fix                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Passwords hashed with bcryptjs **on the main thread**: a login burst took 16% of all CPU and stalled every other request | scrypt from Node's core (32 MiB, run on the libuv thread pool, so all cores share the work and other requests keep flowing); bcrypt hashes still log in and are upgraded (`src/utils/passwords.js`) |
| Every request loaded the user with memberships, the school and the year as Sequelize models (3 queries, ~⅓ of CPU)       | Plain rows cached for 5 s per process; model hooks drop them when this process changes them (`src/middlewares/auth.js`). A revoked session is refused within 5 s                                    |
| `jsonwebtoken` converted the secret string on every request, first trying it as a public key (an exception per call)     | Key object made once (`src/config/jwtKey.js`)                                                                                                                                                       |
| `Intl.DateTimeFormat` created for every "today"                                                                          | One formatter per timezone                                                                                                                                                                          |
| Dashboard "often absent" list read 30 days of the school's attendance rows from the table (34 ms)                        | Counts per child from a covering index, then names (9 ms; migration `0004-attendance-cover`)                                                                                                        |
| One Node process uses one core                                                                                           | `WEB_CONCURRENCY` (number or `auto`, at most 4) starts several API processes when `REDIS_URL` is set, so cache and rate limits stay shared. Docker Compose uses 2                                   |

During the attendance rush every save invalidates the school's cached dashboard (correctness first), so the numbers
above are without cache hits; outside the rush the cached answers are ~17 ms.

## Response cache and Redis

`src/utils/cache.js`. Cached: `/dashboard`, `/today` (per user), `/sections`, `/syllabus/progress`, `/attendance/today`.

- Key: school, **school version**, year, school-local date, URL (and user for `/today`).
- Every successful `POST/PUT/PATCH/DELETE` in a school increments its version **before the response is sent**, so the
  app's refetch after a save never sees the old answer. `CACHE_TTL` (default 60 s) bounds anything else (e.g. a
  teacher renaming themself, which is shown in other schools).
- Without `REDIS_URL` the cache lives in the API process (right for one server). With `REDIS_URL` it is shared, and
  so are the rate-limit counters, which is required when running more than one API container.
- Redis down → the API answers from the database (no cache), rate limits let requests through, `/health` reports
  `"redis": "down"`. Requests never wait for Redis to come back.
- After restoring a database backup, run `redis-cli FLUSHDB` (or wait `CACHE_TTL` seconds).

Adding a cached route: put `cacheResponse('name')` after `yearScope`, use `{ perUser: true }` if the answer depends on
who asks, and make sure everything that changes its data is a write request in the same school.

## Web app

Measured on the production build (`vite build` + `vite preview`) with Chrome's CPU slowed down 4× to resemble a cheap
Android phone, on the 1,200-child data:

| What                                                                  |           Before |          After |
| --------------------------------------------------------------------- | ---------------: | -------------: |
| JavaScript before the first screen (gzip)                             |           313 KB |         268 KB |
| Offline cache downloaded on first visit                               |           2.0 MB |         1.6 MB |
| One tap on P / A / L (50-child class)                                 | 141 ms (p90 263) | 16 ms (p90 33) |
| One keystroke in the marks grid (50 children, phone)                  | 188 ms (p90 409) | 17 ms (p90 19) |
| Changing one child's decision in the new-year wizard (1,200 children) |     **5,500 ms** |         138 ms |
| Ticking "Search all years" above a list of 50 children                |            0.3 s |          0.2 s |

With the processor slowed down **6×** (a very cheap phone), after the lists that are open all day became plain elements with one
shared style (`LongList` in the web app) instead of MUI components in every row:

| Longest time the screen could not react   | Before |  After |
| ----------------------------------------- | -----: | -----: |
| Going back from a child to the list of 50 | 733 ms | 280 ms |
| Opening the list of 50 children           | 509 ms | 220 ms |
| Opening an attendance sheet (17 children) | 396 ms | 175 ms |

Measured again (twice, same 6×) after every screen was rebuilt as a plain register page: 230 ms back to the list, 90–160 ms to
open the list, 140 ms to open an attendance sheet, 45–130 ms for a tap on present / absent.

- **Movement** (a button that opens into its page or dialog) changes only `transform` and `opacity` of empty, one-coloured
  layers, which the graphics chip does by itself while the page is still being built. In a Chrome trace none of these
  animations ran on the main thread. The first sign of a tap shows after about 40 ms, also at 6×.
- **Languages:** only English is in the main bundle; हिंदी / मराठी / ગુજરાતી are separate chunks loaded when chosen
  and precached for offline use. The app renders after the chosen language has loaded, so
  there is no English flash.
- **Form libraries** (zod, react-hook-form) load with the screens that have forms, not for the login page. The router's data
  API (~18 KB) is in the first bundle on purpose: it lets a page ask before unsaved marks or attendance are left behind.
- **Fonts:** only Latin, Devanagari and Gujarati subsets (no Cyrillic/Greek/Vietnamese, no duplicate Latin), cached on
  first use instead of all being precached. The language buttons on the login page use the phone's own letters (90 KB less
  before the first login).
- **Lists with one control per child** (attendance, marks, rollover) render each child as a memoised row with stable
  callbacks, so a change re-renders one row instead of the whole class or school.
- **Student list and activity log** keep the current rows on screen while "show more", a search or the next page loads.

## Thumbnails

The old app pointed list avatars at a second S3 bucket (`…-thumbnails`) filled by an AWS Lambda. v1 makes them in the
API: `storage.saveImage(buffer, folder, { thumb: true })` stores `<key>.thumb.jpg` (160 × 160, cropped around the most detailed
part of the picture) next to the photo, `storage.remove()` deletes both, and lists return `thumbUrl`. Photos uploaded
earlier get thumbnails with `npm run thumbnails` (safe to repeat).
