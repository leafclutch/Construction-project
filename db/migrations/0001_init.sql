-- Thekka schema, own backend (replaces the Supabase migrations in git history).
--
-- Who is who:
--   the owner role (construction_admin on the VPS, thekka_owner in dev) runs migrations only;
--   thekka_app is what the server logs in as. It owns nothing, cannot bypass RLS, and gets
--   only the grants below. Each request sets `app.user_id` in its transaction, and every
--   policy reads it through app.user_id(), so a bug in the server still cannot cross firms
--   or permissions.
--
-- Tenant = organizations (a thekedar firm). Every business row has org_id; child tables
-- FK (project_id, org_id) -> projects (id, org_id) so a row can't point into another firm.

-- Only the app role may connect (other apps share this Postgres server).
do $$ begin
  execute format('revoke all on database %I from public', current_database());
  execute format('grant connect on database %I to thekka_app', current_database());
end $$;
revoke create on schema public from public;

create schema private;  -- helpers used by policies
create schema app;      -- the only functions the server calls directly
revoke all on schema private, app from public;
alter default privileges revoke execute on functions from public;

-- The signed-in person for this transaction (set by the server; null = nobody).
create function app.user_id()
returns uuid language sql stable set search_path = '' as $$
  select nullif(current_setting('app.user_id', true), '')::uuid;
$$;

-- ---------------------------------------------------------------------------
-- Accounts and sessions (reached only through security definer functions)
-- ---------------------------------------------------------------------------

create table public.users (
  id uuid primary key default gen_random_uuid(),
  -- Stored lower-case, so lookups and the unique check ignore case.
  email text not null unique check (email = lower(email) and email ~ '^[^\s@]+@[^\s@]+\.[^\s@]+$' and char_length(email) <= 254),
  password_hash text not null,
  created_at timestamptz not null default now()
);

-- Only sha256(token) is stored; the token itself lives in the person's cookie.
create table public.sessions (
  token_hash bytea primary key,
  user_id uuid not null references public.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at timestamptz not null,
  user_agent text check (char_length(user_agent) <= 300)
);
create index sessions_user_idx on public.sessions (user_id);

create table public.profiles (
  id uuid primary key references public.users (id) on delete cascade,
  full_name text not null default '' check (char_length(full_name) <= 120),
  email text,
  must_change_password boolean not null default false,
  avatar_path text check (avatar_path is null or avatar_path like id::text || '/%'),
  created_at timestamptz not null default now()
);

-- Leafclutch super admins. Added by `pnpm admin:create` (owner role), never by the app.
create table public.platform_admins (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Tenancy
-- ---------------------------------------------------------------------------

create type public.member_role as enum ('owner', 'admin', 'site_staff');
create type public.org_status as enum ('active', 'suspended');

create table public.organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 2 and 120),
  status public.org_status not null default 'active',
  created_at timestamptz not null default now()
);

create table public.memberships (
  org_id uuid not null references public.organizations (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  role public.member_role not null,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  primary key (org_id, user_id)
);
create index memberships_user_idx on public.memberships (user_id);

-- ---------------------------------------------------------------------------
-- Permission helpers. SECURITY DEFINER so policies can check membership without
-- recursing into memberships' own RLS.
-- ---------------------------------------------------------------------------

create function private.is_platform_admin()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.platform_admins where user_id = app.user_id());
$$;

-- Active member of an active firm.
create function private.is_member(p_org uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.memberships m
    join public.organizations o on o.id = m.org_id
    where m.org_id = p_org and m.user_id = app.user_id() and m.active and o.status = 'active'
  );
$$;

create function private.is_admin(p_org uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.memberships m
    join public.organizations o on o.id = m.org_id
    where m.org_id = p_org and m.user_id = app.user_id() and m.active and o.status = 'active'
      and m.role in ('owner', 'admin')
  );
$$;

-- Any membership, even turned off or suspended: lets the app explain why access is gone.
create function private.belongs_to(p_org uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.memberships m where m.org_id = p_org and m.user_id = app.user_id());
$$;

-- ---------------------------------------------------------------------------
-- Projects
-- ---------------------------------------------------------------------------

create type public.project_status as enum ('running', 'on_hold', 'completed');

create table public.projects (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 2 and 200),
  code text check (char_length(code) <= 120),
  location text check (char_length(location) <= 200),
  client_name text check (char_length(client_name) <= 200),
  status public.project_status not null default 'running',
  start_date date,
  created_by uuid default app.user_id() references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, org_id)
);
create index projects_org_idx on public.projects (org_id);

create table public.project_members (
  project_id uuid not null,
  org_id uuid not null,
  user_id uuid not null,
  permissions text[] not null default '{}' check (permissions <@ array[
    'labour.view', 'labour.add', 'labour.edit', 'labour.delete',
    'materials.view', 'materials.add', 'materials.edit', 'materials.delete',
    'bills.view', 'bills.add', 'bills.edit', 'bills.delete',
    'steel.view', 'steel.add', 'steel.edit', 'steel.delete',
    'boq.view', 'boq.add', 'boq.edit', 'boq.delete',
    'drawings.view', 'drawings.add', 'drawings.delete',
    'money.view'
  ]::text[]),
  created_at timestamptz not null default now(),
  primary key (project_id, user_id),
  foreign key (project_id, org_id) references public.projects (id, org_id) on delete cascade,
  -- Only firm members can be on a project; removing the membership removes the assignments.
  foreign key (org_id, user_id) references public.memberships (org_id, user_id) on delete cascade
);
create index project_members_member_idx on public.project_members (org_id, user_id);

-- Admins can do everything on their firm's projects. Staff need an assignment and,
-- when p_perm is given, that permission on it.
-- ponytail: called per row by RLS; fine for site-sized ledgers. Cache per statement if lists grow to 100k rows.
create function private.can(p_org uuid, p_project uuid, p_perm text default null)
returns boolean language sql stable security definer set search_path = '' as $$
  select private.is_admin(p_org) or exists (
    select 1 from public.project_members pm
    join public.memberships m on m.org_id = pm.org_id and m.user_id = pm.user_id
    join public.organizations o on o.id = pm.org_id
    where pm.project_id = p_project and pm.org_id = p_org and pm.user_id = app.user_id()
      and m.active and o.status = 'active'
      and (p_perm is null or p_perm = any (pm.permissions))
  );
$$;

-- Money lives in its own table so it can be hidden per person (money.view).
create table public.project_finance (
  project_id uuid not null,
  org_id uuid not null,
  contract_amount numeric(14, 2) not null default 0 check (contract_amount >= 0),
  billed_amount numeric(14, 2) not null default 0 check (billed_amount >= 0),
  primary key (project_id, org_id),
  foreign key (project_id, org_id) references public.projects (id, org_id) on delete cascade
);

create function private.create_project_finance()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.project_finance (project_id, org_id) values (new.id, new.org_id);
  return new;
end;
$$;
create trigger projects_finance after insert on public.projects
  for each row execute function private.create_project_finance();

create function private.touch_updated_at()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.updated_at = now();
  return new;
end;
$$;
create trigger projects_touch before update on public.projects
  for each row execute function private.touch_updated_at();

-- ---------------------------------------------------------------------------
-- Modules. Money and quantity maths are generated columns; the UI only previews them.
-- ---------------------------------------------------------------------------

create type public.drawing_category as enum ('structural', 'architectural', 'mep', 'as_built');

create table public.drawings (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  project_id uuid not null,
  title text not null check (char_length(btrim(title)) between 1 and 200),
  category public.drawing_category not null,
  file_path text not null,
  file_name text not null,
  file_size bigint not null check (file_size > 0),
  mime_type text not null,
  created_by uuid default app.user_id() references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  foreign key (project_id, org_id) references public.projects (id, org_id) on delete cascade
);
create index drawings_project_idx on public.drawings (project_id, created_at desc);

create table public.boq_items (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  project_id uuid not null,
  description text not null check (char_length(btrim(description)) between 1 and 1000),
  unit text not null check (char_length(btrim(unit)) between 1 and 20),
  quantity numeric(14, 3) not null check (quantity >= 0),
  rate numeric(14, 2) not null check (rate >= 0),
  amount numeric(16, 2) generated always as (round(quantity * rate, 2)) stored,
  created_by uuid default app.user_id() references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  foreign key (project_id, org_id) references public.projects (id, org_id) on delete cascade
);
create index boq_items_project_idx on public.boq_items (project_id, created_at);

-- Unit weight of a steel bar in kg/m = D² / 162 (D in mm).
create table public.bbs_items (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  project_id uuid not null,
  member text not null check (char_length(btrim(member)) between 1 and 200),
  bar_dia_mm integer not null check (bar_dia_mm in (6, 8, 10, 12, 16, 20, 25, 28, 32, 36, 40)),
  bar_count integer not null check (bar_count > 0),
  cut_length_m numeric(8, 3) not null check (cut_length_m > 0),
  unit_weight numeric(10, 3) generated always as (round(bar_dia_mm * bar_dia_mm / 162.0, 3)) stored,
  total_weight_kg numeric(14, 2) generated always as
    (round(bar_count * cut_length_m * bar_dia_mm * bar_dia_mm / 162.0, 2)) stored,
  created_by uuid default app.user_id() references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  foreign key (project_id, org_id) references public.projects (id, org_id) on delete cascade
);
create index bbs_items_project_idx on public.bbs_items (project_id, created_at);

create table public.material_entries (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  project_id uuid not null,
  entry_date date not null default current_date,
  material text not null check (char_length(btrim(material)) between 1 and 100),
  quantity numeric(14, 3) not null check (quantity > 0),
  unit text not null check (char_length(btrim(unit)) between 1 and 30),
  supplier text check (char_length(supplier) <= 300),
  challan_path text,
  created_by uuid default app.user_id() references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  foreign key (project_id, org_id) references public.projects (id, org_id) on delete cascade
);
create index material_entries_project_idx on public.material_entries (project_id, entry_date desc);

create table public.labour_entries (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  project_id uuid not null,
  entry_date date not null default current_date,
  category text not null check (char_length(btrim(category)) between 1 and 60),
  worker_count integer not null check (worker_count between 1 and 10000),
  daily_rate numeric(12, 2) not null check (daily_rate >= 0),
  total_wage numeric(16, 2) generated always as (worker_count * daily_rate) stored,
  remarks text not null check (char_length(btrim(remarks)) between 1 and 300),
  created_by uuid default app.user_id() references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  foreign key (project_id, org_id) references public.projects (id, org_id) on delete cascade
);
create index labour_entries_project_idx on public.labour_entries (project_id, entry_date desc);

create table public.vat_bills (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  project_id uuid not null,
  bill_date date not null,
  bill_no text not null check (char_length(btrim(bill_no)) between 1 and 60),
  supplier_name text not null check (char_length(btrim(supplier_name)) between 1 and 200),
  supplier_pan text not null check (supplier_pan ~ '^[0-9]{9}$'),
  taxable_amount numeric(14, 2) not null check (taxable_amount >= 0),
  vat_included boolean not null default true,
  vat_amount numeric(14, 2) generated always as
    (case when vat_included then round(taxable_amount * 0.13, 2) else 0 end) stored,
  gross_amount numeric(14, 2) generated always as
    (taxable_amount + case when vat_included then round(taxable_amount * 0.13, 2) else 0 end) stored,
  file_path text,
  created_by uuid default app.user_id() references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  foreign key (project_id, org_id) references public.projects (id, org_id) on delete cascade,
  unique (project_id, bill_no, supplier_pan)
);
create index vat_bills_project_idx on public.vat_bills (project_id, bill_date desc);

-- One row per phone/browser that turned notifications on.
create table public.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  endpoint text not null unique check (endpoint ~ '^https://' and char_length(endpoint) <= 1000),
  p256dh text not null check (char_length(p256dh) <= 200),
  auth text not null check (char_length(auth) <= 100),
  created_at timestamptz not null default now()
);
create index push_subscriptions_user_idx on public.push_subscriptions (user_id);

-- Site Hub figures (security_invoker: the caller's RLS applies to every count).
create view public.project_summaries with (security_invoker = true) as
select
  p.id as project_id,
  p.org_id,
  (select count(*) from public.material_entries m where m.project_id = p.id) as material_count,
  (select coalesce(sum(l.total_wage), 0) from public.labour_entries l where l.project_id = p.id) as labour_cost,
  (select coalesce(sum(l.worker_count), 0) from public.labour_entries l where l.project_id = p.id) as man_days,
  (select count(*) from public.vat_bills v where v.project_id = p.id) as vat_bill_count,
  (select coalesce(sum(v.gross_amount), 0) from public.vat_bills v where v.project_id = p.id) as vat_gross,
  (select coalesce(sum(b.total_weight_kg), 0) from public.bbs_items b where b.project_id = p.id) as steel_kg,
  (select coalesce(sum(q.amount), 0) from public.boq_items q where q.project_id = p.id) as boq_total,
  (select count(*) from public.drawings d where d.project_id = p.id) as drawing_count
from public.projects p;

-- ---------------------------------------------------------------------------
-- Row level security
-- ---------------------------------------------------------------------------

alter table public.users enable row level security;
alter table public.sessions enable row level security;
alter table public.profiles enable row level security;
alter table public.platform_admins enable row level security;
alter table public.organizations enable row level security;
alter table public.memberships enable row level security;
alter table public.projects enable row level security;
alter table public.project_members enable row level security;
alter table public.project_finance enable row level security;
alter table public.drawings enable row level security;
alter table public.boq_items enable row level security;
alter table public.bbs_items enable row level security;
alter table public.material_entries enable row level security;
alter table public.labour_entries enable row level security;
alter table public.vat_bills enable row level security;
alter table public.push_subscriptions enable row level security;
-- users, sessions: no policies and no grants; only the app.* functions below touch them.

create policy platform_admin_self on public.platform_admins for select to thekka_app
  using (user_id = app.user_id());

create policy org_select on public.organizations for select to thekka_app
  using (private.belongs_to(id) or private.is_platform_admin());
create policy org_update on public.organizations for update to thekka_app
  using (private.is_admin(id)) with check (private.is_admin(id));

create policy profile_select on public.profiles for select to thekka_app
  using (
    id = app.user_id()
    or private.is_platform_admin()
    or exists (select 1 from public.memberships m where m.user_id = profiles.id and private.is_admin(m.org_id))
  );
create policy profile_update on public.profiles for update to thekka_app
  using (id = app.user_id()) with check (id = app.user_id());

-- Members see their own rows; admins see the firm's roster. Rows are created by the
-- account functions. Admins turn non-owners on/off or change their role; nobody deletes.
create policy membership_select on public.memberships for select to thekka_app
  using (user_id = app.user_id() or private.is_admin(org_id) or private.is_platform_admin());
create policy membership_update on public.memberships for update to thekka_app
  using (private.is_admin(org_id) and role <> 'owner' and user_id <> app.user_id())
  with check (private.is_admin(org_id) and role <> 'owner' and user_id <> app.user_id());

create policy project_select on public.projects for select to thekka_app
  using (private.can(org_id, id) or private.is_platform_admin());
create policy project_insert on public.projects for insert to thekka_app
  with check (private.is_admin(org_id));
create policy project_update on public.projects for update to thekka_app
  using (private.is_admin(org_id)) with check (private.is_admin(org_id));
create policy project_delete on public.projects for delete to thekka_app
  using (private.is_admin(org_id));

create policy project_member_select on public.project_members for select to thekka_app
  using (user_id = app.user_id() or private.is_admin(org_id) or private.is_platform_admin());
create policy project_member_insert on public.project_members for insert to thekka_app
  with check (private.is_admin(org_id));
create policy project_member_update on public.project_members for update to thekka_app
  using (private.is_admin(org_id)) with check (private.is_admin(org_id));
create policy project_member_delete on public.project_members for delete to thekka_app
  using (private.is_admin(org_id));

create policy finance_select on public.project_finance for select to thekka_app
  using (private.can(org_id, project_id, 'money.view') or private.is_platform_admin());
create policy finance_update on public.project_finance for update to thekka_app
  using (private.is_admin(org_id)) with check (private.is_admin(org_id));

-- Records: view / add / edit / delete per module (drawings: view / add / delete).
create policy labour_select on public.labour_entries for select to thekka_app
  using (private.can(org_id, project_id, 'labour.view') or private.is_platform_admin());
create policy labour_insert on public.labour_entries for insert to thekka_app
  with check (private.can(org_id, project_id, 'labour.add'));
create policy labour_update on public.labour_entries for update to thekka_app
  using (private.can(org_id, project_id, 'labour.edit')) with check (private.can(org_id, project_id, 'labour.edit'));
create policy labour_delete on public.labour_entries for delete to thekka_app
  using (private.can(org_id, project_id, 'labour.delete'));

create policy material_select on public.material_entries for select to thekka_app
  using (private.can(org_id, project_id, 'materials.view') or private.is_platform_admin());
create policy material_insert on public.material_entries for insert to thekka_app
  with check (private.can(org_id, project_id, 'materials.add'));
create policy material_update on public.material_entries for update to thekka_app
  using (private.can(org_id, project_id, 'materials.edit')) with check (private.can(org_id, project_id, 'materials.edit'));
create policy material_delete on public.material_entries for delete to thekka_app
  using (private.can(org_id, project_id, 'materials.delete'));

create policy vat_select on public.vat_bills for select to thekka_app
  using (private.can(org_id, project_id, 'bills.view') or private.is_platform_admin());
create policy vat_insert on public.vat_bills for insert to thekka_app
  with check (private.can(org_id, project_id, 'bills.add'));
create policy vat_update on public.vat_bills for update to thekka_app
  using (private.can(org_id, project_id, 'bills.edit')) with check (private.can(org_id, project_id, 'bills.edit'));
create policy vat_delete on public.vat_bills for delete to thekka_app
  using (private.can(org_id, project_id, 'bills.delete'));

create policy bbs_select on public.bbs_items for select to thekka_app
  using (private.can(org_id, project_id, 'steel.view') or private.is_platform_admin());
create policy bbs_insert on public.bbs_items for insert to thekka_app
  with check (private.can(org_id, project_id, 'steel.add'));
create policy bbs_update on public.bbs_items for update to thekka_app
  using (private.can(org_id, project_id, 'steel.edit')) with check (private.can(org_id, project_id, 'steel.edit'));
create policy bbs_delete on public.bbs_items for delete to thekka_app
  using (private.can(org_id, project_id, 'steel.delete'));

create policy boq_select on public.boq_items for select to thekka_app
  using (private.can(org_id, project_id, 'boq.view') or private.is_platform_admin());
create policy boq_insert on public.boq_items for insert to thekka_app
  with check (private.can(org_id, project_id, 'boq.add'));
create policy boq_update on public.boq_items for update to thekka_app
  using (private.can(org_id, project_id, 'boq.edit')) with check (private.can(org_id, project_id, 'boq.edit'));
create policy boq_delete on public.boq_items for delete to thekka_app
  using (private.can(org_id, project_id, 'boq.delete'));

create policy drawing_select on public.drawings for select to thekka_app
  using (private.can(org_id, project_id, 'drawings.view') or private.is_platform_admin());
create policy drawing_insert on public.drawings for insert to thekka_app
  with check (private.can(org_id, project_id, 'drawings.add'));
create policy drawing_update on public.drawings for update to thekka_app
  using (private.can(org_id, project_id, 'drawings.add')) with check (private.can(org_id, project_id, 'drawings.add'));
create policy drawing_delete on public.drawings for delete to thekka_app
  using (private.can(org_id, project_id, 'drawings.delete'));

create policy push_select_own on public.push_subscriptions for select to thekka_app
  using (user_id = app.user_id());
create policy push_delete_own on public.push_subscriptions for delete to thekka_app
  using (user_id = app.user_id());

-- ---------------------------------------------------------------------------
-- Grants. RLS decides which rows; these decide which columns. Tenancy keys can be set
-- on insert but never changed; created_by/created_at/generated columns never by the app.
-- ---------------------------------------------------------------------------

grant usage on schema public, private, app to thekka_app;
grant execute on all functions in schema private to thekka_app;

grant select on
  public.profiles, public.platform_admins, public.organizations, public.memberships,
  public.projects, public.project_members, public.project_finance,
  public.drawings, public.boq_items, public.bbs_items, public.material_entries,
  public.labour_entries, public.vat_bills, public.push_subscriptions, public.project_summaries
to thekka_app;

grant delete on
  public.projects, public.project_members, public.drawings, public.boq_items, public.bbs_items,
  public.material_entries, public.labour_entries, public.vat_bills, public.push_subscriptions
to thekka_app;

grant insert (org_id, name, code, location, client_name, status, start_date) on public.projects to thekka_app;
grant insert (project_id, org_id, user_id, permissions) on public.project_members to thekka_app;
grant insert (org_id, project_id, title, category, file_path, file_name, file_size, mime_type) on public.drawings to thekka_app;
grant insert (org_id, project_id, description, unit, quantity, rate) on public.boq_items to thekka_app;
-- `id` too on the four tables that can be added offline: a retried save hits the
-- primary key (23505) instead of creating a second row.
grant insert (id, org_id, project_id, member, bar_dia_mm, bar_count, cut_length_m) on public.bbs_items to thekka_app;
grant insert (id, org_id, project_id, entry_date, material, quantity, unit, supplier, challan_path) on public.material_entries to thekka_app;
grant insert (id, org_id, project_id, entry_date, category, worker_count, daily_rate, remarks) on public.labour_entries to thekka_app;
grant insert (id, org_id, project_id, bill_date, bill_no, supplier_name, supplier_pan, taxable_amount, vat_included, file_path)
  on public.vat_bills to thekka_app;

grant update (name) on public.organizations to thekka_app;
grant update (full_name, avatar_path) on public.profiles to thekka_app;
grant update (role, active) on public.memberships to thekka_app;
grant update (name, code, location, client_name, status, start_date) on public.projects to thekka_app;
grant update (permissions) on public.project_members to thekka_app;
grant update (contract_amount, billed_amount) on public.project_finance to thekka_app;
grant update (title, category) on public.drawings to thekka_app;
grant update (description, unit, quantity, rate) on public.boq_items to thekka_app;
grant update (member, bar_dia_mm, bar_count, cut_length_m) on public.bbs_items to thekka_app;
grant update (entry_date, material, quantity, unit, supplier) on public.material_entries to thekka_app;
grant update (entry_date, category, worker_count, daily_rate, remarks) on public.labour_entries to thekka_app;
grant update (bill_date, bill_no, supplier_name, supplier_pan, taxable_amount, vat_included) on public.vat_bills to thekka_app;
