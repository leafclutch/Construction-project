# Thekka — project guide

Leafclutch project (not Yeti Code Crew). A SaaS for Nepali thekedars (construction contractors) to keep every site record in one place. Product name: **Thekka** (ठेक्का, "contract"). The CEO's Gemini prototype "Nirman Sathi" is the feature spec; the design is ours to improve. It will be demoed at a thekedar meeting in Kathmandu (~late Dec 2026).

Plan, checklist, test results and blockers: `docs/PLAN.md`. Keep it in sync with reality.

## Stack (decided)
- Front end: Vite + React 19 + TypeScript + Tailwind v4 + React Router. pnpm.
- Backend: our own Node 22 server in `server/` (Hono, zod, Kysely + pg, argon2id, web-push) on the company VPS Postgres (`construction_contractors`). Supabase was dropped 2026-11-27 (its services can't serve that database); the old setup is in git history.
- One Docker image serves `/api/*` and the built app on the same address (`Dockerfile`, `deploy/`). Production steps: `docs/DEPLOY.md`.
- Lint: oxlint. Tests: Vitest — `pnpm test` (unit, `src/`), `pnpm test:db` (API + row security against the local DB, `tests/`).

## Environments
- Dev = Postgres 15 in podman (`pnpm db:dev`, `--reset` wipes it), API `pnpm dev:server` on :8787, app `pnpm dev` (Vite proxies `/api`).
- `.env.local` (gitignored): `DATABASE_URL` (app role), `MIGRATE_DATABASE_URL` (owner), `FILES_DIR`, `SESSION_COOKIE_SECURE=false`, VAPID keys. Production settings live in `deploy/.env` on the VPS, never in git.
- Schema lives only in `db/migrations/*.sql`. Apply: `pnpm db:migrate` (`--list` first), then `pnpm db:types` to regenerate `server/db/types.ts`.
- Logins for people: `pnpm admin:create --super | --firm "Name"` (password typed, hidden). Never on production without the user's OK; they type production passwords themselves.

## Architecture rules
- Managed SaaS, no public signup and no emails. Leafclutch super admins (`platform_admins`) create firms + owner logins at `/platform`; owners/admins create staff logins. New logins get a temporary password and must set their own on first login (`profiles.must_change_password`; the API answers 403 `password_change_required` until then). Resets are done by the owner (staff) or super admin (owners).
- Tenant = `organizations` (a thekedar firm, `status` active/suspended). Every business table has `org_id`. Child tables FK `(project_id, org_id)` → `projects(id, org_id)` so rows can't point across tenants.
- Roles: `owner`, `admin` see and do everything in their firm. `site_staff` see only projects they are in (`project_members`), with per-project permissions `<module>.view|add|edit|delete` (drawings: view|add|delete) and `money.view`. The list lives in `src/lib/permissions.ts` (the server imports it too) and the check constraint in `0001_init.sql`; a unit test keeps them equal.
- **The database is the guard.** The server logs in as `thekka_app` (no BYPASSRLS, owns nothing; `db/roles.sql`) and runs every request inside `asUser(userId, trx => …)` (`server/db/scope.ts`), which sets `app.user_id` for the transaction. Record policies (`0003_rls_speed.sql`) use `org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('<perm>'))`, worked out once per query; **never call a function with row columns in a policy** (`private.can(org_id, …)` per row made a 5,000-row list take 2.3 s). Every select also allows `(select private.is_platform_admin())` (support reads, never writes). `private.can` stays for single checks (files). `memberships.active = false` or a suspended firm cuts all access.
- Logins, sessions, account creation, resets and push targets go through `security definer` functions in schema `app` (`0002_app_functions.sql`) that check the caller in SQL. The server only hashes passwords.
- The server sends a strict CSP (`server/app.ts`): scripts only from our own address, so **no inline `<script>`** (the theme bootstrap is `public/theme.js`). `vite dev`/`preview` don't send it; check CSP-sensitive changes with `SERVE_APP=1` or the Docker image.
- Sessions: httpOnly cookie `thekka_session`, 30 days sliding, only its sha256 stored. Every non-GET request must send `X-Thekka: 1` (CSRF). Login is rate-limited in memory (one server process).
- Money (contract, billed) lives in `project_finance`, readable only with `money.view`.
- Money and quantity math (BOQ amount, wage, VAT 13%, steel D²/162) is done by generated columns in Postgres; the UI only previews it.
- Column-level grants: the app role may only write data columns. A new table or column needs an explicit `grant insert/update (cols) … to thekka_app`, or writes fail with 42501.
- Any new table: org_id, composite FK, RLS policies, grants, its route in `server/`, and a case in `tests/api.integration.test.ts`. A new module also needs its permissions in both lists.
- Server errors keep Postgres codes (42501, 23505, 23514, …) or a short code, so `src/lib/errors.ts` turns them into friendly text. Validation failures are 400 `invalid_input`.
- Front end calls the server only through `api()` in `src/lib/api.ts`. Row types: `Tables<'x'>` from the generated `server/db/types.ts`.
- UI permissions: `useProject().can(perm)` inside project pages, `useCanOn(project)` elsewhere; row buttons take `module`. Hide what isn't allowed; the DB enforces it anyway.

## Files
- On disk under `FILES_DIR/<bucket>/<path>` (Docker volume in prod), served by `/api/files/<bucket>/<path>` after a `private.can` check.
- Buckets: `drawings` (50 MB, pdf/png/jpeg/webp, never shrunk), `receipts` (10 MB, + heic), `avatars` (2 MB, own folder `<user_id>/` only). Type is checked from the file's first bytes.
- Path `<org_id>/<project_id>/<file>`; records only accept a file path inside their own project. Deleting a record or project deletes its files on the server.

## PWA / offline rules
- `vite-plugin-pwa` (injectManifest) with our own `src/sw.ts`: it precaches the app and shows push notifications. It never caches `/api` (navigation denylist).
- Data offline: lists pass a `cacheKey` to `useAsyncData` (IndexedDB copy per user, cleared on log out). New lists should too.
- Adding labour/materials/bills/steel goes through `saveRecord` in `src/lib/outbox.ts`: client UUID, so a retry can never make a second row (the server answers a repeat of your own id with the saved row). New add-forms that should work offline use it; edits and deletes stay online-only.
- Push: after a site_staff insert on those 4 tables the server asks `app.push_job` for the firm's owner/admin subscriptions and sends with web-push; dead subscriptions are removed.
- Receipt/bill photos go through `FilePicker photo` (camera + shrink to 1600 px); drawings are never shrunk.

## Product rules
- The product name lives in `src/lib/brand.ts` (`APP_NAME`) and `<title>` in `index.html`. Never hard-code it elsewhere.
- Record edits (owner/admin) reuse the add form with `initial`; saves go through `updateOne(...select('id'))` so an RLS-blocked update errors instead of silently doing nothing.
- NPR shown in Nepali grouping (Rs. 1,79,42,326.00) via `src/lib/format.ts`.
- Mobile-first: site staff use phones. Every async screen has loading (same-size skeleton), error with retry, and empty states.
- Theme tokens only (light + dark).
