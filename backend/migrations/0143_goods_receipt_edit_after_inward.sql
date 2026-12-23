-- 0143 -- Goods Receipt: a PO can be edited after its containers are inwarded.
-- Until now PO Number and Vendor were locked once any container was inwarded, and the dashboard hid Edit on a fully Inwarded PO.
-- Everything that points at a PO (RM pallet QRs, Inward QC, storage, the traceability report) reads the PO Number and Vendor
-- from goods_receipts live, so changing them is safe. Inwarded containers themselves still can't be changed (their pallets
-- exist); containers can be added or removed while pending, and a PO that gets a new container goes back to Partially Inwarded.
-- A receipt with inwarded containers still can't go back to Draft. Patches the live function text; re-runnable.
do $$
declare _def text; _new text; _old text;
begin
  select pg_get_functiondef('goods_receipt_save(uuid, jsonb)'::regprocedure) into _def;
  if _def is null then raise exception 'goods_receipt_save not found'; end if;
  _old := $a$    if _po <> _gr.po_number or _vendor.name is distinct from _gr.vendor_name then
      raise exception using errcode = '23503', message = 'PO Number and Vendor can''t be changed once a container has been inwarded.';
    end if;
$a$;
  if position(_old in _def) = 0 then
    if position('PO Number and Vendor can''t be changed' in _def) = 0 then
      raise notice '0143: already patched';
      return;
    end if;
    raise exception '0143: expected text not found in goods_receipt_save -- not patched';
  end if;
  _new := replace(_def, _old, '');
  execute _new;
end $$;
