-- 0123 -- Factory Goods Outward: Fieldale Zoho Sales Orders as PENDING Goods Outward records, and a Trailer / Truck Number
-- for the packing list. Additive and re-runnable. Factory only.
--
--   customer_shipments:  customer_po (the sales order's Reference#, the PO number Fieldale gave), sales_order_number (SO-xxxxx),
--                        zoho_salesorder_id, po_trays (trays on the order, a reference), trailer_number (printed on the packing list)
--   customer_shipment_line_items: po_trays (trays ordered on that line, a reference)
--   zoho_upsert_sales_order(_so jsonb): called by the zoho-so-sync Edge Function. Only Fieldale orders; creates/updates ONE Pending
--                        Goods Outward record per sales order (shipment number starts as the SO number -- edit it to the real one),
--                        with a line per SKU: pallets = trays / Trays per Pallet (rounded up), the trays kept as a reference.
--                        A record with picks is never changed except for its PO / trays reference. A void order deletes its
--                        record only when nothing is picked.
alter table customer_shipments add column if not exists customer_po text;
alter table customer_shipments add column if not exists sales_order_number text;
alter table customer_shipments add column if not exists zoho_salesorder_id text;
alter table customer_shipments add column if not exists po_trays integer;
alter table customer_shipments add column if not exists trailer_number text;
alter table customer_shipment_line_items add column if not exists po_trays integer;
create unique index if not exists customer_shipments_zoho_so_key on customer_shipments (product, zoho_salesorder_id) where zoho_salesorder_id is not null;

create or replace function zoho_upsert_sales_order(_so jsonb) returns jsonb
  language plpgsql security definer set search_path = public
as $$
declare
  _id text := nullif(btrim(coalesce(_so->>'salesorder_id', '')), '');
  _number text := nullif(btrim(coalesce(_so->>'salesorder_number', '')), '');
  _ref text := nullif(btrim(coalesce(_so->>'reference_number', '')), '');
  _cust_zoho text := coalesce(_so->>'customer_name', '');
  _status text := lower(coalesce(_so->>'status', ''));
  _date date := nullif(_so->>'date', '')::date;
  _cust text; _s customer_shipments%rowtype; _found boolean := false; _picked int := 0;
  _li jsonb; _sku sku_codes%rowtype; _ver sku_versions%rowtype; _item text; _qty numeric; _tpp numeric; _pal int;
  _notes text := ''; _trays_total int := 0; _lines int := 0; _line_id uuid; _action text; _container text; _yymm text := to_char(now() at time zone 'utc', 'YYMM');
  _existing customer_shipment_line_items%rowtype; _seen uuid[] := '{}';
begin
  if _id is null then return jsonb_build_object('action', 'ignored', 'reason', 'no salesorder_id'); end if;
  if _cust_zoho !~* 'fieldale' then
    return jsonb_build_object('action', 'ignored', 'reason', 'not a Fieldale order (' || _cust_zoho || ')');
  end if;
  -- the Factory customer to attach it to: the existing Fieldale customer, else the Zoho name
  select name into _cust from customers where product = 'factory' and name ilike '%fieldale%' order by is_active desc, name limit 1;
  _cust := coalesce(_cust, nullif(btrim(_cust_zoho), ''));

  select * into _s from customer_shipments where product = 'factory' and zoho_salesorder_id = _id;
  _found := found;
  if _found then select count(*) into _picked from shipment_picking_picks k join shipment_picking_requests r on r.id = k.shipment_picking_request_id where r.customer_shipment_id = _s.id; end if;

  -- void / cancelled: remove the pending record, never one with picks
  if _status in ('void', 'cancelled', 'canceled') then
    if _found and _picked = 0 then
      delete from outward_vehicle_inspections where customer_shipment_id = _s.id;
      delete from shipment_picking_requests where customer_shipment_id = _s.id;
      delete from customer_shipments where id = _s.id;
      return jsonb_build_object('action', 'deleted', 'salesorder_number', _number);
    end if;
    return jsonb_build_object('action', 'ignored', 'reason', 'order is ' || _status || case when _found then ' but already has picks -- left as is' else '' end);
  end if;
  if _status in ('draft', 'pending_approval') then
    return jsonb_build_object('action', 'ignored', 'reason', 'order is ' || _status || ' (waiting for it to be confirmed)');
  end if;

  if not _found then
    _container := 'US-CTN-' || _yymm || '-' || lpad(factory_next_seq('cs_container')::text, 4, '0');
    insert into customer_shipments (product, shipment_number, container_number, customer, customer_po, sales_order_number, zoho_salesorder_id,
                                    po_number, po_date)
      values ('factory', coalesce(_number, _id), _container, _cust, _ref, _number, _id, _ref, _date)
      returning * into _s;
    _action := 'created';
  else
    -- the order's own fields follow Zoho; the shipment number / container stay whatever the team has set
    update customer_shipments set customer_po = _ref, sales_order_number = _number,
           po_number = coalesce(nullif(btrim(po_number), ''), _ref), po_date = coalesce(po_date, _date)
     where id = _s.id returning * into _s;
    _action := 'updated';
  end if;

  if _picked > 0 then
    return jsonb_build_object('action', _action, 'salesorder_number', _number, 'note', 'has picks -- only the Customer PO was updated');
  end if;

  -- lines
  for _li in select * from jsonb_array_elements(coalesce(_so->'line_items', '[]'::jsonb)) loop
    _item := upper(btrim(coalesce(nullif(_li->>'sku', ''), split_part(coalesce(_li->>'name', ''), ' ', 1))));
    _qty := coalesce(nullif(regexp_replace(coalesce(_li->>'quantity', ''), '[^0-9.]', '', 'g'), '')::numeric, 0);
    if _qty <= 0 then continue; end if;
    _sku := null;
    select * into _sku from sku_codes s
      where s.product = 'factory' and s.is_active and s.sku_code is not null and s.sku_code <> ''
        and (upper(s.sku_code) = _item or upper(s.sku_code) = split_part(_item, '-', 1) or upper(s.sku_code) like _item || '-%')
      order by (upper(s.sku_code) = _item) desc, length(s.sku_code) asc limit 1;
    if _sku.id is null then
      select * into _sku from sku_codes s where s.product = 'factory' and s.is_active and upper(s.code) = split_part(upper(btrim(coalesce(_li->>'name', ''))), ' ', 1) limit 1;
    end if;
    if _sku.id is null then
      _notes := _notes || format('Skipped line "%s" (not a SKU set up in Factory). ', coalesce(_li->>'name', _item));
      continue;
    end if;
    _ver := null;
    select * into _ver from sku_versions v where v.sku_code_id = _sku.id and v.is_active
      order by (v.prod_total_pcs_per_pallet is not null) desc, v.version desc limit 1;
    _tpp := _ver.prod_total_pcs_per_pallet;
    if _tpp is null or _tpp <= 0 then
      _pal := 1;
      _notes := _notes || format('%s has no Trays per Pallet: set to 1 pallet, check it. ', _sku.code);
    else
      _pal := greatest(1, ceil(_qty / _tpp))::int;
    end if;

    select * into _existing from customer_shipment_line_items where customer_shipment_id = _s.id and sku_code_id = _sku.id and id <> all(_seen) order by created_at limit 1;
    if found then
      update customer_shipment_line_items set pallets_required = _pal, po_trays = _qty::int, sku_version_id = coalesce(sku_version_id, _ver.id),
             sku_version_snapshot = coalesce(sku_version_snapshot, _ver.version) where id = _existing.id;
      update shipment_picking_requests set pallets_required = _pal, shipment_number = _s.shipment_number, customer = _s.customer
        where customer_shipment_line_item_id = _existing.id;
      _line_id := _existing.id;
    else
      insert into customer_shipment_line_items (customer_shipment_id, sku_code_id, sku_version_id, sku_code_snapshot, sku_version_snapshot, pallets_required, po_trays)
        values (_s.id, _sku.id, _ver.id, _sku.code, _ver.version, _pal, _qty::int) returning id into _line_id;
      insert into shipment_picking_requests (product, customer_shipment_id, customer_shipment_line_item_id, shipment_number, container_number, customer,
                                             sku_code_id, sku_version_id, sku_code_snapshot, sku_version_snapshot, pallets_required, status)
        values ('factory', _s.id, _line_id, _s.shipment_number, _s.container_number, _s.customer, _sku.id, _ver.id, _sku.code, _ver.version, _pal, 'pending');
    end if;
    _seen := _seen || _line_id;
    _lines := _lines + 1;
  end loop;

  -- trays on the order (reference) = the trays of the SKU lines above
  select coalesce(sum(po_trays), 0) into _trays_total from customer_shipment_line_items where customer_shipment_id = _s.id and id = any(_seen);
  update customer_shipments set po_trays = nullif(_trays_total, 0) where id = _s.id;

  -- lines no longer on the order (nothing is picked here)
  delete from shipment_picking_requests where customer_shipment_id = _s.id and customer_shipment_line_item_id <> all(_seen);
  delete from customer_shipment_line_items where customer_shipment_id = _s.id and id <> all(_seen);

  -- the pending Outward Vehicle Inspection, like a hand-made Goods Outward record
  if not exists (select 1 from outward_vehicle_inspections where customer_shipment_id = _s.id) then
    insert into outward_vehicle_inspections (customer_shipment_id, shipment_number, customer_name, quantity, status)
      values (_s.id, _s.shipment_number, _s.customer, nullif((select sum(pallets_required) from customer_shipment_line_items where customer_shipment_id = _s.id), 0)::text, 'pending');
  else
    update outward_vehicle_inspections set quantity = nullif((select sum(pallets_required) from customer_shipment_line_items where customer_shipment_id = _s.id), 0)::text
     where customer_shipment_id = _s.id and status = 'pending';
  end if;

  return jsonb_build_object('action', _action, 'salesorder_number', _number, 'customer_po', _ref, 'trays', _trays_total, 'lines', _lines,
                            'notes', nullif(btrim(_notes), ''));
end;
$$;
revoke all on function zoho_upsert_sales_order(jsonb) from public;
grant execute on function zoho_upsert_sales_order(jsonb) to service_role;
