-- 0132 -- Factory Inventory, FG section: add HOLD TRAYS (finished trays held back for quality, not yet released). Re-runnable.
--   hold_trays : per FG SKU, the trays put on hold on Shift Records, less what Cumulative Hold records have released
--                (as FG trays or as scrap). Same "held so far" figure the Shift Record screens use. Not part of Trays in Stock.
-- The old awaiting_qr_trays column is still returned, so a screen that has not been updated yet keeps working; the new screen
-- shows Loose Trays and Hold Trays and no longer shows awaiting_qr_trays.
drop function if exists factory_fg_inventory();
create or replace function factory_fg_inventory() returns table (
  sku_code_id uuid, sku text, sku_code text, pallets_in_stock int, trays_in_stock bigint, loose_trays bigint, awaiting_qr_trays bigint,
  reserved int, available int, last_produced date, hold_trays bigint)
  language plpgsql stable security definer set search_path = public
as $$
begin
  if not app_can('inventory', 'view') then
    raise exception using errcode = '42501', message = 'You do not have permission to view Inventory.';
  end if;
  if app_product() is distinct from 'factory' then raise exception 'Only available in the Factory.'; end if;
  return query
  with st as (
    select p.sku_code_id, count(*)::int as pallets, coalesce(sum(coalesce(v.prod_total_pcs_per_pallet, 0)), 0)::bigint as trays
      from pallets p left join sku_versions v on v.id = p.sku_version_id
     where p.product = 'factory' and p.pallet_type = 'fg' and p.lifecycle_status = 'stored' and p.sku_code_id is not null
     group by p.sku_code_id),
  lo as (
    select s.fg_sku_code_id as sku_code_id, coalesce(sum(s.loose_trays), 0)::bigint as trays
      from shift_records s
     where s.product = 'factory' and s.fg_generated_at is not null and s.loose_trays > 0 and s.loose_carried_to is null and s.fg_sku_code_id is not null
     group by s.fg_sku_code_id),
  aw as (
    select s.fg_sku_code_id as sku_code_id, coalesce(sum(s.trays_produced + s.cum_hold_fg_trays), 0)::bigint as trays
      from shift_records s
     where s.product = 'factory' and s.fg_generated_at is null and s.fg_sku_code_id is not null
     group by s.fg_sku_code_id),
  hd as (
    select s.fg_sku_code_id as sku_code_id, greatest(sum(s.hold_trays - s.cum_hold_fg_trays - s.cum_hold_scrap_trays), 0)::bigint as trays
      from shift_records s
     where s.product = 'factory' and s.fg_sku_code_id is not null
     group by s.fg_sku_code_id),
  lp as (
    select s.fg_sku_code_id as sku_code_id, max(s.record_date) as d
      from shift_records s where s.product = 'factory' and s.fg_sku_code_id is not null group by s.fg_sku_code_id),
  av as (select * from factory_fg_available(null))
  select k.id, k.code, coalesce(nullif(btrim(k.sku_code), ''), k.code),
         coalesce(st.pallets, 0), coalesce(st.trays, 0) + coalesce(lo.trays, 0), coalesce(lo.trays, 0), coalesce(aw.trays, 0),
         coalesce(av.reserved, 0), coalesce(av.available, 0), lp.d, coalesce(hd.trays, 0)
    from sku_codes k
    left join st on st.sku_code_id = k.id
    left join lo on lo.sku_code_id = k.id
    left join aw on aw.sku_code_id = k.id
    left join av on av.sku_code_id = k.id
    left join lp on lp.sku_code_id = k.id
    left join hd on hd.sku_code_id = k.id
   where k.product = 'factory'
     and (coalesce(st.pallets, 0) > 0 or coalesce(lo.trays, 0) > 0 or coalesce(hd.trays, 0) > 0 or coalesce(aw.trays, 0) > 0 or coalesce(av.reserved, 0) > 0)
   order by k.code;
end;
$$;
revoke all on function factory_fg_inventory() from public;
grant execute on function factory_fg_inventory() to authenticated;
