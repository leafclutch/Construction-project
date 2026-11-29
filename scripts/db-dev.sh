#!/bin/sh
# Local Postgres 15 for development (podman), set up like production:
#   thekka_owner  owns the schema, runs migrations (like construction_admin on the VPS; not a superuser)
#   thekka_app    what the server logs in as: no ownership, no RLS bypass, only what migrations grant
# Usage: pnpm db:dev [--reset]   (passwords come from .env.local)
set -eu
set -a; . ./.env.local; set +a
NAME=thekka-db

if [ "${1:-}" = "--reset" ]; then podman rm -f "$NAME" >/dev/null 2>&1 || true; podman volume rm -f thekka-db-data >/dev/null 2>&1 || true; fi

if ! podman container exists "$NAME"; then
  podman run -d --name "$NAME" -p 127.0.0.1:54329:5432 \
    -e POSTGRES_PASSWORD="$DEV_PG_SUPERUSER_PASSWORD" \
    -v thekka-db-data:/var/lib/postgresql/data \
    docker.io/library/postgres:15-alpine >/dev/null
elif [ "$(podman inspect -f '{{.State.Running}}' "$NAME")" != "true" ]; then
  podman start "$NAME" >/dev/null
fi

until podman exec "$NAME" pg_isready -U postgres -q; do sleep 1; done

# Same as db/roles.sql on production, plus the owner role and database the VPS already has.
podman exec -i "$NAME" psql -U postgres -v ON_ERROR_STOP=1 -q <<SQL
select 'create role thekka_owner login password ''$DEV_PG_OWNER_PASSWORD'''
  where not exists (select 1 from pg_roles where rolname = 'thekka_owner') \gexec
select 'create role thekka_app login password ''$DEV_PG_APP_PASSWORD'' nosuperuser nocreatedb nocreaterole noinherit nobypassrls'
  where not exists (select 1 from pg_roles where rolname = 'thekka_app') \gexec
select 'create database thekka owner thekka_owner'
  where not exists (select 1 from pg_database where datname = 'thekka') \gexec
SQL
podman exec "$NAME" psql -U postgres -d thekka -q -c "revoke all on database thekka from public; grant connect on database thekka to thekka_app; revoke create on schema public from public;"
echo "Postgres ready on localhost:54329 (db thekka)"
