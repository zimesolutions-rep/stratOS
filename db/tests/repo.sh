#!/usr/bin/env bash
# Usage: PGHOST=... PGPORT=... PGUSER=postgres db/tests/repo.sh [test file, default db/tests/crm_repo_smoke.ts]
# Applies the migrations to a scratch database, creates a workspace with an owner, a sales rep and a viewer, then
# runs the app's data layer against it as those people: the CRM layer (crm_repo_smoke.ts) or the email engine
# (mail_smoke.ts, which also starts a local SMTP server with a self-signed certificate, hence the TLS override).
set -euo pipefail
cd "$(dirname "$0")/../.."
DB=stratos_repo_test
psql -qd postgres -c "drop database if exists $DB" -c "create database $DB"
for f in db/migrations/*.sql; do psql -qd $DB -v ON_ERROR_STOP=1 -o /dev/null -f "$f"; done
TENANT=$(psql -qtAd $DB -v ON_ERROR_STOP=1 <<'SQL'
insert into "user" (id, name, email, "emailVerified") values
  ('u1', 'Uma Owner', 'u1@x.test', true), ('u2', 'Ravi Rep', 'u2@x.test', true), ('u3', 'Vee Viewer', 'u3@x.test', true);
begin;
select set_config('app.user_id', 'u1', true) \g /dev/null
set local role stratos_app;
create temp table t as select stratos.create_tenant('Acme', 'acme', 'it_consulting_saas') as id;
reset role;
insert into stratos.tenant_members (tenant_id, user_id, role)
  select id, 'u2', 'sales_rep'::stratos.member_role from t union all select id, 'u3', 'viewer' from t;
select id from t;
commit;
SQL
)
host="${PGHOST:-localhost}"
if [[ "$host" == /* ]]; then url="postgresql://${PGUSER:-postgres}@localhost/$DB?host=$host&port=${PGPORT:-5432}"
else url="postgresql://${PGUSER:-postgres}${PGPASSWORD:+:$PGPASSWORD}@$host:${PGPORT:-5432}/$DB"; fi
SCRIPT="${1:-db/tests/crm_repo_smoke.ts}"
TLS=""; [[ "$SCRIPT" == *mail_smoke.ts ]] && TLS=0
env TENANT="$TENANT" DATABASE_URL="$url" BETTER_AUTH_SECRET=test STRATOS_ENCRYPTION_KEY="$(openssl rand -base64 32)" \
  TRACKING_BASE_URL=https://track.example.test ${TLS:+NODE_TLS_REJECT_UNAUTHORIZED=$TLS} npx tsx --tsconfig tsconfig.json "$SCRIPT"
