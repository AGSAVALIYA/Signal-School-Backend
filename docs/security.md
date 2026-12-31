# Security & privacy

The app holds data about **minors from vulnerable families**: names, photos, addresses, guardians' phones, health notes.
The rule is simple: only the school that admitted a child can see that child, and only staff of that school, each with the
least access their job needs.

## Threat model (what we defend against)

| Threat | Example | Controls |
|---|---|---|
| Another school/trust reading data | Admin of trust B guesses student ids of trust A | Every query filtered by `school_id`; other schools' ids return 404; automated **scope-matrix test** hits every route with another trust's token |
| A teacher acting beyond their class | Teacher edits attendance of a class they don't teach | Role matrix + `assertSectionWrite` on every write; tests |
| Somebody who manages staff making themselves principal | They give a stronger role, or reset the password of a principal and log in as them | `mayManage` (`config/permissions.js`): nobody gives a role, or changes the account of somebody, with a right to run the school that they do not have; nobody changes their own role; roles are changed only by owners; `roles.test.js` |
| Stolen phone / shared phone | Next user opens the app | 15-min access tokens; logout revokes the refresh token and clears the user's offline queue and cached API data; cached answers and waiting attendance are kept apart per user, school and year; admins deactivate users (sessions end within 5 s) |
| Stolen refresh token | Copied from a phone backup | Tokens stored only as SHA-256 hashes; rotation on every use; a rotated token works again only for 60 s (the answer got lost on a flaky network), later replays **revoke all sessions** of that user. Tokens ended by logout, a password change or a reset get no grace |
| Password guessing | Script tries passwords | Login rate limit (20 failed logins / 15 min / IP, so a school behind one address can still log in), account lock after 10 failures (15 min), scrypt hashes (32 MiB, Node core; older bcrypt hashes upgraded at login), same answer and similar timing for unknown users |
| Taking over a stronger account | A principal resets an owner's password and logs in as the owner | Only owners change, reset or deactivate somebody who is an owner in any school of the trust; nobody changes their own role; tests |
| Entering another school | A principal adds a person of another school to their own and resets their password | Email, phone, password and status of someone who works in several schools: only an owner, or an admin of all those schools; tests |
| First-login link read by somebody else | The message with the link is forwarded | The link holds the temporary password and nothing more: it works only until the person has chosen their own password, and a reset makes a new one. It stands after the `#`, so it never reaches a server or its log, and the app removes it from the address at once |
| Login names are easier to guess than phone numbers | Somebody tries `rekha` with common passwords | The same limits as for every login; first passwords are random and must be changed. Staff who do not teach have no login at all; tests |
| Books of another trust | Someone counts through book ids | Books are filtered by organization and school, pages are served only to members (404 otherwise); tests |
| Forged tokens | `alg: none`, other secret | JWT verified with HS256 only; secret ≥ 32 chars enforced in production; example secret refused |
| Public photo links | Photo URL shared or guessed | S3 bucket private with 2-hour signed URLs; local storage serves files only with HMAC-signed, expiring links; random UUID keys |
| Malicious uploads | Script disguised as JPEG; decompression bomb | Type allow-list, size limits (8 MB photo or page of a book, 5 MB sheet), every image decoded and re-encoded by sharp (EXIF/GPS stripped, ≤ 40 MP), invalid images → `FILE_TYPE` |
| Injection | SQL in search box; formula in Excel | Parameterised queries only (Sequelize replacements); zod strips unknown fields (no mass assignment); Excel cells written as text values |
| XSS | Note containing `<script>` | React escapes all text; no `dangerouslySetInnerHTML`; recommended CSP in [deployment](deployment.md) |
| Abuse / DoS | Flood of requests | 1 MB JSON limit (5 MB for the student import), per-IP rate limit (600/min; 12,000/min for pages of books, so that keeping a book offline stops nobody), list page size ≤ 100, import ≤ 2000 rows |
| Children's data or tokens in logs | Somebody reads the server log | Request lines hold method, path, names of query fields, status, time and IP only: no headers, search words, photo-link signatures or SQL values (`src/utils/logger.js`, tested) |
| Log injection | Crafted `X-Request-Id` | Accepted only if `[\w.-]{1,64}`, else replaced |
| Insider mistakes | Clerk deletes a year with data | Children are never hard-deleted; years with data cannot be deleted; closed years read-only; a year that has begun, or into which children were admitted, cannot be discarded; **audit log** of every change (2 years) |

## Privacy choices

- **Aadhaar:** the whole number is stored encrypted (AES-256-GCM, key `AADHAAR_KEY` outside the database), because government forms ask for it. The
  database, its backups, lists, Excel files, the audit log and the server log hold no readable number, only the last 4 digits. Whoever has the
  right `students.aadhaar` (owner, principal, office; a trust can change it) sees it one child at a time, and each look is in the audit log. Phones
  do not keep it. The key and the backups belong in different places. No PAN or bank data for children.
- **Photo consent** flag per child. Photos are compressed and stripped of location data.
- **Teachers** see colleagues' names only, not their phones, emails, login names or login history.
- **Health notes** are visible to staff of the child's school only; deletion limited to the author or admins.
- **Families' phone numbers** are on the child's own page only; no list holds them. The app sends no messages and shares no
  numbers with third parties.
- **Retention:** audit log 2 years; refresh tokens deleted 7 days after they expire (maintenance job every 6 hours).
- **Seed script** refuses to run against `NODE_ENV=production` (it wipes the database).

## Dependencies

- `npm audit` must report **0 vulnerabilities** in both repositories (part of `npm run check`).
- Transitive fixes are pinned with `overrides` (e.g. `uuid` ≥ 11.1.1 for Sequelize/ExcelJS).
- Prefer maintained, widely used packages; review the changelog of every major upgrade.
- Renovate/Dependabot (recommended) for weekly update PRs; merge only after `npm run check`.

## Operational checklist (production)

- [ ] HTTPS only (TLS at the reverse proxy), HSTS on.
- [ ] `NODE_ENV=production`, a random `JWT_SECRET` of 32+ characters (`openssl rand -base64 48`), kept outside git. The same for `AADHAAR_KEY`, with a copy in a safe place.
- [ ] `CORS_ORIGINS` set to the web app's exact origin(s).
- [ ] Database user without superuser rights; `DATABASE_SSL=true` when the DB is remote.
- [ ] S3 bucket with **Block all public access**, or a persistent `UPLOAD_DIR` included in backups.
- [ ] Daily encrypted backups of Postgres and uploads; a restore tested every term.
- [ ] Owner accounts limited to trustees; admins reviewed each academic year (deactivate staff who left).
- [ ] Security headers / CSP from [deployment](deployment.md) on the web app (the Docker web image sets them).
- [ ] Docker: `.env.stack` readable only by the admin (created with mode 600); never commit it.

## Reporting a problem

Email the maintainer (see repository owner) with steps to reproduce. Please do not open public issues containing
children's data.

## Books

Pages are painted (canvas), never shown as pictures or files with an address: nothing to save, drag or hold, no printing. They are sent only to
somebody who is logged in, with `no-store`. Copies on a phone are encrypted (AES-GCM) with a key that the browser does not give out. This keeps
people from passing files on; it cannot stop a photo or a screenshot of the screen.

## What the school thinks of a teacher's work

Ratings and remarks are for those with the right `work.review` (owner and principal at first; it cannot be given to roles for the own classes). No answer that a teacher can
get holds them, or says that there is one, and the activity log says only that somebody rated, not what. A test reads everything a teacher can open and looks for them.
Photos of activities show children: they are stored under `work/<school>/`, without location data, and opened through links that expire.

## Papers of children

Documents (Aadhaar card, birth certificate, …) are stored under `documents/<school>/`. Lists hold no links: each paper is opened one by one through a link that
expires, and who opened it is in the audit log. An Aadhaar card opens only for those with `students.aadhaar`, also when a teacher took the photo.

## Services outside

When an owner asks for the name of a role in other languages, that name (at most 60 letters, no person, no school) is sent by the server to Google or
MyMemory, unless it is a usual title that the app knows. The key of Google stays on the server. Names of children never do: the web app writes them in the other
letters itself (`src/shared/utils/transliterate.js` there).

## Attendance machines of the staff

The machines cannot log in: they say their serial number, mostly over plain http. So `/iclock/` only takes from them and tells nothing about anybody, refuses serial
numbers that no school has added, and has the usual limit per address. Whoever knows the serial number of a machine could send false punches; it is shown only to those with
the right `staff.attendance` and should not be passed around. Fingerprints, faces and passwords of the machine are not asked for, and thrown away if it sends them.

## Files of health check-ups

Photos and PDFs of check-ups are the most private files of the app. They are stored under `health/<school>/`, opened only through links that expire (like
photos), and everybody of the school's staff can open them, as they can read the check-up. Photos are re-encoded; a PDF is kept as it is, is accepted only when
its first bytes say that it is one, and is sent with its type and `nosniff`. They are deleted with their check-up.
