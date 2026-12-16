-- 0131 -- Inventory > Update Stock is no longer open to everyone who can create/edit Inventory.
--
-- A new permission row, "inventory_update_stock" (Setup > Users > Factory > "Inventory -- Update Stock"). Only the Edit box is
-- used: tick it for a user and that person may use Update Stock. Admins get it ticked here; every other user starts without it
-- (a user with no row has no Edit), so after this runs Update Stock is admin-only until an admin ticks it for someone.
-- The Update Stock button and POST /api/v1/inventory/update-stock both check it. "Add Non-PO Items" and the rest of Inventory
-- keep their existing permissions. Safe to run again.

-- 1. admins start with the permission (never overwrites a row that already exists) -------------------------------------
insert into module_permissions (user_id, module, can_view, can_create, can_edit, can_delete, can_approve, can_fill_section)
select u.id, 'inventory_update_stock', true, true, true, true, true, true from app_users u where u.is_admin
on conflict (user_id, module) do nothing;

-- 2. the bootstrap the frontend reads at sign-in now includes the new module ---------------------------------------------
-- NOTE: migration 0088 renamed portfolio_access.access_us_factory -> access_falcon, so this must read/return access_falcon.
-- (A copy of this function that still said access_us_factory made sign-in fail with: record "_pa" has no field "access_us_factory".)
create or replace function app_bootstrap() returns jsonb
  language plpgsql security definer set search_path = public
as $$
declare
  _claims jsonb := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb);
  _sub uuid := nullif(_claims->>'sub', '')::uuid;
  _email text := lower(btrim(coalesce(_claims->>'email', '')));
  _u app_users%rowtype;
  _pa portfolio_access%rowtype;
  _perms jsonb := '{}'::jsonb;
  _m text;
  _p module_permissions%rowtype;
begin
  if _sub is null or _email = '' then
    raise exception using errcode = '42501', message = 'Not signed in.';
  end if;
  select * into _pa from portfolio_access where lower(email) = _email;
  select * into _u from app_users where lower(email) = _email and is_active;
  if _u.id is not null then
    if _u.auth_user_id is distinct from _sub then
      begin
        update app_users set auth_user_id = _sub where id = _u.id;
      exception when unique_violation then
        null;  -- another row already claims this auth user; email matching still works
      end;
    end if;
    foreach _m in array array['inward_vehicle_inspection', 'inward_qc', 'rm_qr_generation', 'rm_storage', 'material_consumption', 'production', 'ipqc', 'rqc', 'fg_qr_generation', 'fg_storage', 'customer_shipment', 'shipment_picking', 'outward_vehicle_inspection', 'machine_downtime', 'goods_receipt', 'factory_rm_storage', 'factory_material_consumption', 'factory_production', 'factory_rqc_fg_qr', 'factory_fg_storage', 'factory_goods_outward', 'inventory', 'shift_record', 'inventory_update_stock']::text[] loop
      select * into _p from module_permissions where user_id = _u.id and module = _m;
      _perms := _perms || jsonb_build_object(_m, case when _p.id is null then
        jsonb_build_object('can_view', true, 'can_create', false, 'can_edit', false, 'can_delete', false, 'can_approve', false, 'can_fill_section', false)
      else
        jsonb_build_object('can_view', _p.can_view, 'can_create', _p.can_create, 'can_edit', _p.can_edit,
                           'can_delete', _p.can_delete, 'can_approve', _p.can_approve, 'can_fill_section', _p.can_fill_section)
      end);
      _p := null;
    end loop;
  end if;
  return jsonb_build_object(
    'portfolio', jsonb_build_object('access_factory', coalesce(_pa.access_factory, false), 'access_falcon', coalesce(_pa.access_falcon, false)),
    'me', case when _u.id is null then null else jsonb_build_object(
      'user_id', _u.id, 'email', _u.email, 'full_name', _u.full_name, 'is_admin', coalesce(_u.is_admin, false), 'permissions', _perms) end
  );
end;
$$;
revoke all on function app_bootstrap() from public;
grant execute on function app_bootstrap() to authenticated;

-- CHECK: who can use Update Stock now
select u.email, u.is_admin, coalesce(mp.can_edit, false) as can_update_stock
  from app_users u left join module_permissions mp on mp.user_id = u.id and mp.module = 'inventory_update_stock'
 where u.is_active order by u.is_admin desc, u.email;
