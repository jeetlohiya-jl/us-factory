-- 0122 -- Packing list: Fieldale Farms' address (Consignee "Address" row, and the default "Ship To").
-- Matches the customer by name (contains "fieldale", Factory only). Check the SELECT below shows exactly one row.
update customers
   set address = 'FIELDALE FARMS CORPORATION' || E'\n' || 'PO BOX 558' || E'\n' || 'BALDWIN, GA 30511'
 where product = 'factory' and name ilike '%fieldale%';

select name, address from customers where product = 'factory' and name ilike '%fieldale%';
