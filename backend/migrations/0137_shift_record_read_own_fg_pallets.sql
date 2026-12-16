-- 0137 -- Shift Record users can read the FG pallets / QR batches their own Shift Records generated.
-- Why: the Shift Record screen reads `pallets` and `qr_generation_records` to show the "Print labels" buttons after
-- "Generate FG QRs". Those tables are only readable with View on FG QR Generation / FG Storage, so a user who only has
-- Shift Record access could generate QRs but saw no pallets and no print buttons (no error).
-- Fix: two ADDITIVE select policies (permissive policies are OR-ed; the product-scope restrictive policy still applies).
-- They expose only rows linked to a shift record (qr_generation_id), never other pallets. Nothing is removed or changed.
drop policy if exists pallets_select_shift_record on pallets;
create policy pallets_select_shift_record on pallets for select
  using (
    pallet_type = 'fg'
    and app_can('shift_record', 'view')
    and exists (select 1 from shift_records s where s.qr_generation_id = pallets.source_qr_generation_id)
  );

drop policy if exists qr_generation_records_select_shift_record on qr_generation_records;
create policy qr_generation_records_select_shift_record on qr_generation_records for select
  using (
    qr_type = 'fg'
    and app_can('shift_record', 'view')
    and exists (select 1 from shift_records s where s.qr_generation_id = qr_generation_records.id)
  );
