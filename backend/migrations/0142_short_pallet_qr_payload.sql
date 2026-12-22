-- 0142 -- Pallet QR codes carry just the pallet number.
-- The long JSON payload ({"t":..., "id":..., "shipment":..., "sku":...}) made a dense code that is slow to scan on small labels.
-- Every scan path (pallet_service._parse_scan_payload, the Goods Outward lookup) already resolves a bare pallet number, so labels
-- printed from now on use the short form. Codes already printed keep working. Re-runnable.
update pallets set qr_payload = display_id
 where qr_payload is not null and qr_payload like '{%' and display_id is not null;
