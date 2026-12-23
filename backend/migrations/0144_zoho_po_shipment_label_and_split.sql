-- 0144 -- Zoho PO sync: read "Shipment:" as well as "Container:", split lists separated by spaces, and the "Trays/40HQ" / "Combo boxes/40HQ" lines.
-- CIPO-00618 listed its containers as "Shipment: AA4, AA5, AA6, AA7 AA8, AA9". The sync only knew "Container:", so it found no
-- container on the line ("fill in its Shipment Number") and the missing containers (AA7, AA8, AA9) never appeared.
--   1. zoho_desc_value(_, 'Container') now also reads Containers / Shipment / Shipments (optionally "No." / "Number" / "#").
--      Everything that reads the container list goes through this, so the live function needs no rewrite for it.
--   2. A list such as "AA7 AA8" (space only) is split into two containers, as well as "&", ",", ";", "+" and "and".
--   3. The US factory now splits a tray line's container list into one entry per container (it was Falcon only).
--   4. Pallets per container also come from "Trays/40HQ" / "Combo boxes/40HQ" (the lines on the Zoho tray POs), not only
--      "Pcs/40HQ" / "Combo/40HQ".  With neither, the pallets are still split evenly, as before.
-- Patches the live function text (never a pasted copy). Each text anchor is checked; a missing one is reported, not guessed.
-- After running: open the PO in Zoho and save it again (or use the sync's resend) so the PO is read again.
create or replace function zoho_desc_value(_desc text, _label text) returns text
  language sql immutable as $$
  select nullif(btrim((regexp_match(coalesce(_desc, ''),
    '(?im)^\s*' || case when lower(btrim(_label)) = 'container'
                        then '(?:containers?|shipments?)(?:\s*(?:no\.?|number|#))?'
                        else _label end
    || '\s*:\s*([^\r\n]+)'))[1]), '')
$$;

do $$
declare _def text; _new text; _n int := 0;
begin
  select pg_get_functiondef(p.oid) into _def from pg_proc p where p.proname = 'zoho_upsert_purchase_order' order by length(pg_get_functiondef(p.oid)) desc limit 1;
  if _def is null then raise exception '0144: zoho_upsert_purchase_order not found'; end if;
  _new := _def;

  if position($a$'\s*(?:&|,|;|\+|\sAND\s)\s*'$a$ in _new) > 0 then
    _new := replace(_new, $a$'\s*(?:&|,|;|\+|\sAND\s)\s*'$a$, $a$'\s*(?:&|,|;|\+|\sAND\s)\s*|\s+'$a$); _n := _n + 1;
  elsif position($a$|\s+'$a$ in _new) = 0 then
    raise notice '0144: container split text not found (not changed)';
  end if;

  if position($a$zoho_desc_value(_desc, 'Pcs/40HQ')$a$ in _new) > 0 and position('Trays/40HQ' in _new) = 0 then
    _new := replace(_new, $a$zoho_desc_value(_desc, 'Pcs/40HQ')$a$, $a$coalesce(zoho_desc_value(_desc, 'Pcs/40HQ'), zoho_desc_value(_desc, 'Trays/40HQ'))$a$); _n := _n + 1;
  end if;
  if position($a$zoho_desc_value(_desc, 'Combo/40HQ')$a$ in _new) > 0 and position('Combo boxes/40HQ' in _new) = 0 then
    _new := replace(_new, $a$zoho_desc_value(_desc, 'Combo/40HQ')$a$, $a$coalesce(zoho_desc_value(_desc, 'Combo/40HQ'), zoho_desc_value(_desc, 'Combo boxes/40HQ'))$a$); _n := _n + 1;
  end if;

  -- Containers were only split for Falcon; the US factory's tray POs list several containers on one line too.
  if position($a$if _unit_product = 'falcon' and sku_family(_sku.category) = 'tray' and _shipment_raw <> ''$a$ in _new) > 0 then
    _new := replace(_new, $a$if _unit_product = 'falcon' and sku_family(_sku.category) = 'tray' and _shipment_raw <> ''$a$,
                          $a$if sku_family(_sku.category) = 'tray' and _shipment_raw <> ''$a$); _n := _n + 1;
  end if;

  if _new = _def then
    raise notice '0144: zoho_upsert_purchase_order unchanged (already patched, or text differs)';
  else
    execute _new;
    raise notice '0144: patched % place(s) in zoho_upsert_purchase_order', _n;
  end if;
end $$;
