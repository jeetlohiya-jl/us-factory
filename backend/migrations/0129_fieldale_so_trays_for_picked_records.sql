-- 0129 -- Fieldale sales orders: a record that ALREADY HAS PICKS (e.g. a complete shipment) now also gets its trays reference.
-- Before, such a record returned right after the Customer PO update and never read the order lines, so its "trays" stayed blank
-- (CIPI-261204001/2/3). Pallets required, picking requests and the inspection are still never changed once there are picks.
-- Replaces zoho_upsert_sales_order from 0125. Re-runnable. After running, re-save each affected order in Zoho (or wait for the next edit).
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
  _existing customer_shipment_line_items%rowtype; _seen uuid[] := '{}'; _adopted boolean := false; _desc text; _skuname text;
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
  if not _found and _number is not null then
    -- a Goods Outward record made by hand with this SO's number as its shipment number: adopt it instead of making a duplicate
    select * into _s from customer_shipments
     where product = 'factory' and zoho_salesorder_id is null and upper(shipment_number) = upper(_number) and customer ilike '%fieldale%'
     order by created_at limit 1;
    if found then
      update customer_shipments set zoho_salesorder_id = _id where id = _s.id returning * into _s;
      _found := true; _adopted := true;
    end if;
  end if;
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
    _action := case when _adopted then 'adopted' else 'updated' end;
  end if;

  -- lines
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
      -- the line description carries "SKU: 96.25.0660 - 3D": the SKU Name is the last part
      select * into _sku from sku_codes s where s.product = 'factory' and s.is_active and upper(s.code) = _skuname limit 1;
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
    if _picked > 0 then
      -- already has picks: only the trays reference follows Zoho; pallets, requests and lines stay exactly as they are
      if found then
        update customer_shipment_line_items set po_trays = _qty::int where id = _existing.id;
        _seen := _seen || _existing.id;
        _lines := _lines + 1;
      end if;
      continue;
    end if;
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
  if _picked > 0 then
    return jsonb_build_object('action', _action, 'salesorder_number', _number, 'customer_po', _ref, 'trays', _trays_total,
                              'note', 'has picks -- only the Customer PO and the trays reference were updated');
  end if;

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
