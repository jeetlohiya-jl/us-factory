-- 0138 -- ANY signed-in app user can read (and so print labels for) the FG pallets / QR batches made by Shift Records.
-- 0137 required Shift Record View; the factory wants every user to be able to print Shift Record QRs, so the rule is now
-- "any provisioned app user". Still limited to FG pallets / batches that belong to a shift record; the product-scope
-- restrictive policy still applies. The lookup goes through a SECURITY DEFINER helper because shift_records itself is
-- only readable with Shift Record View. Additive, re-runnable, no data changed.
create or replace function shift_record_owns_qr_generation(_qr_generation_id uuid) returns boolean
  language sql stable security definer set search_path = public
as $$
  select app_user_id() is not null
     and exists (select 1 from shift_records s where s.qr_generation_id = _qr_generation_id);
$$;
revoke all on function shift_record_owns_qr_generation(uuid) from public;
grant execute on function shift_record_owns_qr_generation(uuid) to authenticated;

drop policy if exists pallets_select_shift_record on pallets;
create policy pallets_select_shift_record on pallets for select
  using (pallet_type = 'fg' and shift_record_owns_qr_generation(source_qr_generation_id));

drop policy if exists qr_generation_records_select_shift_record on qr_generation_records;
create policy qr_generation_records_select_shift_record on qr_generation_records for select
  using (qr_type = 'fg' and shift_record_owns_qr_generation(id));
