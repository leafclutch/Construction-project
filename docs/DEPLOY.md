# Going to production (VPS)

Nothing here has been run yet. **Each step needs the owner's go-ahead.**

Thekka runs as one Docker container: the Node server (`server/`) answers `/api/*` and serves the built app.
Data lives in the Postgres database `construction_contractors` on the VPS, files in a Docker volume.

## 0. What you need
- SSH to the VPS, with Docker + the compose plugin.
- A domain (or subdomain) pointing at the VPS. HTTPS is required: install, the camera and push only work on https.
- The database owner login (`construction_admin`) and a superuser for step 1.

## 1. App role (superuser, once)
The server never logs in as the owner. It uses `thekka_app`, which can't bypass row security and owns nothing.
```bash
psql "<superuser url>/construction_contractors" -v app_password='<new strong password>' -f db/roles.sql
```
Keep that password for `DATABASE_URL` below.

## 2. Settings
On the VPS, in the repo folder:
```bash
cp deploy/.env.example deploy/.env    # never committed
```
Fill in:
- `DATABASE_URL`: `thekka_app` and its password. Host:
  - Postgres on the VPS itself: `host.docker.internal` (Postgres must listen on the Docker bridge and `pg_hba.conf` must allow `thekka_app` from it);
  - Postgres in another container: put both on one Docker network and use its container name.
- VAPID keys, new for production: `pnpm dlx web-push generate-vapid-keys`. Public key → `VITE_VAPID_PUBLIC_KEY` (built into the app), private → `VAPID_PRIVATE_KEY`.
- Leave `MIGRATE_DATABASE_URL` empty: the running app must not hold the owner password.

## 3. Build and start
```bash
docker compose -f deploy/compose.yaml up -d --build
docker compose -f deploy/compose.yaml ps        # "healthy" after ~10 s
curl -s http://127.0.0.1:8787/api/health        # {"ok":true}
```
The container listens on `127.0.0.1:8787` only. It runs as a non-root user, stores files in the volume `thekka-files`, and stops cleanly on `docker stop` (finishes open requests first).

## 4. Database tables (owner, once per release that adds a migration)
Run inside the image, so nothing else needs installing. The owner URL is typed, not saved:
```bash
read -rs MIGRATE_DATABASE_URL && export MIGRATE_DATABASE_URL   # postgresql://construction_admin:…@host/construction_contractors
docker compose -f deploy/compose.yaml run --rm -e MIGRATE_DATABASE_URL thekka node server-dist/migrate.js --list   # what will run
docker compose -f deploy/compose.yaml run --rm -e MIGRATE_DATABASE_URL thekka node server-dist/migrate.js
```
Each file in `db/migrations/` runs once, in its own transaction, and is recorded in `schema_migrations`.

## 5. First accounts (passwords typed by the person, never stored in plain text)
```bash
docker compose -f deploy/compose.yaml run --rm -it -e MIGRATE_DATABASE_URL thekka node server-dist/create-admin.js --super
docker compose -f deploy/compose.yaml run --rm -it -e MIGRATE_DATABASE_URL thekka node server-dist/create-admin.js --firm "Firm name"
unset MIGRATE_DATABASE_URL
```
- `--super`: a Leafclutch super admin (`leafclutch@gmail.com`). They log in and land on `/platform`.
- `--firm`: a firm and its owner (`sandesh@gmail.com`). Or the super admin creates the firm from `/platform` instead.

## 6. HTTPS
Point a reverse proxy at `127.0.0.1:8787`:
- Caddy: `deploy/Caddyfile` (automatic certificates).
- nginx (if the VPS already uses it for other projects): `proxy_pass http://127.0.0.1:8787;`, `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`, `client_max_body_size 55m;` (drawings are up to 50 MB). Also `gzip on; gzip_types application/json text/css application/javascript;`: a big ledger is ~1.8 MB of JSON, ~10× smaller compressed. (Caddy's `encode` line does this already.)

Compose sets `TRUST_PROXY=1`, so the login rate limit uses the real address from the proxy.

## 7. Lock down
- Firewall port 5432 (Postgres) to the VPS only; nothing outside needs it after step 4.
- Change the database password that was shared in chat.

## 8. Backups
Data is in two places; back up both, daily:
```bash
pg_dump -Fc "<owner url>" > thekka-$(date +%F).dump
docker run --rm -v thekka_thekka-files:/f -v "$PWD":/b alpine tar czf /b/thekka-files-$(date +%F).tgz -C /f .
```
(`docker volume ls` shows the volume's exact name.) Keep copies off the VPS. Restore = `pg_restore` + untar into the volume.

## 9. Updating
```bash
git pull
docker compose -f deploy/compose.yaml up -d --build   # then step 4 if there is a new migration
```
Phones pick up the new version on their next visit ("A new version of Thekka is ready" → Reload).

## 10. Smoke test on prod
Super admin creates a firm → owner logs in with the temporary password and sets their own → owner creates a project → owner adds a staff member to it with the "Store keeper" preset → staff logs in, sets a password, sees only that project and only Materials/Bills → add one row in each module (with a photo) as the owner → print a page → install on an Android phone. Pause the test firm afterwards.
