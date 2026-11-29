-- The functions the server calls for things RLS can't express: logging in, sessions,
-- creating accounts, notifications. SECURITY DEFINER (they run as the owner), so each one
-- checks the caller (app.user_id()) itself. The server hashes passwords (argon2id) and
-- passes only the hash; plain passwords never reach the database.
--
-- Errors: 42501 = not allowed, 22023 = invalid input, P0002 = not found,
-- 23505 on users.email = email already has an account.

-- ---------------------------------------------------------------------------
-- Login and sessions
-- ---------------------------------------------------------------------------

create function app.login_lookup(p_email text)
returns table (user_id uuid, password_hash text)
language sql stable security definer set search_path = '' as $$
  select u.id, u.password_hash from public.users u where u.email = lower(btrim(p_email));
$$;

create function app.session_create(p_user uuid, p_token_hash bytea, p_user_agent text)
returns void language sql security definer set search_path = '' as $$
  delete from public.sessions where user_id = p_user and expires_at < now();
  insert into public.sessions (token_hash, user_id, expires_at, user_agent)
  values (p_token_hash, p_user, now() + interval '30 days', left(p_user_agent, 300));
$$;

-- Who holds this session token, and whether they still have a temporary password.
-- Sliding expiry: each use (at most hourly) pushes it 30 days out.
create function app.session_user(p_token_hash bytea)
returns table (user_id uuid, must_change_password boolean)
language sql security definer set search_path = '' as $$
  with touched as (
    update public.sessions set last_seen_at = now(), expires_at = now() + interval '30 days'
    where token_hash = p_token_hash and expires_at > now() and last_seen_at < now() - interval '1 hour'
  )
  select s.user_id, p.must_change_password
  from public.sessions s join public.profiles p on p.id = s.user_id
  where s.token_hash = p_token_hash and s.expires_at > now();
$$;

create function app.session_delete(p_token_hash bytea)
returns void language sql security definer set search_path = '' as $$
  delete from public.sessions where token_hash = p_token_hash;
$$;

-- New own password: clears the first-login flag and logs out every other device.
create function app.change_own_password(p_hash text, p_keep_token_hash bytea)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if app.user_id() is null then
    raise exception 'Log in again.' using errcode = '42501';
  end if;
  update public.users set password_hash = p_hash where id = app.user_id();
  update public.profiles set must_change_password = false where id = app.user_id();
  delete from public.sessions where user_id = app.user_id() and token_hash <> p_keep_token_hash;
end;
$$;

-- ---------------------------------------------------------------------------
-- Accounts (were the `accounts` Edge Function). New logins get a temporary password
-- and must set their own on first login.
-- ---------------------------------------------------------------------------

create function private.new_account(p_email text, p_full_name text, p_hash text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
begin
  if char_length(btrim(p_full_name)) not between 1 and 120 then
    raise exception 'Check the name.' using errcode = '22023';
  end if;
  insert into public.users (email, password_hash) values (lower(btrim(p_email)), p_hash) returning id into v_id;
  insert into public.profiles (id, full_name, email, must_change_password)
  values (v_id, btrim(p_full_name), lower(btrim(p_email)), true);
  return v_id;
end;
$$;
revoke execute on function private.new_account(text, text, text) from thekka_app;

-- The caller's role in an active firm, if they are an active member.
create function private.my_role(p_org uuid)
returns public.member_role language sql stable security definer set search_path = '' as $$
  select m.role from public.memberships m join public.organizations o on o.id = m.org_id
  where m.org_id = p_org and m.user_id = app.user_id() and m.active and o.status = 'active';
$$;

-- Super admin: a firm and its owner login.
create function app.create_firm(p_firm_name text, p_owner_name text, p_owner_email text, p_hash text)
returns table (org_id uuid, user_id uuid)
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid;
  v_user uuid;
begin
  if not private.is_platform_admin() then
    raise exception 'Only Thekka admins can create firms.' using errcode = '42501';
  end if;
  v_user := private.new_account(p_owner_email, p_owner_name, p_hash);
  insert into public.organizations (name) values (btrim(p_firm_name)) returning id into v_org;
  insert into public.memberships (org_id, user_id, role) values (v_org, v_user, 'owner');
  return query select v_org, v_user;
end;
$$;

create function app.set_firm_status(p_org uuid, p_status public.org_status)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not private.is_platform_admin() then
    raise exception 'Only Thekka admins can change a firm.' using errcode = '42501';
  end if;
  update public.organizations set status = p_status where id = p_org;
  if not found then
    raise exception 'Firm not found.' using errcode = 'P0002';
  end if;
end;
$$;

-- Owner/admin: a staff login, optionally straight onto a project with permissions.
-- Only the owner adds admins.
create function app.create_staff(
  p_org uuid, p_full_name text, p_email text, p_role public.member_role, p_hash text,
  p_project uuid default null, p_permissions text[] default '{}'
)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_caller public.member_role := private.my_role(p_org);
  v_user uuid;
begin
  if v_caller is null or v_caller = 'site_staff' then
    raise exception 'Only the firm owner or an admin can add staff.' using errcode = '42501';
  end if;
  if p_role = 'owner' then
    raise exception 'A firm has one owner.' using errcode = '22023';
  end if;
  if p_role = 'admin' and v_caller <> 'owner' then
    raise exception 'Only the firm owner can add admins.' using errcode = '42501';
  end if;
  v_user := private.new_account(p_email, p_full_name, p_hash);
  insert into public.memberships (org_id, user_id, role) values (p_org, v_user, p_role);
  if p_project is not null then
    insert into public.project_members (project_id, org_id, user_id, permissions)
    values (p_project, p_org, v_user, coalesce(p_permissions, '{}'));
  end if;
  return v_user;
end;
$$;

-- Super admin: anyone. Owner: their admins and staff. Admin: their staff.
-- The person gets a temporary password and is logged out everywhere.
create function app.reset_password(p_org uuid, p_user uuid, p_hash text)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_caller public.member_role;
  v_target public.member_role;
  v_email text;
begin
  if p_user = app.user_id() then
    raise exception 'Change your own password from My profile.' using errcode = '22023';
  end if;
  if not private.is_platform_admin() then
    v_caller := private.my_role(p_org);
    select role into v_target from public.memberships where org_id = p_org and user_id = p_user;
    if not ((v_caller = 'owner' and v_target in ('admin', 'site_staff')) or (v_caller = 'admin' and v_target = 'site_staff')) then
      raise exception 'You cannot reset this person''s password.' using errcode = '42501';
    end if;
  end if;
  update public.users set password_hash = p_hash where id = p_user returning email into v_email;
  if v_email is null then
    raise exception 'Person not found.' using errcode = 'P0002';
  end if;
  update public.profiles set must_change_password = true where id = p_user;
  delete from public.sessions where user_id = p_user;
  return v_email;
end;
$$;

-- ---------------------------------------------------------------------------
-- Notifications
-- ---------------------------------------------------------------------------

-- A shared phone may still hold the previous person's subscription for this endpoint,
-- which the new person can't see: replace it.
create function app.save_push_subscription(p_endpoint text, p_p256dh text, p_auth text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if app.user_id() is null then
    raise exception 'Log in again.' using errcode = '42501';
  end if;
  delete from public.push_subscriptions where endpoint = p_endpoint;
  insert into public.push_subscriptions (user_id, endpoint, p256dh, auth)
  values (app.user_id(), p_endpoint, p_p256dh, p_auth);
end;
$$;

-- After site staff add a record: who to notify (the firm's active owners/admins) and what
-- to say. Only for the caller's own new row, so it can't be used to read other records.
create function app.push_job(p_table text, p_id uuid)
returns table (sub_id uuid, endpoint text, p256dh text, auth text, project_name text, author_name text, row_data jsonb)
language plpgsql security definer set search_path = '' as $$
declare
  v_row jsonb;
  v_org uuid;
begin
  if p_table not in ('labour_entries', 'material_entries', 'vat_bills', 'bbs_items') then
    raise exception 'Unknown record type.' using errcode = '22023';
  end if;
  execute format('select to_jsonb(t) from public.%I t where t.id = $1', p_table) into v_row using p_id;
  if v_row is null or (v_row ->> 'created_by')::uuid is distinct from app.user_id() then
    return;
  end if;
  v_org := (v_row ->> 'org_id')::uuid;
  if private.my_role(v_org) is distinct from 'site_staff' then
    return;
  end if;
  return query
    select s.id, s.endpoint, s.p256dh, s.auth, p.name, coalesce(nullif(me.full_name, ''), me.email, 'Staff'), v_row
    from public.push_subscriptions s
    join public.memberships m on m.user_id = s.user_id and m.org_id = v_org and m.active and m.role in ('owner', 'admin')
    join public.projects p on p.id = (v_row ->> 'project_id')::uuid
    join public.profiles me on me.id = app.user_id();
end;
$$;

-- The push service said these subscriptions are gone (404/410). Only ones push_job could
-- have handed this caller: people in a firm they belong to.
create function app.push_forget(p_ids uuid[])
returns void language sql security definer set search_path = '' as $$
  delete from public.push_subscriptions s
  where s.id = any (p_ids) and exists (
    select 1 from public.memberships them join public.memberships me on me.org_id = them.org_id
    where them.user_id = s.user_id and me.user_id = app.user_id()
  );
$$;

grant execute on all functions in schema app to thekka_app;
