-- 0140 -- Goods Receipt (Factory): shipment numbers by material instead of AUTO-####.
-- When a Zoho PO line has no "Container:" the sync used to invent AUTO-0001, AUTO-0002 ... Factory now gets a number built from
-- the material's prefix, each prefix with its own counter:  CFB0001, FILM0001, PAD0001, PSTRAPS0001, POLY0001, SWRAP0001,
-- CP0001, PLT0001, GLUE0001, BM0001, APR0001, FM0001, HN0001, HG0001, SC0001, MISC0001 ...
--  * The prefix comes from the SKU's name (PPE items all share one category) and category through the table
--    shipment_number_prefixes below (edit / add rows there if a material lands on the wrong prefix). No match -> MISC.
--  * Only Factory changes. Falcon keeps its AUTO-#### numbers and counter. Rows that already have a shipment number (real
--    container numbers, existing AUTO-#### rows, inwarded rows) are never renumbered by the sync.
--  * The app treats these numbers like the old AUTO ones (no Inward Vehicle Inspection, quick inward form): shipment_number_is_auto().
-- Patches the live function text (never a pasted copy), so nothing else in the sync changes. Re-runnable.

-- How a SKU gets its prefix. Two kinds of rule, name rules first (lowest priority number wins), then category rules, then MISC:
--   name rule      match_text is found inside the SKU name (e.g. 'shoe cover' -> SC): needed because every PPE item shares one category;
--   category rule  match_text equals the SKU category (e.g. 'cfb' -> CFB).
-- Add or change rows here if a material lands on the wrong prefix; nothing else needs changing.
create table if not exists shipment_number_prefixes (
  match_type text not null check (match_type in ('name', 'category')),
  match_text text not null,           -- lower case
  prefix     text not null,
  label      text,
  priority   int not null default 100,
  primary key (match_type, match_text)
);
insert into shipment_number_prefixes (match_type, match_text, prefix, label, priority) values
  ('name', 'stretch',          'SWRAP',   'Stretch Wrap',            10),
  ('name', 'pet strap',        'PSTRAPS', 'PET Straps',              10),
  ('name', 'strap',            'PSTRAPS', 'PET Straps',              20),
  ('name', 'corner',           'CP',      'Corner Protectors',       20),
  ('name', 'beard',            'BM',      'Beard Masks',             10),
  ('name', 'face mask',        'FM',      'Face Masks',              10),
  ('name', 'hairnet',          'HN',      'Hairnets',                10),
  ('name', 'hair net',         'HN',      'Hairnets',                10),
  ('name', 'glove',            'HG',      'Hand Gloves',             10),
  ('name', 'shoe cover',       'SC',      'Shoe Covers',             10),
  ('name', 'apron',            'APR',     'Disposable Aprons',       10),
  ('name', 'glue',             'GLUE',    'Glue & Adhesives',        30),
  ('name', 'adhesive',         'GLUE',    'Glue & Adhesives',        30),
  ('name', 'pallet',           'PLT',     'Pallets',                 50),
  ('name', 'film',             'FILM',    'Films',                   90),
  ('name', 'polybag',          'POLY',    'Polybags',                90),
  ('name', 'poly bag',         'POLY',    'Polybags',                90),
  ('name', 'corrugat',         'CFB',     'Corrugated & Combo Boxes', 90),
  ('name', 'combo box',        'CFB',     'Corrugated & Combo Boxes', 90),
  ('category', 'cfb',              'CFB',     'Corrugated & Combo Boxes', 100),
  ('category', 'corrugated',       'CFB',     'Corrugated & Combo Boxes', 100),
  ('category', 'film',             'FILM',    'Films',                   100),
  ('category', 'pad',              'PAD',     'Pads (all types)',        100),
  ('category', 'pet_straps',       'PSTRAPS', 'PET Straps',              100),
  ('category', 'polybag',          'POLY',    'Polybags',                100),
  ('category', 'stretch_wrap',     'SWRAP',   'Stretch Wrap',            100),
  ('category', 'corner_protector', 'CP',      'Corner Protectors',       100),
  ('category', 'pallet',           'PLT',     'Pallets',                 100),
  ('category', 'glue',             'GLUE',    'Glue & Adhesives',        100),
  ('category', 'beard_mask',       'BM',      'Beard Masks',             100),
  ('category', 'apron',            'APR',     'Disposable Aprons',       100),
  ('category', 'face_mask',        'FM',      'Face Masks',              100),
  ('category', 'hairnet',          'HN',      'Hairnets',                100),
  ('category', 'hand_gloves',      'HG',      'Hand Gloves',             100),
  ('category', 'shoe_covers',      'SC',      'Shoe Covers',             100),
  ('category', 'misc',             'MISC',    'Miscellaneous',           100),
  ('category', 'packaging',        'MISC',    'Miscellaneous',           100),
  ('category', 'ppe',              'MISC',    'Miscellaneous',           200)
on conflict (match_type, match_text) do nothing;
alter table shipment_number_prefixes enable row level security;
drop policy if exists shipment_number_prefixes_select on shipment_number_prefixes;
create policy shipment_number_prefixes_select on shipment_number_prefixes for select using (true);
grant select on shipment_number_prefixes to authenticated;

-- The prefix for a SKU (MISC when no rule matches).
create or replace function shipment_prefix_for(_category text, _name text default null) returns text
  language sql stable set search_path = public as $$
  select coalesce((
    select p.prefix from shipment_number_prefixes p
     where (p.match_type = 'name' and position(p.match_text in lower(coalesce(_name, ''))) > 0)
        or (p.match_type = 'category' and p.match_text = lower(btrim(coalesce(_category, ''))))
     order by (p.match_type = 'name') desc, p.priority, length(p.match_text) desc
     limit 1), 'MISC')
$$;

-- Next number for a material: PAD0001, PAD0002 ... (own counter per prefix, Factory namespace; atomic).
create or replace function shipment_auto_number(_category text, _name text default null) returns text
  language plpgsql security definer set search_path = public as $$
declare _p text := shipment_prefix_for(_category, _name);
begin
  return _p || lpad(factory_next_seq('shipment_no:' || _p)::text, 4, '0');
end;
$$;
revoke all on function shipment_auto_number(text, text) from public;

-- True for a number the system generated (AUTO-#### or <PREFIX>####): such a container has no real container number, so it skips
-- the Inward Vehicle Inspection and uses the quick inward form.
create or replace function shipment_number_is_auto(_sn text) returns boolean
  language sql stable set search_path = public as $$
  select coalesce(_sn, '') like 'AUTO-%'
      or exists (select 1 from shipment_number_prefixes p where coalesce(_sn, '') ~ ('^' || p.prefix || '[0-9]{4,}$'))
$$;

-- Patch the live Zoho sync: Factory lines with no Container get <PREFIX>####; everything else stays as it was.
do $$
declare _def text; _new text;
  _old constant text := $q$'AUTO-' || lpad(factory_next_seq(case when _unit_product = 'factory' then 'zoho_auto_shipment' else 'zoho_auto_shipment_us' end)::text, 4, '0')$q$;
  _rep constant text := $q$case when _unit_product = 'factory' then shipment_auto_number(_sku.category, _sku.code) else 'AUTO-' || lpad(factory_next_seq('zoho_auto_shipment_us')::text, 4, '0') end$q$;
begin
  select pg_get_functiondef(p.oid) into _def from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'zoho_upsert_purchase_order' limit 1;
  if _def is null then raise exception 'zoho_upsert_purchase_order not found'; end if;
  if position('shipment_auto_number(' in _def) > 0 then raise notice 'zoho_upsert_purchase_order already patched'; return; end if;
  if position(_old in _def) = 0 then raise exception 'The AUTO shipment number line was not found in zoho_upsert_purchase_order -- nothing changed.'; end if;
  _new := replace(_def, _old, _rep);
  execute _new;
  raise notice 'zoho_upsert_purchase_order patched';
end $$;

-- Patch gr_ensure_qc: the "auto shipment number" flag on the Inward QC record follows the new numbers too.
do $$
declare _def text; _new text;
  _old constant text := $q$coalesce(_e.shipment_number, '') like 'AUTO-%'$q$;
begin
  select pg_get_functiondef(p.oid) into _def from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'gr_ensure_qc' limit 1;
  if _def is null then raise exception 'gr_ensure_qc not found'; end if;
  if position('shipment_number_is_auto(' in _def) > 0 then raise notice 'gr_ensure_qc already patched'; return; end if;
  if position(_old in _def) = 0 then raise notice 'gr_ensure_qc: AUTO flag expression not found -- left unchanged'; return; end if;
  _new := replace(_def, _old, $q$shipment_number_is_auto(_e.shipment_number)$q$);
  execute _new;
  raise notice 'gr_ensure_qc patched';
end $$;

-- Check: the prefix every active Factory SKU will get (fix a wrong one by adding/changing a row in shipment_number_prefixes).
select s.code as sku_name, s.sku_code, s.category, shipment_prefix_for(s.category, s.code) as prefix
  from sku_codes s where s.product = 'factory' and s.is_active and s.category not in ('tray', 'lnp_tray', 'fnp_tray', 'fgtray') order by 4, 1;
