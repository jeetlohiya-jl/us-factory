-- 0145 -- Setup > Categories, and Zoho PO sync auto-creates what is missing.
--
-- 1. `categories` table: one list of material categories. The built-in ones are seeded (is_system); new ones are
--    added from Setup > Categories (category_add) or automatically by the Zoho PO sync.
-- 2. The Zoho PO sync (zoho_upsert_purchase_order) is wrapped, not rewritten:
--      before : a PO line whose SKU is not in Setup, but whose Zoho item category can be read from the line
--               (category_name / item_category / category / "Category:" in the description / a custom field
--               named Category), gets its category created if missing and the SKU created under it.
--               With no readable category the line is skipped as before -- add that SKU in Setup > SKUs.
--      core   : the existing sync, renamed zoho_upsert_purchase_order_core and unchanged.
--      after  : if the PO's vendor is not in Setup, the vendor is created under the category of the PO's first SKU
--               and linked to the Goods Receipt. What was created is listed in the Goods Receipt's sync notes.
-- 3. zoho_backfill_missing_vendors(): run once by hand (select zoho_backfill_missing_vendors();) to create the vendors of
--    POs already synced without one (e.g. CIPO-00694's 48Forty).
-- Idempotent. Run after 0144.

create table if not exists categories (
  key text primary key,
  label text not null,
  is_system boolean not null default false,
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);
alter table categories enable row level security;
drop policy if exists categories_select on categories;
create policy categories_select on categories for select using (app_user_id() is not null);
grant select on categories to authenticated, anon;

insert into categories (key, label, is_system) values
  ('tray', 'RM', true), ('lnp_tray', 'LNP Tray', true), ('film', 'Film', true), ('pad', 'Soaker Pad', true),
  ('polybag', 'Polybag', true), ('cfb', 'CFB', true), ('glue', 'Glue', true), ('corner_protector', 'Corner Protector', true),
  ('packaging', 'Packaging', true), ('ppe', 'PPE', true), ('pallet', 'Pallets', true)
on conflict (key) do nothing;
-- also pick up any category already used by a SKU or vendor
insert into categories (key, label, is_system)
  select c, initcap(replace(c, '_', ' ')), false
  from (select category as c from sku_codes union select category from vendors) x
  where c is not null and c not in ('fnp_tray', 'fgtray', 'fg')
on conflict (key) do nothing;

-- internal: find a category by key or label (singular/plural tolerant), else create it. Returns the key.
create or replace function category_ensure(_label text) returns text
  language plpgsql security definer set search_path = public as $$
declare _l text := btrim(coalesce(_label, '')); _slug text; _key text;
begin
  if _l = '' then return null; end if;
  _slug := trim(both '_' from regexp_replace(lower(_l), '[^a-z0-9]+', '_', 'g'));
  if _slug = '' then return null; end if;
  select key into _key from categories
    where key = _slug or lower(label) = lower(_l)
       or key = regexp_replace(_slug, 's$', '') or regexp_replace(key, 's$', '') = _slug
    order by is_system desc limit 1;
  if _key is not null then return _key; end if;
  insert into categories (key, label, is_system) values (_slug, _l, false) on conflict (key) do nothing;
  return _slug;
end $$;

-- Setup > Categories "Add" button
create or replace function category_add(_label text) returns jsonb
  language plpgsql security definer set search_path = public as $$
declare _key text; _row categories%rowtype;
begin
  if not (app_can('goods_receipt', 'edit') or app_can('inward_vehicle_inspection', 'edit')) then
    raise exception 'You do not have permission to add categories.';
  end if;
  if btrim(coalesce(_label, '')) = '' then raise exception 'Enter a category name.'; end if;
  _key := category_ensure(_label);
  update categories set is_active = true where key = _key;
  select * into _row from categories where key = _key;
  return to_jsonb(_row);
end $$;

create or replace function category_set_active(_key text, _active boolean) returns void
  language plpgsql security definer set search_path = public as $$
begin
  if not (app_can('goods_receipt', 'edit') or app_can('inward_vehicle_inspection', 'edit')) then
    raise exception 'You do not have permission to change categories.';
  end if;
  update categories set is_active = _active where key = _key and not is_system;
end $$;
grant execute on function category_add(text), category_set_active(text, boolean) to authenticated, anon;

-- Zoho item category of a PO line, if the line carries one.
create or replace function zoho_line_category(_li jsonb) returns text
  language sql immutable as $$
  select nullif(btrim(coalesce(
    nullif(_li->>'category_name', ''), nullif(_li->>'item_category', ''), nullif(_li->>'category', ''),
    zoho_desc_value(coalesce(_li->>'description', ''), 'Category'),
    (select cf->>'value' from jsonb_array_elements(case when jsonb_typeof(_li->'item_custom_fields') = 'array' then _li->'item_custom_fields' else '[]'::jsonb end) cf
      where lower(coalesce(cf->>'label', cf->>'placeholder', '')) in ('category', 'item category') limit 1)
  , '')), '')
$$;

-- wrap the sync
do $$
begin
  if not exists (select 1 from pg_proc where proname = 'zoho_upsert_purchase_order_core') then
    alter function zoho_upsert_purchase_order(jsonb, text, text) rename to zoho_upsert_purchase_order_core;
  end if;
end $$;

create or replace function zoho_upsert_purchase_order(_po jsonb, _delivery_match text default 'gainesville factory', _unit_product text default 'factory')
returns jsonb
  language plpgsql security definer set search_path = public
as $$
declare
  _li jsonb; _item_code text; _cat_label text; _cat text; _code text; _name text;
  _made text[] := '{}';
  _res jsonb; _gr_id uuid; _gr goods_receipts%rowtype; _vcat text; _vid uuid; _vname text;
begin
  -- 1. create missing categories / SKUs (only when the line carries a readable category)
  for _li in select * from jsonb_array_elements(coalesce(_po->'line_items', '[]'::jsonb)) loop
    _item_code := upper(btrim(coalesce(nullif(_li->>'sku', ''), split_part(coalesce(_li->>'name', ''), ' ', 1))));
    continue when _item_code = '';
    continue when exists (
      select 1 from sku_codes s
       where s.product = _unit_product and s.is_active and s.sku_code is not null and s.sku_code <> ''
         and (upper(s.sku_code) = _item_code or upper(s.sku_code) = split_part(_item_code, '-', 1) or upper(s.sku_code) like _item_code || '-%'));
    _cat_label := zoho_line_category(_li);
    continue when _cat_label is null;
    _cat := category_ensure(_cat_label);
    continue when _cat is null;
    _name := btrim(coalesce(nullif(_li->>'name', ''), _item_code));
    _code := _name;
    if exists (select 1 from sku_codes where product = _unit_product and code = _code) then _code := _item_code || ' - ' || _name; end if;
    if exists (select 1 from sku_codes where product = _unit_product and code = _code) then continue; end if;
    insert into sku_codes (code, sku_code, category, product, is_active) values (_code, _item_code, _cat, _unit_product, true);
    _made := _made || format('Created SKU %s under category "%s" from the Zoho item (check it in Setup > SKUs).', _item_code, (select label from categories where key = _cat));
  end loop;

  -- 2. the existing sync
  _res := zoho_upsert_purchase_order_core(_po, _delivery_match, _unit_product);

  -- 3. create a missing vendor under the category of the PO's first SKU
  _gr_id := nullif(_res->>'goods_receipt_id', '')::uuid;
  if _gr_id is not null then
    select * into _gr from goods_receipts where id = _gr_id;
    _vname := btrim(coalesce(_po->>'vendor_name', ''));
    if _gr.vendor_id is null and _vname <> '' then
      select s.category into _vcat from goods_receipt_entries e join sku_codes s on s.id = e.sku_code_id
        where e.goods_receipt_id = _gr_id order by e.sort_order nulls last, e.created_at limit 1;
      if _vcat is not null then
        select id into _vid from vendors where product = _unit_product and category = _vcat and lower(name) = lower(_vname) limit 1;
        if _vid is null then
          insert into vendors (category, name, product, is_active, zoho_vendor_id)
            values (_vcat, _vname, _unit_product, true, _po->>'vendor_id') returning id into _vid;
          _made := _made || format('Created vendor "%s" under category "%s" (add its country in Setup > Vendors).', _vname, (select label from categories where key = _vcat));
        end if;
        update goods_receipts set vendor_id = _vid, vendor_name = _vname where id = _gr_id;
      end if;
    end if;
    if array_length(_made, 1) > 0 then
      update goods_receipts set zoho_sync_notes = coalesce(zoho_sync_notes, '{}') || _made where id = _gr_id;
      _res := jsonb_set(_res, '{notes}', coalesce(_res->'notes', '[]'::jsonb) || to_jsonb(_made));
    end if;
  end if;
  return _res;
end $$;

-- one-off: vendors for POs already synced without one
create or replace function zoho_backfill_missing_vendors() returns integer
  language plpgsql security definer set search_path = public as $$
declare _g record; _vcat text; _vid uuid; _n int := 0;
begin
  for _g in select id, product, vendor_name from goods_receipts
             where vendor_id is null and zoho_purchaseorder_id is not null and btrim(coalesce(vendor_name, '')) not in ('', 'Unknown vendor') loop
    select s.category into _vcat from goods_receipt_entries e join sku_codes s on s.id = e.sku_code_id
      where e.goods_receipt_id = _g.id order by e.sort_order nulls last, e.created_at limit 1;
    continue when _vcat is null;
    select id into _vid from vendors where product = _g.product and category = _vcat and lower(name) = lower(_g.vendor_name) limit 1;
    if _vid is null then
      insert into vendors (category, name, product, is_active) values (_vcat, btrim(_g.vendor_name), _g.product, true) returning id into _vid;
    end if;
    update goods_receipts set vendor_id = _vid where id = _g.id;
    _n := _n + 1;
  end loop;
  return _n;
end $$;
