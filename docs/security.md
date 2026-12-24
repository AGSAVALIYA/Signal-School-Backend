# Security & privacy

The app holds data about **minors from vulnerable families**: names, photos, addresses, guardians' phones, health notes.
The rule is simple: only the school that admitted a child can see that child, and only staff of that school, each with the
least access their job needs.

## Threat model (what we defend against)

| Threat                                 | Example                                                                            | Controls                                                                                                                                                                                                                                                                |
| -------------------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Another school/trust reading data      | Admin of trust B guesses student ids of trust A                                    | Every query filtered by `school_id`; other schools' ids return 404; automated **scope-matrix test** hits every route with another trust's token                                                                                                                         |
| A teacher acting beyond their class    | Teacher edits attendance of a class they don't teach                               | Role matrix + `assertSectionWrite` on every write; tests                                                                                                                                                                                                                |
| Stolen phone / shared phone            | Next user opens the app                                                            | 15-min access tokens; logout revokes the refresh token and clears the user's offline queue and cached API data; cached answers and waiting attendance are kept apart per user, school and year; admins deactivate users (sessions end within 5 s)                       |
| Stolen refresh token                   | Copied from a phone backup                                                         | Tokens stored only as SHA-256 hashes; rotation on every use; a rotated token works again only for 60 s (the answer got lost on a flaky network), later replays **revoke all sessions** of that user. Tokens ended by logout, a password change or a reset get no grace  |
| Password guessing                      | Script tries passwords                                                             | Login rate limit (20 failed logins / 15 min / IP, so a school behind one address can still log in), account lock after 10 failures (15 min), scrypt hashes (32 MiB, Node core; older bcrypt hashes upgraded at login), same answer and similar timing for unknown users |
| Taking over a stronger account         | A principal resets an owner's password and logs in as the owner                    | Only owners change, reset or deactivate somebody who is an owner in any school of the trust; nobody changes their own role; tests                                                                                                                                       |
| Entering another school                | A principal adds a person of another school to their own and resets their password | Email, phone, password and status of someone who works in several schools: only an owner, or an admin of all those schools; tests                                                                                                                                       |
| First-login link read by somebody else | The message with the link is forwarded                                             | The link holds the temporary password and nothing more: it works only until the person has chosen their own password, and a reset makes a new one. It stands after the `#`, so it never reaches a server or its log, and the app removes it from the address at once    |
| Forged tokens                          | `alg: none`, other secret                                                          | JWT verified with HS256 only; secret ≥ 32 chars enforced in production; example secret refused                                                                                                                                                                          |
| Public photo links                     | Photo URL shared or guessed                                                        | S3 bucket private with 2-hour signed URLs; local storage serves files only with HMAC-signed, expiring links; random UUID keys                                                                                                                                           |
| Malicious uploads                      | Script disguised as JPEG; decompression bomb                                       | Type allow-list, size limits (8 MB photo, 5 MB sheet), every image decoded and re-encoded by sharp (EXIF/GPS stripped, ≤ 40 MP), invalid images → `FILE_TYPE`                                                                                                           |
| Injection                              | SQL in search box; formula in Excel                                                | Parameterised queries only (Sequelize replacements); zod strips unknown fields (no mass assignment); Excel cells written as text values                                                                                                                                 |
| XSS                                    | Note containing `<script>`                                                         | React escapes all text; no `dangerouslySetInnerHTML`; recommended CSP in [deployment](deployment.md)                                                                                                                                                                    |
| Abuse / DoS                            | Flood of requests                                                                  | 1 MB JSON limit (5 MB for the student import), per-IP rate limit (600/min), list page size ≤ 100, import ≤ 2000 rows                                                                                                                                                    |
| Children's data or tokens in logs      | Somebody reads the server log                                                      | Request lines hold method, path, names of query fields, status, time and IP only: no headers, search words, photo-link signatures or SQL values (`src/utils/logger.js`, tested)                                                                                         |
| Log injection                          | Crafted `X-Request-Id`                                                             | Accepted only if `[\w.-]{1,64}`, else replaced                                                                                                                                                                                                                          |
| Insider mistakes                       | Clerk deletes a year with data                                                     | Children are never hard-deleted; years with data cannot be deleted; closed years read-only; a year that has begun, or into which children were admitted, cannot be discarded; **audit log** of every change (2 years)                                                   |

## Privacy choices

- **Aadhaar:** only the last 4 digits are stored. No PAN or bank data for children.
- **Photo consent** flag per child. Photos are compressed and stripped of location data.
- **Teachers** see colleagues' names only, not their phones/emails or login history.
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
- [ ] `NODE_ENV=production`, a random `JWT_SECRET` of 32+ characters (`openssl rand -base64 48`), kept outside git.
- [ ] `CORS_ORIGINS` set to the web app's exact origin(s).
- [ ] Database user without superuser rights; `DATABASE_SSL=true` when the DB is remote.
- [ ] S3 bucket with **Block all public access**, or a persistent `UPLOAD_DIR` included in backups.
- [ ] Daily encrypted backups of Postgres and uploads; a restore tested every term.
- [ ] Owner accounts limited to trustees; admins reviewed each academic year (deactivate staff who left).
- [ ] Security headers / CSP from [deployment](deployment.md) on the web app (the Docker web image sets them).
- [ ] Redis, when used, reachable only from the API (the compose file publishes no port). Cached responses contain
      children's names and guardians' phones for up to `CACHE_TTL` seconds; Redis keeps them in memory only (no
      persistence), so nothing reaches its disk.
- [ ] Docker: `.env.stack` readable only by the admin (created with mode 600); never commit it.

## Reporting a problem

Email the maintainer (see repository owner) with steps to reproduce. Please do not open public issues containing
children's data.
