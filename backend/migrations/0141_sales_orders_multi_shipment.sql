-- 0141 -- Goods Outward: a packing list can cover several sales orders, and one sales order can have several packing lists.
--
-- A Goods Outward record stays the physical shipment (one pick, one truck, one packing list). What changes is its link to
-- sales orders, which becomes many-to-many through the lines:
--   sales_orders        one row per sales order (Zoho-synced or typed in): number, customer, customer PO, PO date.
--   sales_order_lines   what was ordered, trays per SKU.
--   customer_shipment_line_items.sales_order_id / ship_trays   which sales order a shipment line fills, and how many trays.
-- So  one shipment, lines from SO-1 and SO-2  = one packing list for two sales orders, and
--     SO-1 on shipment A and shipment B       = two packing lists for one sales order (partial shipments).
-- The view sales_order_summary shows ordered / on shipments / remaining trays per sales order.
-- Existing records keep working: a line with no sales order uses the shipment's own PO fields, exactly as before, and every
-- existing Zoho-synced record is backfilled below. The Zoho sales-order sync is patched (live text, never a pasted copy) so it
-- only touches the lines of ITS sales order and keeps the new tables up to date. Additive and re-runnable.

create table if not exists sales_orders (
  id                 uuid primary key default gen_random_uuid(),
  product            text not null default app_request_product(),
  sales_order_number text not null,
  customer           text not null,
  customer_po        text,
  po_date            date,
  zoho_salesorder_id text,
  shipment_created   boolean not null default false,   -- the sync already made its Goods Outward record (never recreate it)
  created_at         timestamptz not null default now()
);
create unique index if not exists uq_sales_orders_zoho on sales_orders (product, zoho_salesorder_id) where zoho_salesorder_id is not null;
create unique index if not exists uq_sales_orders_number on sales_orders (product, upper(sales_order_number), upper(customer));
create index if not exists idx_sales_orders_customer on sales_orders (product, customer);

create table if not exists sales_order_lines (
  id                uuid primary key default gen_random_uuid(),
  sales_order_id    uuid not null references sales_orders(id) on delete cascade,
  sku_code_id       uuid not null references sku_codes(id),
  sku_code_snapshot text,
  ordered_trays     integer not null default 0,
  unique (sales_order_id, sku_code_id)
);

alter table customer_shipment_line_items add column if not exists sales_order_id uuid references sales_orders(id) on delete set null;
alter table customer_shipment_line_items add column if not exists ship_trays integer;      -- trays of that sales order on THIS shipment
create index if not exists idx_cs_line_items_sales_order on customer_shipment_line_items (sales_order_id) where sales_order_id is not null;

-- Row-level security: same visibility as Goods Outward; writes go through the API (service role).
alter table sales_orders enable row level security;
alter table sales_order_lines enable row level security;
grant select on sales_orders to authenticated;
grant select on sales_order_lines to authenticated;
drop policy if exists sales_orders_select on sales_orders;
create policy sales_orders_select on sales_orders for select using (app_can('customer_shipment', 'view'));
drop policy if exists sales_orders_product_scope on sales_orders;
create policy sales_orders_product_scope on sales_orders as restrictive for all
  using (product = app_request_product()) with check (product = app_request_product());
drop policy if exists sales_order_lines_select on sales_order_lines;
create policy sales_order_lines_select on sales_order_lines for select
  using (app_can('customer_shipment', 'view') and exists (select 1 from sales_orders s where s.id = sales_order_lines.sales_order_id));

-- ---- backfill: every existing record that already carries a sales order number ----------------------------------------------
insert into sales_orders (product, sales_order_number, customer, customer_po, po_date, zoho_salesorder_id, shipment_created)
select s.product, s.sales_order_number, min(s.customer), min(s.customer_po), min(s.po_date), min(s.zoho_salesorder_id), bool_or(s.zoho_salesorder_id is not null)
  from customer_shipments s
 where s.sales_order_number is not null and btrim(s.sales_order_number) <> ''
 group by s.product, s.sales_order_number
on conflict do nothing;

update customer_shipment_line_items li
   set sales_order_id = so.id,
       ship_trays = coalesce(li.ship_trays, li.po_trays)
  from customer_shipments s, sales_orders so
 where s.id = li.customer_shipment_id and li.sales_order_id is null
   and so.product = s.product and upper(so.sales_order_number) = upper(s.sales_order_number) and upper(so.customer) = upper(s.customer);

insert into sales_order_lines (sales_order_id, sku_code_id, sku_code_snapshot, ordered_trays)
select li.sales_order_id, li.sku_code_id, min(li.sku_code_snapshot), coalesce(sum(li.po_trays), 0)
  from customer_shipment_line_items li
 where li.sales_order_id is not null and li.sku_code_id is not null and li.po_trays is not null
 group by li.sales_order_id, li.sku_code_id
on conflict (sales_order_id, sku_code_id) do nothing;

-- ---- fulfilment views --------------------------------------------------------------------------------------------------------
drop view if exists sales_order_summary cascade;
drop view if exists sales_order_line_summary cascade;
create view sales_order_line_summary with (security_invoker = true) as
select l.sales_order_id, l.sku_code_id, l.sku_code_snapshot as sku_code, l.ordered_trays,
       coalesce(a.alloc, 0)::int as on_shipments_trays,
       greatest(l.ordered_trays - coalesce(a.alloc, 0), 0)::int as remaining_trays
  from sales_order_lines l
  left join (select li.sales_order_id, li.sku_code_id, sum(coalesce(li.ship_trays, li.po_trays, 0)) as alloc
               from customer_shipment_line_items li where li.sales_order_id is not null group by 1, 2) a
         on a.sales_order_id = l.sales_order_id and a.sku_code_id = l.sku_code_id;

create view sales_order_summary with (security_invoker = true) as
select o.id, o.product, o.sales_order_number, o.customer, o.customer_po, o.po_date, o.zoho_salesorder_id, o.created_at,
       coalesce((select sum(ordered_trays) from sales_order_lines l where l.sales_order_id = o.id), 0)::int as ordered_trays,
       coalesce((select sum(coalesce(li.ship_trays, li.po_trays, 0)) from customer_shipment_line_items li where li.sales_order_id = o.id), 0)::int as on_shipments_trays,
       (select count(distinct li.customer_shipment_id) from customer_shipment_line_items li where li.sales_order_id = o.id)::int as shipment_count,
       (select string_agg(distinct s.shipment_number, ', ') from customer_shipment_line_items li join customer_shipments s on s.id = li.customer_shipment_id where li.sales_order_id = o.id) as shipment_numbers
  from sales_orders o;
grant select on sales_order_summary to authenticated;
grant select on sales_order_line_summary to authenticated;

-- ---- a Zoho order's ordered quantities, kept up to date even when its trays now sit on another record -------------------------
create or replace function sales_order_refresh_from_zoho(_so jsonb) returns uuid
  language plpgsql security definer set search_path = public
as $$
declare
  _id text := nullif(btrim(coalesce(_so->>'salesorder_id', '')), '');
  _number text := nullif(btrim(coalesce(_so->>'salesorder_number', '')), '');
  _ref text := nullif(btrim(coalesce(_so->>'reference_number', '')), '');
  _date date := nullif(_so->>'date', '')::date;
  _soid uuid; _li jsonb; _sku sku_codes%rowtype; _item text; _qty numeric; _desc text; _skuname text; _seen uuid[] := '{}';
begin
  select id into _soid from sales_orders where product = 'factory' and zoho_salesorder_id = _id;
  if _soid is null then return null; end if;
  update sales_orders set sales_order_number = coalesce(_number, sales_order_number), customer_po = coalesce(_ref, customer_po), po_date = coalesce(po_date, _date) where id = _soid;
  for _li in select * from jsonb_array_elements(coalesce(_so->'line_items', '[]'::jsonb)) loop
    _item := upper(btrim(coalesce(nullif(_li->>'sku', ''), split_part(coalesce(_li->>'name', ''), ' ', 1))));
    _desc := coalesce(_li->>'description', '');
    _skuname := upper(btrim(coalesce((regexp_match(_desc, 'SKU:\s*[^\s-]+(?:\.[^\s-]+)*\s*-\s*([A-Za-z0-9]+)'))[1], '')));
    _qty := coalesce(nullif(regexp_replace(coalesce(_li->>'quantity', ''), '[^0-9.]', '', 'g'), '')::numeric, 0);
    if _qty <= 0 then continue; end if;
    _sku := null;
    select * into _sku from sku_codes s
      where s.product = 'factory' and s.is_active and s.sku_code is not null and s.sku_code <> ''
        and (upper(s.sku_code) = _item or upper(s.sku_code) = btrim(split_part(_item, '-', 1)) or upper(s.sku_code) like _item || '-%')
      order by (upper(s.sku_code) = _item) desc, length(s.sku_code) asc limit 1;
    if _sku.id is null then
      select * into _sku from sku_codes s where s.product = 'factory' and s.is_active and upper(s.code) = split_part(upper(btrim(coalesce(_li->>'name', ''))), ' ', 1) limit 1;
    end if;
    if _sku.id is null and _skuname <> '' then
      select * into _sku from sku_codes s where s.product = 'factory' and s.is_active and upper(s.code) = _skuname limit 1;
    end if;
    if _sku.id is null then continue; end if;
    insert into sales_order_lines (sales_order_id, sku_code_id, sku_code_snapshot, ordered_trays) values (_soid, _sku.id, _sku.code, _qty::int)
      on conflict (sales_order_id, sku_code_id) do update
        set ordered_trays = case when _sku.id = any(_seen) then sales_order_lines.ordered_trays + excluded.ordered_trays else excluded.ordered_trays end,
            sku_code_snapshot = excluded.sku_code_snapshot;
    _seen := _seen || _sku.id;
  end loop;
  return _soid;
end;
$$;
revoke all on function sales_order_refresh_from_zoho(jsonb) from public;

-- ---- patch the live Zoho sales-order sync --------------------------------------------------------------------------------------
do $$
declare _def text; _new text;
  function_marker constant text := 'sales_order_refresh_from_zoho(';
begin
  select pg_get_functiondef(p.oid) into _def from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'zoho_upsert_sales_order' limit 1;
  if _def is null then raise exception 'zoho_upsert_sales_order not found'; end if;
  if position(function_marker in _def) > 0 then raise notice 'zoho_upsert_sales_order already patched'; return; end if;
  _new := _def;

  -- helper to apply one exact replacement or stop
  -- 1. variables
  if position($a$_adopted boolean := false; _desc text; _skuname text;$a$ in _new) = 0 then raise exception 'patch 1 anchor not found'; end if;
  _new := replace(_new, $a$_adopted boolean := false; _desc text; _skuname text;$a$, $a$_adopted boolean := false; _desc text; _skuname text; _so_id uuid; _so_seen uuid[] := '{}';$a$);

  -- 2. the order's trays were moved to another record: refresh the sales order only, never recreate the record
  if position($a$  if _found then select count(*) into _picked from shipment_picking_picks k$a$ in _new) = 0 then raise exception 'patch 2 anchor not found'; end if;
  _new := replace(_new, $a$  if _found then select count(*) into _picked from shipment_picking_picks k$a$,
$a$  if not _found and _status not in ('void', 'cancelled', 'canceled', 'draft', 'pending_approval')
     and exists (select 1 from sales_orders where product = 'factory' and zoho_salesorder_id = _id and shipment_created) then
    perform sales_order_refresh_from_zoho(_so);
    return jsonb_build_object('action', 'updated', 'salesorder_number', _number, 'note', 'its trays are on another Goods Outward record -- only the sales order was refreshed');
  end if;
  if _found then select count(*) into _picked from shipment_picking_picks k$a$);

  -- 3. void: a record that also carries other sales orders is not deleted
  if position($a$    _released := goods_outward_release_and_delete(_s.id);$a$ in _new) = 0 then raise exception 'patch 3 anchor not found'; end if;
  _new := replace(_new, $a$    _released := goods_outward_release_and_delete(_s.id);$a$,
$a$    if exists (select 1 from customer_shipment_line_items li where li.customer_shipment_id = _s.id and li.sales_order_id is not null
                and li.sales_order_id is distinct from (select id from sales_orders where product = 'factory' and zoho_salesorder_id = _id)) then
      return jsonb_build_object('action', 'ignored', 'reason', 'order is ' || _status || ' but its Goods Outward record also carries other sales orders -- remove this order there');
    end if;
    _released := goods_outward_release_and_delete(_s.id);$a$);

  -- 4. the sales order header, before the lines
  if position($a$  -- lines
  for _li in select * from jsonb_array_elements(coalesce(_so->'line_items', '[]'::jsonb)) loop$a$ in _new) = 0 then raise exception 'patch 4 anchor not found'; end if;
  _new := replace(_new, $a$  -- lines
  for _li in select * from jsonb_array_elements(coalesce(_so->'line_items', '[]'::jsonb)) loop$a$,
$a$  insert into sales_orders (product, sales_order_number, customer, customer_po, po_date, zoho_salesorder_id, shipment_created)
    values ('factory', coalesce(_number, _id), _cust, _ref, _date, _id, true)
    on conflict (product, zoho_salesorder_id) where zoho_salesorder_id is not null
    do update set sales_order_number = excluded.sales_order_number, customer_po = excluded.customer_po,
                  po_date = coalesce(sales_orders.po_date, excluded.po_date), customer = excluded.customer, shipment_created = true
    returning id into _so_id;
  -- lines
  for _li in select * from jsonb_array_elements(coalesce(_so->'line_items', '[]'::jsonb)) loop$a$);

  -- 5. ordered quantity per SKU
  if position($a$    _ver := null;
    select * into _ver from sku_versions v where v.sku_code_id = _sku.id and v.is_active$a$ in _new) = 0 then raise exception 'patch 5 anchor not found'; end if;
  _new := replace(_new, $a$    _ver := null;
    select * into _ver from sku_versions v where v.sku_code_id = _sku.id and v.is_active$a$,
$a$    insert into sales_order_lines (sales_order_id, sku_code_id, sku_code_snapshot, ordered_trays) values (_so_id, _sku.id, _sku.code, _qty::int)
      on conflict (sales_order_id, sku_code_id) do update
        set ordered_trays = case when _sku.id = any(_so_seen) then sales_order_lines.ordered_trays + excluded.ordered_trays else excluded.ordered_trays end,
            sku_code_snapshot = excluded.sku_code_snapshot;
    _so_seen := _so_seen || _sku.id;
    _ver := null;
    select * into _ver from sku_versions v where v.sku_code_id = _sku.id and v.is_active$a$);

  -- 6. only this order's lines are matched / updated / created
  if position($a$where customer_shipment_id = _s.id and sku_code_id = _sku.id and id <> all(_seen) order by created_at limit 1;$a$ in _new) = 0 then raise exception 'patch 6 anchor not found'; end if;
  _new := replace(_new, $a$where customer_shipment_id = _s.id and sku_code_id = _sku.id and id <> all(_seen) order by created_at limit 1;$a$,
                        $a$where customer_shipment_id = _s.id and sku_code_id = _sku.id and (sales_order_id is null or sales_order_id = _so_id) and id <> all(_seen) order by created_at limit 1;$a$);
  if position($a$update customer_shipment_line_items set po_trays = _qty::int where id = _existing.id;$a$ in _new) = 0 then raise exception 'patch 7 anchor not found'; end if;
  _new := replace(_new, $a$update customer_shipment_line_items set po_trays = _qty::int where id = _existing.id;$a$,
                        $a$update customer_shipment_line_items set po_trays = _qty::int, sales_order_id = _so_id where id = _existing.id;$a$);
  if position($a$update customer_shipment_line_items set pallets_required = _pal, po_trays = _qty::int,$a$ in _new) = 0 then raise exception 'patch 8 anchor not found'; end if;
  _new := replace(_new, $a$update customer_shipment_line_items set pallets_required = _pal, po_trays = _qty::int,$a$,
                        $a$update customer_shipment_line_items set pallets_required = _pal, po_trays = _qty::int, sales_order_id = _so_id, ship_trays = _qty::int,$a$);
  if position($a$insert into customer_shipment_line_items (customer_shipment_id, sku_code_id, sku_version_id, sku_code_snapshot, sku_version_snapshot, pallets_required, po_trays)
        values (_s.id, _sku.id, _ver.id, _sku.code, _ver.version, _pal, _qty::int) returning id into _line_id;$a$ in _new) = 0 then raise exception 'patch 9 anchor not found'; end if;
  _new := replace(_new, $a$insert into customer_shipment_line_items (customer_shipment_id, sku_code_id, sku_version_id, sku_code_snapshot, sku_version_snapshot, pallets_required, po_trays)
        values (_s.id, _sku.id, _ver.id, _sku.code, _ver.version, _pal, _qty::int) returning id into _line_id;$a$,
$a$insert into customer_shipment_line_items (customer_shipment_id, sku_code_id, sku_version_id, sku_code_snapshot, sku_version_snapshot, pallets_required, po_trays, sales_order_id, ship_trays)
        values (_s.id, _sku.id, _ver.id, _sku.code, _ver.version, _pal, _qty::int, _so_id, _qty::int) returning id into _line_id;$a$);

  -- 8. the record's trays reference covers every sales order on it; deletions only touch this order's own unseen lines
  if position($a$update customer_shipments set po_trays = nullif(_trays_total, 0) where id = _s.id;$a$ in _new) = 0 then raise exception 'patch 10 anchor not found'; end if;
  _new := replace(_new, $a$update customer_shipments set po_trays = nullif(_trays_total, 0) where id = _s.id;$a$,
$a$update customer_shipments set po_trays = nullif(_trays_total + coalesce((select sum(po_trays) from customer_shipment_line_items
                where customer_shipment_id = _s.id and sales_order_id is not null and sales_order_id is distinct from _so_id), 0), 0) where id = _s.id;$a$);
  if position($a$delete from shipment_picking_requests where customer_shipment_id = _s.id and customer_shipment_line_item_id <> all(_seen);
  delete from customer_shipment_line_items where customer_shipment_id = _s.id and id <> all(_seen);$a$ in _new) = 0 then raise exception 'patch 11 anchor not found'; end if;
  _new := replace(_new, $a$delete from shipment_picking_requests where customer_shipment_id = _s.id and customer_shipment_line_item_id <> all(_seen);
  delete from customer_shipment_line_items where customer_shipment_id = _s.id and id <> all(_seen);$a$,
$a$delete from shipment_picking_requests where customer_shipment_id = _s.id and customer_shipment_line_item_id in
    (select id from customer_shipment_line_items where customer_shipment_id = _s.id and (sales_order_id is null or sales_order_id = _so_id) and id <> all(_seen));
  delete from customer_shipment_line_items where customer_shipment_id = _s.id and (sales_order_id is null or sales_order_id = _so_id) and id <> all(_seen);$a$);

  execute _new;
  raise notice 'zoho_upsert_sales_order patched';
end $$;
