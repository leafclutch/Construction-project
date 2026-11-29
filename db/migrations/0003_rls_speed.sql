-- Faster row security. 0001 called private.can(org_id, project_id, perm) once per row
-- (~0.5 ms each: a 5,000-row labour list took 2.3 s, the Site Hub summary 4.6 s). Now each
-- policy asks once per query (the `select` makes it an InitPlan) and compares columns.
-- Same rules as private.can:
--   owner/admin of an active firm: everything in that firm (by org_id, so it also covers a
--     project inserted in the same statement, which a lookup in projects would not see);
--   site staff: projects they are in, with that permission toggle. Matching on project_id is
--     safe: the composite FK (project_id, org_id) -> projects(id, org_id) ties it to its firm.

create function private.admin_orgs()
returns setof uuid language sql stable security definer set search_path = '' as $$
  select m.org_id from public.memberships m
  join public.organizations o on o.id = m.org_id
  where m.user_id = app.user_id() and m.active and o.status = 'active' and m.role in ('owner', 'admin');
$$;

-- p_perm null = may open the project at all.
create function private.staff_projects(p_perm text default null)
returns setof uuid language sql stable security definer set search_path = '' as $$
  select pm.project_id from public.project_members pm
  join public.memberships m on m.org_id = pm.org_id and m.user_id = pm.user_id
  join public.organizations o on o.id = pm.org_id
  where pm.user_id = app.user_id() and m.active and o.status = 'active'
    and (p_perm is null or p_perm = any (pm.permissions));
$$;

grant execute on function private.admin_orgs(), private.staff_projects(text) to thekka_app;

drop policy project_select on public.projects;
create policy project_select on public.projects for select to thekka_app
  using (org_id in (select private.admin_orgs()) or id in (select private.staff_projects()) or (select private.is_platform_admin()));

drop policy finance_select on public.project_finance;
create policy finance_select on public.project_finance for select to thekka_app
  using (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('money.view')) or (select private.is_platform_admin()));

drop policy labour_select on public.labour_entries;
drop policy labour_insert on public.labour_entries;
drop policy labour_update on public.labour_entries;
drop policy labour_delete on public.labour_entries;
create policy labour_select on public.labour_entries for select to thekka_app
  using (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('labour.view')) or (select private.is_platform_admin()));
create policy labour_insert on public.labour_entries for insert to thekka_app
  with check (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('labour.add')));
create policy labour_update on public.labour_entries for update to thekka_app
  using (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('labour.edit'))) with check (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('labour.edit')));
create policy labour_delete on public.labour_entries for delete to thekka_app
  using (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('labour.delete')));

drop policy material_select on public.material_entries;
drop policy material_insert on public.material_entries;
drop policy material_update on public.material_entries;
drop policy material_delete on public.material_entries;
create policy material_select on public.material_entries for select to thekka_app
  using (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('materials.view')) or (select private.is_platform_admin()));
create policy material_insert on public.material_entries for insert to thekka_app
  with check (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('materials.add')));
create policy material_update on public.material_entries for update to thekka_app
  using (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('materials.edit'))) with check (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('materials.edit')));
create policy material_delete on public.material_entries for delete to thekka_app
  using (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('materials.delete')));

drop policy vat_select on public.vat_bills;
drop policy vat_insert on public.vat_bills;
drop policy vat_update on public.vat_bills;
drop policy vat_delete on public.vat_bills;
create policy vat_select on public.vat_bills for select to thekka_app
  using (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('bills.view')) or (select private.is_platform_admin()));
create policy vat_insert on public.vat_bills for insert to thekka_app
  with check (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('bills.add')));
create policy vat_update on public.vat_bills for update to thekka_app
  using (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('bills.edit'))) with check (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('bills.edit')));
create policy vat_delete on public.vat_bills for delete to thekka_app
  using (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('bills.delete')));

drop policy bbs_select on public.bbs_items;
drop policy bbs_insert on public.bbs_items;
drop policy bbs_update on public.bbs_items;
drop policy bbs_delete on public.bbs_items;
create policy bbs_select on public.bbs_items for select to thekka_app
  using (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('steel.view')) or (select private.is_platform_admin()));
create policy bbs_insert on public.bbs_items for insert to thekka_app
  with check (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('steel.add')));
create policy bbs_update on public.bbs_items for update to thekka_app
  using (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('steel.edit'))) with check (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('steel.edit')));
create policy bbs_delete on public.bbs_items for delete to thekka_app
  using (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('steel.delete')));

drop policy boq_select on public.boq_items;
drop policy boq_insert on public.boq_items;
drop policy boq_update on public.boq_items;
drop policy boq_delete on public.boq_items;
create policy boq_select on public.boq_items for select to thekka_app
  using (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('boq.view')) or (select private.is_platform_admin()));
create policy boq_insert on public.boq_items for insert to thekka_app
  with check (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('boq.add')));
create policy boq_update on public.boq_items for update to thekka_app
  using (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('boq.edit'))) with check (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('boq.edit')));
create policy boq_delete on public.boq_items for delete to thekka_app
  using (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('boq.delete')));

drop policy drawing_select on public.drawings;
drop policy drawing_insert on public.drawings;
drop policy drawing_update on public.drawings;
drop policy drawing_delete on public.drawings;
create policy drawing_select on public.drawings for select to thekka_app
  using (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('drawings.view')) or (select private.is_platform_admin()));
create policy drawing_insert on public.drawings for insert to thekka_app
  with check (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('drawings.add')));
create policy drawing_update on public.drawings for update to thekka_app
  using (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('drawings.add'))) with check (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('drawings.add')));
create policy drawing_delete on public.drawings for delete to thekka_app
  using (org_id in (select private.admin_orgs()) or project_id in (select private.staff_projects('drawings.delete')));
