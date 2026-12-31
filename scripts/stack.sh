#!/bin/sh
# Runs the whole Signal School (database, API, web app) with Docker Compose.
#
#   npm run stack                 clone/update the web app, build, start, wait until healthy
#   npm run stack -- update       back up the database, get the newest version, rebuild and restart
#   npm run stack -- backup       only the backup: backups/signal-<date>.dump (private, git-ignored); with --photos the photos too
#   npm run stack -- restore backups/signal-<date>.dump     puts the database back as it was (backs up the present one first)
#   npm run stack -- demo         also load demo data (backs up, then WIPES the stack's database; refuses when it has real accounts)
#   npm run stack -- qa           demo data plus the fixed children and logins of the manual QA pack (WIPES it too)
#   npm run stack -- load data/school.json --name "Name" --phone 98XXXXXXXX
#                                 your own schools, classes, plan and children instead of the demo (backs up, then REPLACES
#                                 the database; with real accounts in it only with --replace; --check only checks the file)
#   npm run stack -- add additions.tar [--check]     staff and books for a server in use (backs up, then only adds; prints the new logins)
#   npm run stack -- owner --org "Trust" --school "School" --name "Name" --phone 98XXXXXXXX
#   npm run stack -- reset-password 98XXXXXXXX     a new temporary password, e.g. for the only owner (phone, email or login name)
#   npm run stack -- logs | ps | down
#   npm run stack -- down -v      also DELETES the database and the photos, for a fresh start (backs up and asks first)
#
# Settings (environment or .env.stack): FRONTEND_REPO, FRONTEND_REF (default main), FRONTEND_DIR (use your own
# checkout instead of cloning), WEB_PORT (default 18080), WEB_BIND
# (127.0.0.1 to listen on this machine only), API_PORT (default 18081, this machine only), REAL_IP_HEADER and
# REAL_IP_FROM (visitor IPs behind Cloudflare Tunnel, see docs/deployment.md). Secrets are generated once into
# .env.stack (git-ignored).
set -eu
CALLED_FROM=${INIT_CWD:-$PWD} # npm run changes the folder as well
cd "$(dirname "$0")/.."

ENV_FILE=.env.stack
secret() { head -c 48 /dev/urandom | base64 | tr -d '\n/+='; }
if [ ! -f "$ENV_FILE" ]; then
  # Private file, without changing the umask for the rest of the script (the web app clone must stay readable).
  touch "$ENV_FILE" && chmod 600 "$ENV_FILE"
  cat > "$ENV_FILE" <<EOF
# Created by scripts/stack.sh. Keep it private; changing JWT_SECRET logs everyone out.
POSTGRES_PASSWORD=$(secret)
JWT_SECRET=$(secret)
WEB_PORT=18080
WEB_ORIGIN=http://localhost:18080
EOF
  echo "Created $ENV_FILE with new secrets."
  FIRST_START=yes
fi
# Servers from before Aadhaar numbers were kept get their key now. Only once: another key could not read the numbers any more.
if ! grep -q '^AADHAAR_KEY=.' "$ENV_FILE"; then
  printf '\n# Encrypts the Aadhaar numbers of children. NEVER change or lose it: keep a copy of this file in a safe place.\nAADHAAR_KEY=%s\n' "$(secret)" >> "$ENV_FILE"
  echo "Added a key for Aadhaar numbers to $ENV_FILE. Keep a copy of that file in a safe place."
fi
set -a
. "./$ENV_FILE"
set +a

FRONTEND_REPO=${FRONTEND_REPO:-https://github.com/AGSAVALIYA/Signal-School-Frontend.git}
FRONTEND_REF=${FRONTEND_REF:-main}
if [ -n "${FRONTEND_DIR:-}" ]; then
  # Your own checkout: used as it is, never changed by this script.
  [ -f "$FRONTEND_DIR/Dockerfile" ] || { echo "No Dockerfile in FRONTEND_DIR=$FRONTEND_DIR" >&2; exit 1; }
  FRONTEND_CONTEXT=$(cd "$FRONTEND_DIR" && pwd)
else
  FRONTEND_CONTEXT=.stack/frontend
fi
export FRONTEND_CONTEXT

compose() { docker compose --env-file "$ENV_FILE" "$@"; }

fetch_frontend() {
  [ -n "${FRONTEND_DIR:-}" ] && return
  if [ -d .stack/frontend/.git ]; then
    echo "Updating web app ($FRONTEND_REF)…"
    git -C .stack/frontend fetch --quiet --depth 1 origin "$FRONTEND_REF"
    git -C .stack/frontend checkout --quiet --force FETCH_HEAD
  else
    echo "Cloning web app ($FRONTEND_REPO, $FRONTEND_REF)…"
    mkdir -p .stack
    git clone --quiet --depth 1 --branch "$FRONTEND_REF" "$FRONTEND_REPO" .stack/frontend
  fi
}

up() {
  fetch_frontend
  # An update also brings the newest patches of PostgreSQL, Node and nginx.
  if [ -n "${NEWEST:-}" ]; then
    compose pull --quiet --ignore-buildable
    compose build --pull
  fi
  has() { docker volume inspect "${COMPOSE_PROJECT_NAME:-signal-school}_$1" >/dev/null 2>&1; }
  if has db-data && ! has db-data-19; then
    echo "PostgreSQL 19 starts with an empty database. The old one is kept: docs/deployment.md, \"Upgrades\", says how to take it over."
    FIRST_START=yes
  fi
  compose up -d --build --wait --remove-orphans
  echo
  echo "Signal School is running: ${WEB_ORIGIN:-http://localhost:${WEB_PORT:-18080}}"
  # Not on a server in use: the demo wipes its data.
  [ -n "${FIRST_START:-}" ] && [ -z "${HINTS:-}" ] || return 0
  echo "First time? Create the owner account:  npm run stack -- owner --org \"…\" --school \"…\" --name \"…\" --phone 98XXXXXXXX"
  echo "Or try it with demo data:              npm run stack -- demo"
}

# The database as one file. Written under another name first, so that a half-written file never looks like a backup.
backup() {
  if [ -n "${EXTERNAL_DATABASE_URL:-}" ]; then
    echo "Your database is outside this stack (EXTERNAL_DATABASE_URL): back it up there, then see docs/deployment.md." >&2
    exit 1
  fi
  compose up -d --wait db
  file=backups/signal-$(date +%Y-%m-%d-%H%M%S).dump
  mkdir -p backups && chmod 700 backups
  if (umask 077 && compose exec -T db pg_dump -U signal --format=custom signal > "$file.part") && [ -s "$file.part" ]; then
    mv "$file.part" "$file"
    echo "Backup: $PWD/$file"
  else
    rm -f "$file.part"
    echo "The backup failed, so nothing was changed." >&2
    exit 1
  fi
}

backup_photos() {
  file=backups/photos-$(date +%Y-%m-%d-%H%M%S).tgz
  if (umask 077 && compose run --rm --no-deps -T api tar cz -C /data/uploads . > "$file.part") && [ -s "$file.part" ]; then
    mv "$file.part" "$file"
    echo "Photos: $PWD/$file"
  else
    rm -f "$file.part"
    echo "The backup of the photos failed." >&2
    exit 1
  fi
}

# A backup into the empty database, as a whole or not at all.
restore() {
  compose exec -T db sh -c '
    set -e
    trap "rm -f /tmp/restore.sql" EXIT
    echo "DROP SCHEMA public CASCADE; CREATE SCHEMA public;" > /tmp/restore.sql
    pg_restore --file=- >> /tmp/restore.sql
    psql -U signal -d signal --quiet --single-transaction --set=ON_ERROR_STOP=1 --file=/tmp/restore.sql > /dev/null' < "$1"
}

cmd=${1:-up}
[ $# -gt 0 ] && shift
case "$cmd" in
  up) up ;;
  backup)
    backup
    [ "${1:-}" != --photos ] || backup_photos
    ;;
  restore)
    data=${1:-}
    [ -f "$data" ] || data=$CALLED_FROM/$data
    [ -f "$data" ] || { echo "No file ${1:-given}. Usage: npm run stack -- restore backups/signal-<date>.dump" >&2; exit 1; }
    backup # the way back, should this be the wrong file
    compose stop api
    if restore "$data"; then echo "Restored: $data"; else echo "The file could not be restored. The database is as it was." >&2; failed=yes; fi
    compose up -d --wait # brings an older backup up to the present version
    [ -z "${failed:-}" ] || exit 1
    ;;
  update)
    backup
    was=$(git rev-parse --short HEAD)
    git pull --ff-only
    # The script itself may be a new one now.
    NEWEST=yes sh scripts/stack.sh up || {
      echo "The new version ($(git rev-parse --short HEAD), before: $was) did not start. Your data is safe: $PWD/$file" >&2
      echo "What went wrong:  sh scripts/stack.sh logs api" >&2
      exit 1
    }
    exit # not back into a script that git has just replaced
    ;;
  demo | qa)
    HINTS=no
    up # also when it runs already: the code may be newer than what runs
    backup
    if [ "$cmd" = qa ]; then set -- --qa "$@"; fi
    compose exec -T api node scripts/seed.js --force "$@"
    compose restart api # it remembers answers from the old data
    compose up -d --wait
    echo "Demo logins (password password123): owner@demo.test, principal@demo.test, clerk@demo.test, sunita@demo.test (teacher)"
    ;;
  load)
    data=${1:-}
    [ -f "$data" ] || data=$CALLED_FROM/$data
    if [ ! -f "$data" ]; then
      echo "No file ${1:-given}. Usage: npm run stack -- load data/school.json --name \"Owner Name\" --phone 98XXXXXXXX [--email …] [--password …] [--replace] [--check]" >&2
      exit 1
    fi
    shift
    HINTS=no
    up # the file is read by the newest code
    case " $* " in
      *" --check "*)
        compose exec -T api node scripts/load-school.js "$@" < "$data"
        exit
        ;;
    esac
    backup
    compose exec -T api node scripts/load-school.js "$@" < "$data"
    compose restart api # it remembers answers from the old data
    compose up -d --wait
    ;;
  add)
    data=${1:-}
    [ -f "$data" ] || data=$CALLED_FROM/$data
    if [ ! -f "$data" ]; then
      echo "No file ${1:-given}. Usage: npm run stack -- add data/additions.tar [--check]" >&2
      exit 1
    fi
    shift
    # The server goes on working, so nothing is rebuilt or restarted here.
    if ! compose exec -T api test -f scripts/add-to-school.js; then
      echo "The API is not running, or it is older than this command:  sh scripts/stack.sh update" >&2
      exit 1
    fi
    case " $* " in *" --check "*) ;; *) backup ;; esac
    # Unpacked in the container's /tmp (in memory, gone afterwards): the rest of it is read-only.
    compose exec -T api sh -c '
      dir=$(mktemp -d /tmp/add-XXXXXX) || exit 1
      trap "rm -rf $dir" EXIT
      tar x -f - -C "$dir" || { echo "This is not a tar file, or there is no room for it in memory. Nothing was changed." >&2; exit 1; }
      node scripts/add-to-school.js "$dir" "$@"' add "$@" < "$data"
    ;;
  owner) compose exec api node scripts/create-owner.js "$@" ;;
  reset-password)
    [ -n "${1:-}" ] || { echo "Usage: npm run stack -- reset-password 98XXXXXXXX   (the phone number, email or login name)" >&2; exit 1; }
    compose exec -T api node scripts/reset-password.js --login "$1"
    ;;
  thumbnails) compose exec api node scripts/make-thumbnails.js ;;
  logs) if [ -t 1 ]; then compose logs -f "$@"; else compose logs "$@"; fi ;; # follow only in a terminal
  ps) compose ps ;;
  down)
    case " $* " in
      *" -v "* | *" --volumes "*)
        backup
        echo "This DELETES the database and all photos of this server. The photos are not in the backup above." >&2
        printf 'Type "delete" to go on: ' >&2
        read -r answer || answer=
        [ "$answer" = delete ] || { echo "Nothing was deleted." >&2; exit 1; }
        ;;
    esac
    compose down --remove-orphans "$@" # also what an older version had started (Redis)
    ;;
  *)
    echo "Usage: npm run stack -- [up|update|backup|restore …|demo|qa|load …|add …|owner …|reset-password …|thumbnails|logs|ps|down]" >&2
    exit 1
    ;;
esac
