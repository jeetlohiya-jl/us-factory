-- 0127 -- Factory glue is weighed in pounds. The Factory screens now show "Lbs" for the stored unit code "Kgs" (a display label
-- only; no quantities are converted). A Zoho PO line whose unit is lb / lbs / pound(s) is therefore stored as that same code, so it
-- shows as Lbs, instead of falling back to "Units". Re-runnable.
create or replace function zoho_unit(_u text) returns text
  language sql immutable as $$
  select case
    when lower(coalesce(_u, '')) in ('kg', 'kgs', 'kilogram', 'kilograms', 'lb', 'lbs', 'pound', 'pounds') then 'Kgs'
    when lower(coalesce(_u, '')) in ('bag', 'bags') then 'Bags'
    when lower(coalesce(_u, '')) in ('pallet', 'pallets', 'plt') then 'Pallets'
    else 'Units' end
$$;
select zoho_unit('LBS') as lbs, zoho_unit('kg') as kg, zoho_unit('bags') as bags, zoho_unit('box') as other;
