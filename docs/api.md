# API reference (v1)

Base URL: `/api/v1`. JSON in and out. Every response is `{ data, meta? }` or `{ error }`.

## Conventions

| Header | Meaning |
|---|---|
| `Authorization: Bearer <accessToken>` | Required on everything except `/auth/*` |
| `X-School-Id` | School to act in (must be one of the user's schools; default school otherwise) |
| `X-Academic-Year` | Year to read (default: the active year). Writes to closed years are refused with `423 YEAR_CLOSED` |
| `X-Request-Id` | Optional, `[\w.-]{1,64}`; echoed back and logged |

- Ids of another school always answer **404** (never 403), so existence does not leak.
- Lists marked *paged* accept `page` (from 1) and `pageSize` (default 50, max 100) and return `meta.total`. Ask for the
  next page until you have `total` rows; a larger `pageSize` is cut to 100.
- Dates are `YYYY-MM-DD` in the school's timezone (default Asia/Kolkata); a day that does not exist is `INVALID_DATE`.
- Rate limits: 600 requests/min per IP overall, besides them 12,000 pictures of book pages; 20 *failed* logins / 15 min; refresh 120 / 15 min → `429 RATE_LIMITED`.
- `Idempotency-Key: <8–80 letters, digits, - or _>` (optional) on `POST /students`, `POST /students-import`, `POST /users`, `POST /roles`,
  `POST /books` and `POST /schools`: sent again with the same key by the same user within a week, the request returns the first result instead of
  adding the children, person or school twice.
- Responses over 1 KB are gzip-compressed when the client accepts it.
- Some heavy reads (`/dashboard`, `/today`, `/sections`, `/syllabus/progress`, `/attendance/today`) are cached per
  school and carry `X-Cache: HIT|MISS`; any successful write in the school invalidates them before it responds.

### Errors

```json
{ "error": { "code": "VALIDATION", "message": "Some fields are invalid", "fields": { "guardianPhone": "INVALID_FORMAT" }, "requestId": "…" } }
```

| Code | HTTP | When |
|---|---|---|
| `VALIDATION` | 400 | Body/query invalid; `fields` maps field → reason code (`REQUIRED`, `INVALID_FORMAT`, `INVALID_DATE`, `TOO_BIG`, `MORE_THAN_MAX`, …) |
| `UNAUTHENTICATED`, `SESSION_EXPIRED` | 401 | No/invalid token; expired or revoked session |
| `INVALID_CREDENTIALS` | 401 | Wrong login or password (same answer for unknown users) |
| `ACCOUNT_INACTIVE` | 403 | Deactivated user |
| `SHARED_ACCOUNT` | 403 | The person also works in a school you do not manage |
| `ACCOUNT_LOCKED`, `RATE_LIMITED` | 429 | Too many attempts |
| `FORBIDDEN`, `NO_SCHOOL` | 403 | Role not allowed / not assigned to this class / no school, or only as `support` |
| `NOT_FOUND` | 404 | Missing or another school's record |
| `ROLL_TAKEN` | 409 | Another child of the class has this roll number (`params.name`) |
| `DUPLICATE`, `GR_DUPLICATE`, `IN_USE`, `YEAR_OVERLAP`, `YEAR_HAS_DATA`, `YEAR_DATES_IN_USE`, `TOPIC_HAS_COMPLETION`, `NO_ACTIVE_YEAR`, `LAST_SCHOOL` | 409 | Conflicts |
| `BOOK_INCOMPLETE` | 409 | The book cannot be shown yet: `params.missing` are the numbers of the missing pages |
| `YEAR_CLOSED`, `ATTENDANCE_LOCKED` | 423 | Read-only year / date older than the edit window |
| `DATE_IN_FUTURE`, `DATE_OUTSIDE_YEAR`, `ROLLOVER_INVALID`, `WRONG_PASSWORD`, `FILE_TYPE` | 400 | |
| `GRADE_CIRCLE` | 400 | “After this comes” would lead back to the same level |
| `TOO_MANY_ROWS`, `IMPORT_HEADINGS` | 400 | Import file with more than 2,000 children / without the headings of the template (`params.missing`) |
| `FILE_TOO_LARGE` | 413 | Photo or page > 8 MB, sheet > 5 MB |
| `UNAVAILABLE` | 503 | The database is restarting or unreachable; try again after `Retry-After` seconds |
| `INTERNAL` | 500 | Logged with the request id |

## Roles

`owner` (trust), `admin` (principal), `clerk` (office), `teacher`, and `support`: staff who do not teach. They stand in the list of staff, have no
permission, and nobody logs in as `support`: somebody who is only that in all their schools gets `403 NO_SCHOOL`, and for others the
school in which they are `support` is not among their schools. The full matrix is in
[`src/config/permissions.js`](../src/config/permissions.js); it is the **standard**, which a trust can change, and it can add roles of its own (`/roles`). `GET /me`
says for every school what the person may do (`permissions`) and how the role is called (`roleName`, `roleNames` in other languages; null for a built-in one). Teachers additionally write only to classes/subjects
assigned to them; owners and admins bypass assignment checks.

## Endpoints

"Any" = any logged-in member of the school.

### Auth & profile
| Method | Path | Who | Notes |
|---|---|---|---|
| POST | `/auth/login` | public | `{ identifier (mobile, email or login name), password }` → tokens + profile. `+91 98765 43210`, `09876543210` and `9876543210` are the same number |
| POST | `/auth/refresh` | public | `{ refreshToken }` → new pair; old token revoked. The same token may be sent again for 60 s (the answer got lost on a bad connection); after that a replay revokes all sessions. Tokens ended by logout or a password change never work again |
| POST | `/auth/logout` | public | `{ refreshToken }` |
| GET / PATCH | `/me` | any | name, `preferredLanguage` (`en`/`hi`/`mr`/`gu`), `look` (own colours or `null`, see School) |
| POST | `/me/password` | any | `{ currentPassword, newPassword }`; `currentPassword` is not needed while the password is a temporary one (`mustChangePassword`); returns a fresh token pair; other sessions end |
| POST | `/me/photo` | any | multipart `photo` |
| PUT | `/me/default-school` | any | |

### Organization & school
| Method | Path | Who |
|---|---|---|
| GET | `/organization`, `/school`, `/schools` | any |
| PATCH | `/organization`; GET `/organization/summary`; POST `/schools`; PATCH `/schools/:id` (`status: archived` closes it); POST `/schools/:id/restore` | owner |
| PATCH | `/school`; POST `/school/logo` | owner, admin |

An owner cannot archive the last open school they work in (`409 LAST_SCHOOL`).

`PATCH /school` accepts `look`, the colours of the web app for everyone in the school: `{ color: '#0B4A8F', tone: 'soft' |
'clear' | 'bright', strong: boolean }`. All three belong together; the web app works out every shade from them. `PATCH /me`
accepts the same `look` for the person alone (`null`: the school's). `/me` returns both, so the app opens in the right colours.

### Staff & assignments
| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/users` | any | `role`, `status`, `q` (name; for those who manage staff also mobile, email and login name). Paged when `page` is sent, else everybody. Teachers get names only |
| GET | `/users/:id` | any | one member of this school; teachers get the name only |
| POST | `/users` | owner, admin | `role` or `staffRoleId` (a role of the trust), `name` and at least one of `phone`, `email`, `username` (login name: 3–40 of `a-z 0-9 . _ -` with a letter; lower case), which `support` does not need. Returns `tempPassword` once (null when an existing trust user is linked, and for `support`). A login name that is taken links only somebody with the same name, else `DUPLICATE`. Repeated with the same `Idempotency-Key`: a new `tempPassword` while the first login is still to come |
| PATCH | `/users/:id` | owner, admin | only owners change somebody who is an owner in any school of the trust; nobody changes their own role; mobile, email and login name cannot all be empty, except for `support`. Somebody who becomes `support` is logged out; somebody who was `support` gets a first password with `/reset-password` |
| POST | `/users/:id/reset-password`, `/activate`, `/deactivate` | owner, admin | owners: only by an owner; someone who also works in another school: only by an owner or an admin of all their schools (`403 SHARED_ACCOUNT`). The same rule protects email, phone and login name in `PATCH`. No password for somebody who is only `support` (`403 NO_SCHOOL`) |
| GET | `/roles` | those who manage staff | `{ roles [{ id, role, name, scope, permissions, standard?, people, mayGive }], offered }`: the built-in roles (`id` null) and those of the trust. `scope`: `classes` (own classes), `school`, or `trust` (everything in all schools: an owner under another name, e.g. Project Head); `nameTranslations`: `{ mr, hi, gu, en }`, shown instead of `name` in that language; `offered`: what a role of each scope can get |
| PUT | `/roles/:role` | owner | `{ permissions }` of `admin`, `clerk` or `teacher`, for all schools of the trust. The owner always has everything |
| POST / PATCH | `/roles`, `/roles/:id` | owner | `{ name, nameTranslations, scope, permissions }`: a role of the trust. POST takes an `Idempotency-Key` |
| POST | `/roles/translate` | owner | `{ name, language }` → `{ mr, hi, gu }`: suggestions for the other languages, to be read before they are saved. Usual titles from a list, others from Google (with `GOOGLE_TRANSLATE_KEY`, else its free address without a key), then MyMemory. What nobody could translate is missing |
| DELETE | `/roles/:id` | owner | `409 IN_USE` while somebody has it |
| GET | `/users/:id/activity` | owner, admin | paged |
| GET | `/assignments` | any | `userId`, `classSectionId` |
| POST / DELETE | `/assignments`, `/assignments/:id` | owner, admin | one class teacher per class (a new one replaces the old); a subject teacher needs `subjectId`; not for `support`; closed years are refused |

### Staff attendance (attendance machine)
All of them need the right `staff.attendance` (owner, admin).

| Method | Path | Notes |
|---|---|---|
| GET | `/staff-attendance` | `month`, or `from` and `to` (366 days at most), `userId` (one person), `format=xlsx`. `{ today, days [{ date, off, holiday, known }], staff [{ userId, name, linked, since, days, totals { came, absent, minutes } }] }`. `days[date]` is `{ in, out, between [], minutes }`, or `{ absent: true }` when the school was open, somebody used the machine that day (`known`) and the person had used it before. Punches less than two minutes after another count once. Times are those of the machine's clock |
| GET | `/staff-attendance/machines` | the machines with `connected` (called in the last 3 minutes), `lastSeenAt`, `lastPunchAt`, `fetching`, `clockAhead`, `problem`; `meta`: `since` (first punch of the school), `open` (people nobody has linked) |
| POST | `/staff-attendance/machines` | `{ name, serial }`; `409 MACHINE_TAKEN` when a school has it. One that was removed from this school comes back with its people |
| PATCH / DELETE | `/staff-attendance/machines/:id` | `name`, `serial`, `fetchAll: true` (ask it for everything again). After DELETE it is refused; its attendance stays |
| GET | `/staff-attendance/people` | `show`: `open`, `linked`, `ignored` or `all`; paged. Everybody the machines know, with `suggestion`: the one of the staff with the same name |
| PUT | `/staff-attendance/people` | `{ links: [{ id, userId, ignored }] }`: who that is; `userId: null` nobody yet, with `ignored: true` nobody of the staff |

**`/iclock/…`** (not under `/api/v1`, plain text, no login) is where the machines call, in ZKTeco's ADMS words: `GET cdata` (how shall I work?), `GET getrequest` (is there
a question?), `POST cdata?table=ATTLOG` (punches), `POST cdata?table=OPERLOG` (people), `POST devicecmd`. `SN` is the serial number; one that no school has added gets 404. A POST with the headers `request_code` and `dev_id`, whatever its path, is from a machine that speaks FKWeb.

### Structure
| Method | Path | Who |
|---|---|---|
| GET | `/grades`, `/sections`, `/activities`, `/activities/:id/members` | any |
| POST, PATCH, DELETE | `/grades…`, `PUT /grades/order`, `/sections…`, `/subjects…`, `/activities…`, `PUT /activities/:id/members` | owner, admin |
| POST | `/sections/:id/roll-numbers` | teacher (own class), clerk, admin, owner | `{ order: name|girls|boys, anew: false }`: numbers after the last one for children without one, or with `anew` everybody from 1. Returns `{ count }` |

Names of levels, classes (per year) and subjects (per class) are unique, `std 1` and `Std 1` being the same (`409 DUPLICATE`). A new class
or subject takes the last `sortOrder` of its level or class.

### Books
| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/books` | any | the books of this school and those of all schools of the trust; `sectionId`: only those for the level of that class. Books that are not ready are seen only by those who may change them |
| GET | `/books/:id` | any | one of them |
| GET | `/books/:id/pages/:n?size=s\|m\|l` | any | the picture (WebP) of page `n`, from 1: 240, 900 (default) or 1600 px wide, never enlarged. `Cache-Control: private, no-store`: the app keeps its own, locked copies |
| POST | `/books` | admin, owner | `{ title, pageCount (1–500), levels?, forAll?, contents?, frontPages? }` → 201, not ready. `forAll` (all schools of the trust), and every change of such a book: owner |
| PUT | `/books/:id/pages/:n` | admin, owner | multipart `page` (JPEG, PNG or WebP) → 204; the server makes the three sizes. The pages may come in any order, several at once, and again |
| PATCH | `/books/:id` | admin, owner | `title`, `levels`, `forAll`, `contents`, `frontPages`, `ready`. `ready: true` shows it to everybody, `409 BOOK_INCOMPLETE` while pages are missing |
| DELETE | `/books/:id` | admin, owner | → 204, with its pages |

A book is `{ id, title, levels, forAll, pageCount, ratio, bytes: { s, m, l }, contents, frontPages, ready, mayEdit, missing? }`. `levels` are names of
class levels (`Std 5`; none: every class), so that one book is for that level in every school. `ratio` is height ÷ width, `bytes` how much
all pages weigh in each size, `missing` the pages that an unfinished book still needs.

`contents` leads from the plan to the page: up to 1,000 times `{ page, title, month? (1–12), subjects?, topics? }`, returned in the order of the
pages. `topics` are the texts of topics of the syllabus that begin there (60 at most), `subjects` the names of the subjects for which that is so
(30 at most; none: any). `page` is the number of the picture, like everywhere here; `frontPages` says how many pictures come before the page on
which the book itself prints 1. The web app finds the page for a topic by itself. `BEYOND_LAST_PAGE` in `fields`: a page that the book does not have.

### Academic years
| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/academic-years` | any | with section and student counts; `canDiscard`: a prepared year that `DELETE` would still take back |
| POST / PATCH | `/academic-years[/:id]` | owner, admin | the dates decide which year is `active` (see architecture.md): nothing switches it. Children move with a changed first or last day; `409 YEAR_DATES_IN_USE` (`params.from`, `params.to`) when attendance lies outside the new dates |
| DELETE | `/academic-years/:id` | owner, admin | discards a prepared year with its classes, subjects and syllabus; the children are back where the wizard found them. `409 YEAR_HAS_DATA` once it has begun or a child was admitted into it |
| POST | `/academic-years/:id/unlock`, `/lock` | owner, admin | unlock a closed year with `{ minutes 5–240, reason }`; close it again before the time is over |
| GET | `/academic-years/:id/unplaced` | owner, admin | children at the school without a class in this year: `sections` and `promotions` as in the preview, each with `targetKey` (suggested class, null when it is not clear) and `stayKey` (class for staying another year) |
| POST | `/academic-years/rollover/preview` | owner, admin | plan only, no writes |
| POST | `/academic-years/rollover` | owner, admin | `{ idempotencyKey, plan }`, single transaction; `summary.activated` says whether the new year began at once |
| POST | `/academic-years/:id/promotions` | owner, admin | `{ items: [{ enrollmentId, action, targetSectionId?, reason? }] }` for children of `/unplaced`; children who left are skipped, `processed` counts the others |

### Students
| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/students` | any | `sectionId`, `q` (words of the name in any order, GR prefix or part of a guardian's phone however it is written), `status` (`active`, `left`, `graduated`, `all`), `allYears`, `sort` (`class` like the register: level, class, roll number; `name`; `gr`) and `dir` (`asc`, `desc`); paged. Lean rows: `id, name, grNumber, status, gender, guardianName, thumbUrl, todayStatus, enrollment { id, academicYearId, classSectionId, sectionName, rollNumber, status }`. Ordered by `class`, with `allYears=true` (each child once with their latest class) by `name` |
| POST | `/students` | teacher (own class), clerk (any class), admin, owner | GR auto if empty; `guardianRelation` is one of `father`, `mother`, `grandfather`, `grandmother`, `uncle`, `aunt`, `sibling`, `other`. Refused: a roll number somebody in the class has, a birth date in the future or more than 30 years ago, an admission before birth or more than a year ahead |
| GET | `/students/possible-duplicates?name&guardianPhone` | teacher, clerk, admin, owner | ≤ 5 children of this school with a name that sounds the same (`utils/names.js`: Deepak = Dipak, "Sonu" = "Sonu Pawar"; a shared surname alone is not enough) or the same guardian phone, incl. those who left; for "Is this the same child?" |
| GET | `/students/:id/documents` | any | the papers of a child: `{ id, type, title, kind, name, createdAt, author, canOpen, canDelete }`, without links; `meta.most` |
| POST | `/students/:id/documents` | `students.write` (teachers: own classes) | multipart `type`, `title` (for `other`), `file`: a photo or a PDF, up to 8 MB, at most 30 for a child |
| GET | `/documents/:id` | `students.write` or `students.aadhaar` (teachers: own classes); an Aadhaar card: `students.aadhaar` | `{ kind, name, url }`, a link that expires. Audited |
| DELETE | `/documents/:id` | `students.write`; teachers only what they added | |
| GET | `/students/:id/aadhaar` | `students.aadhaar` (teachers: own classes) | `{ aadhaar }`, all 12 digits; 404 without one, 409 `AADHAAR_UNREADABLE` after a change of the key. Audited, never cached. Elsewhere a child has `aadhaarLast4` and `hasAadhaar`. Written as `aadhaar` in `POST`/`PATCH /students` and the import (null removes it); 409 `AADHAAR_TAKEN` when another child of the school has it |
| GET | `/students/:id`, `/students/:id/history` | any | history: one row per year, newest first, with `yearStatus` and `yearStart` (a child admitted for next year has a row of a `planned` year) |
| GET | `/students/:id/attendance?month=YYYY-MM` | any | every day of the month: `status`, `remark`, `sectionId` (where it was marked), `holiday`, `off` (holiday or weekly off); totals (`late` is part of `present`) and % |
| PATCH | `/students/:id` | as POST | a child who changes the class loses a roll number that is taken there |
| POST | `/students/:id/photo` | as POST | multipart `photo`; stores a 1024 px photo and a 160 px thumbnail |
| POST | `/students/:id/leave` | clerk, admin, owner | `{ date (not in the future, not before birth or admission), reason, note?, toSchool? }`; ends the child's class in every open year |
| POST | `/students/:id/readmit` | clerk, admin, owner | `{ classSectionId }`; a place in a later year that leaving had ended comes back |
| GET | `/students-import/template`; POST `/students-import/preview` (multipart `file`), `/students-import` | clerk, admin, owner | up to 2,000 rows. The preview marks children already in the class (`already: true`, `errors.name: ALREADY_THERE`), so a corrected file can be sent whole again. `KNOWN_CHILD` (left the school, or in another class: same name and the same birth date or phone) and `TWICE_IN_FILE` are not importable: children cannot be deleted. It reports every problem the import would refuse, with the row number of the sheet |
| GET | `/students-export` | any (web app shows it to office roles) | Excel; `sectionId`, `q` and `status` as in `/students` (default `all`) |

### Attendance & holidays
| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/attendance/sections/:sectionId/:date` | any | sheet + `editable` / `lockReason` (`VIEW_ONLY` office, `OTHER_CLASS` a teacher of other classes, else an error code) |
| PUT | `/attendance/sections/:sectionId/:date` | teacher (own class), admin, owner | `{ rows: [{studentId, status P/A/L/LATE, remark?}], clientMarkedAt? }`; newest mark wins. Send `clientMarkedAt` only for a sheet that waited offline. Marks of children who left the class meanwhile are dropped, the rest is saved |
| GET | `/attendance/today` | any | per-class status (`present`, `absent`, `leave`, `strength`, `submittedAt`, `teacherName` of the class teacher, `missed`: earlier school days without attendance that can still be filled in) + absentees with class and picture |
| GET | `/attendance/calendar?sectionId&month=YYYY-MM` | any | every day of a class's month: `state` (`taken` with `present`/`absent`/`leave`, `missing`, `today`, `future`, `off`, `none` before the class first took attendance, `outside` the year) and `holiday` |
| GET | `/attendance/register` | any | `month=YYYY-MM`, or `from` and `to` (dates, at most 366 days); `sectionId`; `format=json|xlsx`. One class: `{ section, month, from, to, days [{ date, off, holiday }], students [{ …, statuses { date: P|A|L|LATE }, totals { present, absent, leave, late, percent } }], dayTotals }`. Without `sectionId`: `{ sections [{ id, name, children, days, present, late, absent, leave, percent }] }` of the year; its Excel file holds the whole school (with a sheet per class up to 31 days) |
| GET | `/holidays?from&to` | any | `type`: `holiday` (no school) or `exam` / `event` (a normal school day that is shown in the calendar) |
| POST | `/holidays` | owner, admin | `{ date, endDate?, name, type }` (`423 YEAR_CLOSED` for a day of a closed year); a range of up to 120 days, days already in the calendar are skipped, `meta.created` says how many were added, `meta.attendanceTaken` how many classes already had attendance on them (it stays but does not count) |
| DELETE | `/holidays/:id`, `/holidays?ids=1,2,3` | owner, admin | |

### Diary, syllabus, marks, health, dashboard
| Method | Path | Who |
|---|---|---|
| PUT | `/diary/students/:id/:date`, `/diary/sections/:id/:date` (multipart `note`, `subjectIds`, `photo?`, `removePhoto?`) | teacher (own class), admin, owner |
| GET | `/diary/students/:id` (paged), `/diary/sections/:id?from&to` | any |
| DELETE | `/diary/entries/:kind/:id` | author, admin, owner |
| GET | `/syllabus/plan?month&sectionId` | any | One month of the plan. `{ month, months, subjects }`: `months` is the year at a glance, 12 × `{ month, total, done, late, when: past|now|later }` from the first month of the school year; `subjects` have their `topics` with who taught them and when. Without `sectionId` the subjects the person teaches. `mine`: this person may tick |
| GET | `/syllabus/progress?month` | any | One line per class and subject: `monthTotal`, `monthDone`, `percent` (of the month), `late`, `total`, `done` (of the year), `children`; `meta.months` is the year at a glance of the school |
| GET | `/syllabus/subjects/:id` | any | The plan of a subject for the whole year; `others` are the same subject in other classes, `same` when their plan is the same |
| PUT | `/syllabus/subjects/:id` | owner, admin | `{ topics: [{ id?, month, content }], alsoFor: [subjectId] }`: the whole plan in its order. Ids keep their ticks; a taught topic that is missing is refused (`TOPIC_HAS_COMPLETION`). `alsoFor`: the same plan for these subjects, where what is taught stays taught |
| POST | `/syllabus/taught`, `/syllabus/not-taught` | teacher (own subjects), admin, owner | `{ topicIds, date?, teacherId? }` → `{ count }`. Several topics or classes in one go. A teacher takes back only own ticks. **Teachers must send `photoIds`** (one to three, from `/syllabus/photos`; `400 PHOTOS_NEEDED`), for one activity at a time: the same topic in one or several classes. `note`: what the children did. Owner and principal may leave the photos out. Each activity becomes one work |
| POST | `/syllabus/photos` | who may tick topics | multipart `photo`; `{ id, url, thumbUrl }`. Uploaded before the tick; what nobody uses is deleted after a day |
| DELETE | `/syllabus/photos/:id` | whoever uploaded it | also one of a work, which keeps at least one |
| GET / PATCH | `/syllabus/works/:id` | all / the teacher of it, owner, principal | what was done, with its photos; PATCH `{ note, photoIds }` adds up to three. Never says anything about a rating |
| GET | `/my-work` | any | what I marked as taught: `month`, or `from` and `to`; paged |
| GET | `/teacher-work` | `work.review` | one line per teacher for that time: `activities`, `photos`, `withoutPhotos`, `toReview`, `rating`, `planned`, `done`; `format=xlsx` |
| GET | `/teacher-work/:userId` | `work.review` | the report of a teacher: `teacher`, `totals` (with the days from the attendance machine), `reviews` by month, `works` with photos, rating and remark, also those taken back after a review (`withdrawn`); `format=xlsx` |
| PUT | `/teacher-work/works/:id` | `work.review` | `{ rating (1–5 or null), remark }` of one activity |
| GET | `/teacher-work/points` | `work.review` | the points of the monthly review, in order: `[{ key, name, removed }]`. `name` null: one of the seven that are there from the start, named by the web app |
| PUT | `/teacher-work/points` | owner | `{ points: [{ key, name }] }`, the whole list in order (1–20); without `key` it is new, what is left out is removed. For all schools of the trust |
| PUT | `/teacher-work/:userId/months/:month` | `work.review` | what the school thinks of a month: `{ points: { syllabus: { rating, remark }, … }, remark }` by the keys of the points. Only what is sent changes. The answer's `rating` is the average of the points (one given for the month as a whole counts when no point has stars) |
| GET / PUT | `/marks?subjectId&term` / `/marks` | any / teacher (own subject), admin, owner |
| GET | `/results` | any | `term` (`S1`, `S2`, `ANNUAL`, or `YEAR` for all together; without it the latest one with a result), `sectionId`, `format=json|xlsx`. One class: `{ section, term, subjects [{ id, name, teacher, missing }], students [{ …, results { subjectId: { grade, marks, maxMarks } }, total { marks, maxMarks, percent }, missing, attendance }] }`. Without `sectionId`: `{ term, sections [{ id, name, children, subjects, percent, missing [{ name, teacher, children }] }] }` |
| GET | `/report-cards` | any | `sectionId`, `term`: `{ school, year, term, cards [{ student, section, rollNumber, subjects, total, attendance }] }` in the order of the roll numbers; with `YEAR` also `terms`, and `terms` in every subject |
| GET | `/report-cards/:studentId` | any | The same for one child in the year of `X-Academic-Year`; `term` as above |
| GET | `/report-forms` | any | `sectionId`: `{ section, form, children [{ enrollmentId, studentId, name, rollNumber, thumbUrl, answers }] }`. `form` is the printed card of the school that the class has: `jkg` (Nursery, Junior KG), `kg` (Senior KG), `low` (Std 1–4), `mid` (Std 5–7), `high` (Std 8–10) or `null`; `GET /sections` says it as `reportForm` |
| PUT | `/report-forms` | owner, admin, teacher of the class | `{ enrollmentId, answers: { "<place>": value or null } }`. Only the places that are sent change. Places: `3.2.1` (section, line, term 1–4) with `A`, `B`, `C`; `nature.1.1` with `Y`; `care.1.1`, `home.1.1`, `remark.1`; `meet.1.topic`, `meet.1.who`, `about.1`, `skills` (`src/modules/marks/forms.js`) |

`/report-cards` of a class with such a card also has `form`, and per child `photoUrl`, `answers` and `months` (`{ "7": { present, absent, weight, height } }`, by calendar month).
| GET / POST | `/students/:id/health` | any / teacher, clerk, admin, owner |
| DELETE | `/health/:id` | author, admin, owner | with its files |
| POST | `/health/:id/files` | author, admin, owner | multipart `file`: a photo or a PDF, up to 8 MB, at most 6 for a check-up. `{ id, kind, name, url, thumbUrl }`; the same stand as `files` in `GET /students/:id/health`. A check-up without anything written is sent with `withFiles: true` |
| DELETE | `/health/files/:id` | author, admin, owner | |
| GET | `/health/follow-ups` (paged; class and picture, longest waiting first) | any |
| GET | `/search` | any | `q` (1–100 letters). Up to 6 of each kind, best first: `{ students [{ id, name, grNumber, status, sectionName, thumbUrl }], staff, sections, subjects, topics, holidays, activities, years }`. Every word must begin a word of the name (children also by GR number or a guardian's phone); names of subjects in all languages. `staff` and `years` only for those who manage them, `activities` for the office. Phone numbers are never in the answer |
| GET | `/dashboard` | any (web app: office roles) — counts, today, trend, at-risk (< 75%), `consecutiveAbsences` (latest 3+ marked days absent), syllabus, birthdays, `counts.healthFollowUps`, `counts.withoutClass` (see `/academic-years/:id/unplaced`), `counts.withoutTeacher` and `counts.withoutSubjects` (classes) |
| GET | `/today` | any (teacher home; `missed` per class as in `/attendance/today`) |
| GET | `/audit?userId&areas&page&pageSize` | owner, admin — `summary` holds names only; dates, counts, reasons and roles are in `after`, for the app to say in the reader's language. `areas` is a comma list of action prefixes (`attendance`, `student`, `syllabus`, `marks`, `diary`, `health`, `user`, `assignment`, `year`, `school`, `organization`, `section`, `subject`, `grade`, `activity`, `holiday`, `book`) |

### Files

`GET /files/<key>?e=<expiry>&s=<signature>` — only when S3 is not configured. Links come from the API (`photoUrl`,
`thumbUrl`, `logoUrl`) and expire after 2–3 hours. `thumbUrl` (student and staff lists, attendance sheet, `/auth/me`)
is a 160 × 160 JPEG for avatars; use `photoUrl` only where the photo is shown large.

`GET /health` — `{ status: "ok", version }` or `503` when the database is unreachable
(for load balancers/uptime checks).

## Names of children in other languages

A child has `name`, as it was entered, and `nameTranslations` (`{ mr, hi, gu, en }`, in `POST`/`PATCH /students`). `GET /students/:id` gives both. Everywhere else
`name` is the one in the language of `Accept-Language` (`en`, `hi`, `mr`, `gu`), or the entered one. Search finds a child by any of them.
A changed `grNumber` needs `students.gr`; one that another child has is refused with `GR_DUPLICATE` and `params: { gr, name }`.

## Comments on the printed card

`PUT /report-forms` also takes a few words beside a grade, under the place of the grade with `.note`: `3.2.1.note`, `care.1.2.note`, `home.1.2.note` (60 letters), `remark.2.note` (120).
