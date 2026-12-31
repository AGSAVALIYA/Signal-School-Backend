# Deployment & operations

A small NGO server is enough: 1 vCPU, 1–2 GB RAM. Two ways to run it:

- **Docker (recommended)**: one command starts PostgreSQL, the API and the web app — see [Docker](#docker).
- **By hand**: PostgreSQL 19 (also tested with 16), Node.js 26 (22.22 or newer), a reverse proxy with HTTPS (Caddy or nginx); the web app is static files.

## Environment variables (API)

| Variable | Required | Example / default | Notes |
|---|---|---|---|
| `NODE_ENV` | yes | `production` | Enables production checks |
| `PORT` | | `3000` | |
| `DATABASE_URL` | yes | `postgres://signal:…@db:5432/signal` | Use a non-superuser role |
| `DATABASE_SSL` / `DATABASE_CA` | | `true` / PEM with `\n` | For managed/remote databases |
| `JWT_SECRET` | yes | `openssl rand -base64 48` | ≥ 32 chars in production; changing it logs everyone out |
| `AADHAAR_KEY` | in production | `openssl rand -base64 48` | ≥ 32 chars. Encrypts the Aadhaar numbers of children. **Never change or lose it**: numbers saved with another key cannot be read any more (the last 4 digits can). `scripts/stack.sh` creates it, also at the update of an older server |
| `ACCESS_TOKEN_TTL` | | `15m` | |
| `REFRESH_TOKEN_DAYS` | | `30` | |
| `CORS_ORIGINS` | yes | `https://app.signalschool.org` | Comma-separated exact origins |
| `PUBLIC_API_URL` | when web and API are on different origins and local storage is used | `https://api.signalschool.org` | Makes photo links absolute |
| `S3_BUCKET`, `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | | | Leave `S3_BUCKET` empty to store files on disk |
| `S3_ENDPOINT` | for Cloudflare R2 or another S3-compatible store | `https://<account id>.r2.cloudflarestorage.com` | With R2: `AWS_REGION=auto` and the keys of an R2 API token with read/write on the bucket. The bucket stays private (photos are shown through signed links, pages of books come through the API) |
| `GOOGLE_TRANSLATE_KEY` | no | an API key of Google Cloud Translation | For the names of roles in other languages. Without it free services are asked: `translate.googleapis.com` (Google promises nothing about it and may refuse at times), then `api.mymemory.translated.net`. The server must be able to reach them. Only the name of the role is sent |
| `UPLOAD_DIR` | | `uploads` | Must be persistent and backed up when used |
| `LOG_LEVEL` | | `info` | |
| `LOGIN_RATE_LIMIT` | | `20` | Logins per IP per 15 min. Keep the default in production; raise only for local e2e runs |
| `API_RATE_LIMIT` | | `600` | Requests per IP per minute across the API (pages of books: 20 times as many, counted apart); raise only for load tests |
| `DB_POOL_MAX` | | `10` | Database connections per API instance; keep instances × this below Postgres `max_connections` |
| `CACHE_TTL` | | `60` | Seconds a cached read may live; writes invalidate at once. `0` turns the cache off |
| `RUN_MIGRATIONS` | | `true` | Docker image only: run migrations before starting. Set `false` when several API containers start together |

Web app: `VITE_API_URL` at build time (empty when the API is served under the same origin at `/api`).

## First installation

```bash
# API
git clone …/Signal-School-Backend && cd Signal-School-Backend
cp .env.example .env            # fill in the values above
npm ci --omit=dev
npm run db:migrate
npm run create-owner -- --org "Samarth Bharat Vyaspeeth" --school "Signal Shala, Thane" --name "Principal Name" --phone 98XXXXXXXX
# prints a one-time password; the owner sets their own at first login
node src/server.js              # run under systemd / pm2 / Docker with restart on failure

# Web
git clone …/Signal-School-Frontend && cd Signal-School-Frontend
npm ci && VITE_API_URL= npm run build    # outputs dist/
```

Then, logged in as the owner, follow the dashboard checklist: academic year → class levels → classes and subjects →
staff → students (or Excel import).

## Reverse proxy (nginx example, single origin)

```nginx
server {
  listen 443 ssl http2;
  server_name app.signalschool.org;
  # ssl_certificate …; ssl_certificate_key …;

  client_max_body_size 10m;
  root /srv/signal-web/dist;

  add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
  add_header X-Content-Type-Options nosniff always;
  add_header Referrer-Policy strict-origin-when-cross-origin always;
  add_header Permissions-Policy "camera=(self), geolocation=(), microphone=()" always;
  add_header Content-Security-Policy "default-src 'self'; img-src 'self' data: blob: https://*.amazonaws.com; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'" always;

  location /api/  { proxy_pass http://127.0.0.1:3000; proxy_set_header X-Forwarded-For $remote_addr; proxy_set_header X-Forwarded-Proto $scheme; }
  underscores_in_headers on;   # attendance machines that speak FKWeb have no path in their address
  if ($http_request_code) { rewrite ^ /iclock/fk last; }
  location /files/ { proxy_pass http://127.0.0.1:3000; }
  location /iclock/ { proxy_pass http://127.0.0.1:3000; proxy_set_header X-Forwarded-For $remote_addr; client_max_body_size 20m; }
  location /health { proxy_pass http://127.0.0.1:3000; }

  location = /sw.js { add_header Cache-Control "no-cache"; }
  location /assets/ { add_header Cache-Control "public, max-age=31536000, immutable"; }
  location / { try_files $uri /index.html; add_header Cache-Control "no-cache"; }
}
```

`style-src 'unsafe-inline'` is needed by the component library's runtime styles. The API trusts one proxy hop
(`trust proxy = 1`) so rate limits see the real client IP; keep exactly one proxy in front of it.

### Attendance machine for the staff

The machine calls `http://<address of the app>/iclock/…` on port 80. Most of them cannot do https and do not follow a redirect, so `/iclock/` has to answer over plain http
too: behind Cloudflare, leave **Always Use HTTPS** off (or make an exception for `/iclock/*`) and do not put a login or a bot check in front of it. Check it from anywhere:

```bash
curl -i "http://<address of the app>/iclock/cdata?SN=TEST&options=all"     # right: 404 "Unknown machine". Wrong: 301, or a web page
curl -i -X POST -H "request_code: receive_cmd" -H "dev_id: TEST" "http://<address of the app>/"   # right: 404 "Unknown machine"
sudo sh scripts/stack.sh logs api | grep -i machine                          # a machine that calls with a number nobody has added
sudo sh scripts/stack.sh logs web | grep iclock                              # every call of a machine
```

## Backups & restore

```bash
# nightly (cron), keep 30 days, copy off the server
pg_dump --format=custom --file=/backups/signal-$(date +%F).dump "$DATABASE_URL"
tar czf /backups/uploads-$(date +%F).tgz uploads/      # only when files are stored on disk
# restore
pg_restore --clean --if-exists --dbname="$DATABASE_URL" /backups/signal-2026-10-01.dump
# then restart the API: it remembers answers from the old data for up to a minute
```

With Docker:

```bash
sh scripts/stack.sh backup                              # backups/signal-<date>.dump; old ones are kept until you delete them
sh scripts/stack.sh backup --photos                     # also backups/photos-<date>.tgz
sh scripts/stack.sh restore backups/signal-2026-10-01-203000.dump     # backs up the present database first, then puts the old one back
```

A server in use needs a backup every night, not only before updates. `sudo crontab -e`, with the folder of this repository:

```
30 1 * * *  cd /opt/Signal-School-Backend && sh scripts/stack.sh backup >> backups/log 2>&1
0 2 * * 0   cd /opt/Signal-School-Backend && sh scripts/stack.sh backup --photos >> backups/log 2>&1
```

Copy `backups/` to another place now and then: a broken disk takes both.

Test a restore on a spare database once per term. Encrypt backups that leave the server.

## Upgrades

1. Back up the database.
2. `git pull && npm ci --omit=dev && npm run db:migrate` (migrations are transactional SQL; `npm run db:rollback` reverts
   the last one).
3. Restart the API, then deploy the new web `dist/`. Open tabs show "A new version is available"; old tabs that try to
   load removed code reload themselves once.

With Docker: `sh scripts/stack.sh update` (or `npm run stack -- update`). It backs up the database to `backups/`, pulls the newest
version of both repositories, rebuilds and restarts; migrations run when the API container starts, each as a whole or not at all. When the backup fails, it stops
before it changes anything. Data, photos and logins stay. `demo` and `qa` refuse a database with real accounts, and `load` needs
`--replace` for it.

**From PostgreSQL 16 (stacks started before January 2027).** A newer PostgreSQL cannot read the files of an older one, so version 19 has a
volume of its own and starts empty; the old volume stays as it is. To take real data over, after `sh scripts/stack.sh up`:

```bash
docker run -d --name old-db -v signal-school_db-data:/var/lib/postgresql/data postgres:16-alpine && sleep 5
docker exec old-db pg_dump -U signal --format=custom signal > backups/from-16.dump && docker rm -f old-db
docker compose --env-file .env.stack exec -T db pg_restore -U signal --clean --if-exists -d signal < backups/from-16.dump
docker compose --env-file .env.stack restart api
docker volume rm signal-school_db-data                  # only when everything is there
```

Photos uploaded before thumbnails existed (or imported from the old app): `npm run thumbnails` once
(`npm run stack -- thumbnails` with Docker). Lists show initials until a thumbnail exists.

## Monitoring

- `GET /health` returns 200 with the version, or 503 when the database is unreachable — point an uptime checker at it.
- Logs are JSON (pino) with `requestId`; users can quote the request id shown in error reports.
- Watch for repeated `401 SESSION_EXPIRED` from one user after a refresh-token reuse (possible stolen token): reset their
  password.

## Docker

`docker-compose.yml` in this repository runs everything on one machine (Docker 25 or newer):

| Service | Image | Notes |
|---|---|---|
| `db` | `postgres:19-alpine` | Data in the `db-data-19` volume; not published outside Docker |
| `api` | built from `Dockerfile` | Runs migrations, then the API as the `node` user; photos in the `uploads` volume. Read-only filesystem, no Linux capabilities, `no-new-privileges`, `init`. Also on `127.0.0.1:18081` (`API_BIND`, `API_PORT`) for direct use |
| `web` | built from the web app's `Dockerfile` | nginx as the unprivileged `nginx` user on port 8080: the app, `/api` and `/files` proxied to `api`, gzip, security headers. No capabilities. Published on `WEB_PORT` (18080), on `WEB_BIND` (all interfaces; `127.0.0.1` for this machine only); `REAL_IP_HEADER`/`REAL_IP_FROM` for the visitor's IP behind a proxy |

```bash
npm run stack                    # first run: creates .env.stack with random secrets, clones the web app into
                                 # .stack/frontend, builds both images, starts all three and waits until healthy
npm run stack -- owner --org "Samarth Bharat Vyaspeeth" --school "Signal Shala, Thane" --name "Principal" --phone 98XXXXXXXX
npm run stack -- demo            # or: the demo school instead (WIPES the stack's database, unless it has real accounts; ~40 s)
npm run stack -- qa              # or: the demo plus the fixed data of the web app's manual-qa/ pack (WIPES it too)
npm run stack -- load data/school.json --name "Principal" --phone 98XXXXXXXX    # or: your own schools and children from a file, see below
npm run stack -- add data/additions.tar     # later: staff and books for a server in use, see below
npm run stack -- ps | logs | down
npm run stack -- down -v         # also DELETES the database and the photos, for a fresh start (backs up and asks first; .env.stack and backups/ stay)
npm run stack -- update          # later: backup, newest version of API and web app, rebuild, restart
npm run stack -- backup          # only the backup
```

Options (environment variables or lines in `.env.stack`): `FRONTEND_REF` (branch/tag of the web app, default `main`),
`FRONTEND_REPO`, `FRONTEND_DIR` (use your own checkout as it is), `WEB_PORT`, `WEB_BIND`, `WEB_ORIGIN`, `S3_BUCKET`, `S3_ENDPOINT`, `GOOGLE_TRANSLATE_KEY`,
`AWS_REGION` and keys, `LOGIN_RATE_LIMIT`, `LOG_LEVEL`. Keep `.env.stack` private and backed up, in another place than the database backups: without its `AADHAAR_KEY` the Aadhaar numbers in a backup cannot be read. Changing `JWT_SECRET` logs everyone out,
and `POSTGRES_PASSWORD` is fixed once the database volume exists.

### Start with your own data

One file can bring everything a new installation needs: the schools, their class levels, classes, children, and the subjects with their
plan for every month. Keep it in `data/` (git-ignored) and off e-mail and chats: it holds children's names.

```bash
npm run stack -- load data/school.json --check          # says what is in the file, or every mistake in it; changes nothing
npm run stack -- load data/school.json --name "Principal" --phone 98XXXXXXXX
```

The second command makes a backup, **replaces everything in the database** with the file and prints the login of the owner, who can open
all schools of the file. Without `--password` that is a temporary password. Demo data gives way without asking; when the database has
real accounts, it stops unless you add `--replace`. The file is loaded as a whole or not at all. Then add the staff in the app.

```json
{ "format": "signal-school-data/1", "organization": "Your Trust",
  "year": { "start": "06-15", "end": "05-31" },
  "levels": [ { "name": "Std 1", "plan": "low", "translations": { "mr": "इयत्ता 1" } }, { "name": "Std 2", "plan": "low" } ],
  "plans": { "low": [ { "name": "Maths", "months": [ { "month": 6, "topics": ["Counting to 20", "Shapes"] } ] } ] },
  "schools": [ { "name": "Your School", "location": "Thane", "grPrefix": "YS-", "language": "mr",
                 "children": [ { "name": "Asha Example", "class": "Std 1", "age": 7 } ] } ] }
```

- `levels` in order: children move from each to the next, the last one finishes school. `plan` names one of `plans`; levels may share one.
- A class is made for every level that has children, and called like it. More classes, also a second one of a level, are added in the app.
- `month` is 1 to 12, a topic up to 500 characters. `year` is the first and last day of every school year; the one around today is made, or
  the next one during the holidays.
- `age` may be missing. Children get register numbers in the order of the file (`YS-1`, `YS-2` …) and roll numbers by name. They are in
  class from today, so nothing before that counts as missed. Gender, birthday and parents stay empty until somebody fills them in.
- `language` (`en`, `mr`, `hi`, `gu`) is the language in which the school's app opens.

Without Docker: `npm run db:load -- --name "Principal" --phone 98XXXXXXXX < data/school.json` after `npm run db:migrate`, with a backup
made by hand; then restart the API, which remembers old answers for up to a minute.

### Add staff and books to a live server

`add` is for a server in use: it never replaces, changes or deletes anything, and nobody is logged out. Prepare a folder with
`additions.json` and the pages of the books, each page a WebP picture of 1600 px width, and pack it:

```bash
tar cf additions.tar -C additions .                     # additions/additions.json, additions/books/<folder>/1.webp, 2.webp, …
scp additions.tar server:/opt/Signal-School-Backend/data/
# on the server, after `sh scripts/stack.sh update`:
sh scripts/stack.sh add data/additions.tar --check      # says what would be added, or every mistake; changes nothing
sh scripts/stack.sh add data/additions.tar              # backup, adds all of it or nothing, prints the new logins
```

**The first passwords are shown only this once**: keep the list until everybody has logged in (later: Teachers & staff → Reset password).
Keep the file in `data/` (git-ignored); it holds names and phone numbers.

```json
{ "format": "signal-school-additions/1",
  "staff": [ { "name": "Rekha Example", "role": "teacher", "schools": ["Your School"], "username": "rekha.example", "classTeacherOf": ["Std 5"] },
             { "name": "Gopal Example", "role": "support", "schools": "all" } ],
  "books": [ { "title": "Reader, Std 5", "folder": "reader-5", "pages": 42, "levels": ["Std 5"], "frontPages": 1,
               "contents": [ { "page": 3, "title": "The river", "month": 6, "subjects": ["English"], "topics": ["Reading aloud"] } ] } ] }
```

- `role`: `owner`, `admin`, `clerk`, `teacher` or `support` (does not teach and never logs in). All but `support` need a `username` (3–40 of a–z, 0–9,
  `.`, `_`, `-`), a `phone` or an `email` to log in with.
- `childNames`: names of children in other languages, `[ { "name": "Asha Example", "mr": "आशा …", "hi": "…", "gu": "…" } ]`. They go to every child with exactly this
  name, and only where that language is still empty: what somebody wrote in the app stays.
- Somebody with the same login, or with the same name in the organization, is not made again and keeps role, login and password. Only a school of the
  list in which they are not yet is added.
- `classTeacherOf`: classes of the present year by their name, or by their level when it has one class. A class that has a class teacher keeps
  that person.
- Books are for all schools of the organization. `levels`: for which class levels (none: every class). `contents` and `frontPages`: see
  [api.md](api.md#books). A book with a title that is there already is left alone, whatever the file says about it.
- With several organizations on one server, add `"organization": "Your Trust"`.
- The file is unpacked in memory, so there must be room for it; make several files of many books. A changed class teacher shows after a minute at the latest.

Without Docker: make a backup, then `npm run db:add -- <folder> --check` and `npm run db:add -- <folder>`.

**A managed database.** By default the stack runs its own Postgres. To use an outside one, add `EXTERNAL_DATABASE_URL` (and
`EXTERNAL_DATABASE_SSL=true` if it needs TLS) to `.env.stack` (`POSTGRES_PASSWORD` must still have some value), then start
without the local one: `docker compose --env-file .env.stack up -d --build --no-deps api web`. The database user needs to own its database, as migrations create tables.

**Cloudflare Tunnel.** No port needs to be open to the internet. In `.env.stack`:

```
WEB_BIND=127.0.0.1
WEB_ORIGIN=https://app.example.org
REAL_IP_HEADER=CF-Connecting-IP
REAL_IP_FROM=0.0.0.0/0
```

The `REAL_IP_*` lines give rate limits each visitor's own IP instead of the tunnel's. Only use them while
`WEB_BIND=127.0.0.1`, because they trust that header from any sender. Then add the tunnel's public hostnames:

| Hostname | Service |
|---|---|
| `app.example.org` | `http://127.0.0.1:18080` (the app, and the API under `/api`) |
| `api.example.org` (optional) | `http://127.0.0.1:18081` (the API alone, e.g. `/health`) |

The web app needs only the first one. It calls the API on its own domain, so there are no CORS checks and no extra connection.

**HTTPS.** The `web` container speaks plain HTTP. Put Caddy, a host nginx or a Cloudflare Tunnel in front of port 18080,
set `WEB_ORIGIN=https://your.domain` in `.env.stack`, and in `docker/nginx.conf.template` of the web app enable
`set_real_ip_from` for that proxy (so rate limits see each phone's IP, not the proxy's) and the
`Strict-Transport-Security` header. Example `Caddyfile`: `app.signalschool.org { reverse_proxy localhost:18080 }`. With a
proxy or tunnel on the same machine, set `WEB_BIND=127.0.0.1` so the plain-HTTP port is not reachable from outside, and point the proxy
or tunnel at `http://127.0.0.1:18080`.

**Images and build time.** Both images from nothing (no layers, no npm cache, base images already there) take 13 seconds on 4
cores; it was 44. What made the difference:

- Each build has its own npm cache folder. They shared one with a lock, so the API waited 22 seconds for the web app.
- The web app's build installs 141 packages instead of 606: tests and linting are `devDependencies` and stay out, the 55 icons in
  use are a file of the app (the icon package was 174 MB in 43,000 files), and the offline worker is 200 lines of our own (its
  generator took 4 of the 5 seconds of a build).
- The lock files name the C library of native packages (written by npm 11 or newer: use `npx npm@latest install`), so only the
  build for Alpine is downloaded, not the one for Debian as well.
- The API image keeps the layers of the Node image instead of packing the whole system again.

The web image is nginx' slim variant (33 MB, before 95 MB). The API image is the Node image (250 MB, which every image built on it
shares) and 80 MB of our own: production dependencies without type declarations, source maps and docs. It has no npm, and its code
is owned by root, so the app cannot change itself. `--build-arg UPGRADE_SYSTEM=false` skips the Alpine upgrade for offline builds.

**ARM servers (arm64, e.g. Ampere).** Supported as is: every base image is multi-architecture and both lockfiles carry
the arm64 Alpine builds of the native packages (sharp, the bundler), so `npm run stack` builds on the server itself.

**Images on their own.** `docker build -t signal-school-api .` here and `docker build -t signal-school-web .` in the web
app. The web image takes `API_UPSTREAM` (default `http://api:3000`) at run time and `VITE_API_URL` as a build argument.
