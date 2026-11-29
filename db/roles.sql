-- Run once on the VPS Postgres as a superuser, before the first `pnpm db:migrate`:
--   psql "<superuser url>/construction_contractors" -v app_password='<new strong password>' -f db/roles.sql
-- thekka_app is what the Thekka server logs in as: no superuser, no BYPASSRLS, owns nothing.
-- The migrations (run as the database owner, construction_admin) give it exactly the grants it needs.
create role thekka_app login password :'app_password'
  nosuperuser nocreatedb nocreaterole noinherit nobypassrls connection limit 20;
