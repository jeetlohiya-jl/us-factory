-- 0136 -- Shift Record: several records per production date and shift, record numbers, duplicate-submit guard, and the
-- automatic consolidated view (one row per date and shift once the production date is 2+ days old, factory local time).
--
-- Nothing here moves, copies or recalculates inventory, pallets or QRs. Consolidation is a READ-ONLY VIEW over the
-- individual shift_records / shift_record_materials rows, so it updates by itself when a record is added, edited or deleted,
-- needs no scheduled job, and cannot double-count (every number comes straight from the underlying rows).
-- Additive and re-runnable.

-- 1. Factory local time -------------------------------------------------------------------------------------------
-- Gainesville, Georgia. Change the one value below if the factory ever moves to another timezone.
create or replace function factory_timezone() returns text language sql immutable as $$ select 'America/New_York'::text $$;
create or replace function factory_local_today() returns date language sql stable as $$ select (now() at time zone factory_timezone())::date $$;
-- A production date is consolidated from local midnight at the start of the 2nd day after it:
-- 16 Dec production -> consolidated from 18 Dec 00:00 (factory time); on 17 Dec it is still individual.
create or replace function shift_record_is_consolidated(_record_date date) returns boolean
  language sql stable as $$ select _record_date <= factory_local_today() - 2 $$;

-- 2. Record number within a date + shift, and a duplicate-submit key --------------------------------------------------
alter table shift_records add column if not exists record_no integer;
alter table shift_records add column if not exists request_id text;

-- Existing records: numbered in the order they were recorded.
update shift_records s set record_no = n.rn
  from (select id, row_number() over (partition by product, record_date, shift order by recorded_at, created_at, display_id) as rn
          from shift_records) n
 where s.id = n.id and s.record_no is null;

create unique index if not exists uq_shift_records_record_no on shift_records (product, record_date, shift, record_no);
create unique index if not exists uq_shift_records_request_id on shift_records (product, request_id) where request_id is not null;
create index if not exists idx_shift_records_group on shift_records (product, record_date desc, shift);

-- Assigns the next number for the date + shift. A per-group advisory lock (held to the end of the transaction) makes two
-- people saving at the same moment get different numbers. Editing a record deletes and re-inserts it (migration 0111);
-- the delete trigger below remembers its number so the edited record keeps it.
create or replace function shift_record_assign_no() returns trigger
  language plpgsql as $$
declare _gone jsonb := nullif(current_setting('app.sr_deleted', true), '')::jsonb;
begin
  if NEW.record_no is not null then return NEW; end if;
  perform pg_advisory_xact_lock(hashtextextended('shift_record_no|' || NEW.product || '|' || NEW.record_date::text || '|' || NEW.shift, 0));
  if _gone is not null and _gone->>'display_id' = NEW.display_id and _gone->>'record_date' = NEW.record_date::text and _gone->>'shift' = NEW.shift
     and _gone->>'product' = NEW.product
     and not exists (select 1 from shift_records where product = NEW.product and record_date = NEW.record_date and shift = NEW.shift
                      and record_no = (_gone->>'record_no')::int) then
    NEW.record_no := (_gone->>'record_no')::int;
  else
    select coalesce(max(record_no), 0) + 1 into NEW.record_no
      from shift_records where product = NEW.product and record_date = NEW.record_date and shift = NEW.shift;
  end if;
  return NEW;
end;
$$;
drop trigger if exists trg_shift_record_assign_no on shift_records;
create trigger trg_shift_record_assign_no before insert on shift_records for each row execute function shift_record_assign_no();

create or replace function shift_record_remember_no() returns trigger
  language plpgsql as $$
begin
  perform set_config('app.sr_deleted', jsonb_build_object('display_id', OLD.display_id, 'product', OLD.product,
            'record_date', OLD.record_date::text, 'shift', OLD.shift, 'record_no', OLD.record_no)::text, true);
  return OLD;
end;
$$;
drop trigger if exists trg_shift_record_remember_no on shift_records;
create trigger trg_shift_record_remember_no after delete on shift_records for each row execute function shift_record_remember_no();

-- 3. Save: a double-click / retry with the same request_id returns the record already saved --------------------------
create or replace function shift_record_save(_payload jsonb) returns jsonb
  language plpgsql security definer set search_path = public
as $$
declare _rid text := nullif(btrim(coalesce(_payload->>'request_id', '')), ''); _ex shift_records%rowtype; _res jsonb;
begin
  if not app_can('shift_record', 'create') then
    raise exception using errcode = '42501', message = 'You do not have permission to create Shift Records.';
  end if;
  if _rid is not null then
    perform pg_advisory_xact_lock(hashtextextended('shift_record_req|' || _rid, 0));
    select * into _ex from shift_records where product = 'factory' and request_id = _rid;
    if found then
      return jsonb_build_object('id', _ex.id, 'display_id', _ex.display_id, 'fg_pallets', '[]'::jsonb, 'qr_generation_id', _ex.qr_generation_id, 'duplicate', true);
    end if;
  end if;
  _res := shift_record_save_impl(_payload);
  if _rid is not null then
    update shift_records set request_id = _rid where id = (_res->>'id')::uuid;
  end if;
  return _res;
end;
$$;
revoke all on function shift_record_save(jsonb) from public;
grant execute on function shift_record_save(jsonb) to authenticated;

-- 4. Consolidated view: one row per production date + shift -------------------------------------------------------------
-- security_invoker: the caller's own row-level security on shift_records still decides what they can see.
-- What is added up and what is not:
--   added: trays produced, scrap, hold, cumulative-hold FG / scrap released, FG pallets (generated records only);
--   NOT added: loose trays "carried in" (they were already counted in an earlier record's loose trays) -- the group shows only
--     the loose trays still waiting (records generated and not yet carried to a later record);
--   shared shift information (supervisor, machines, users, remarks) is listed once each, never summed.
-- (This table holds no manpower, production hours, downtime, percentages or yield; those live in other modules.)
drop view if exists shift_record_groups cascade;
drop view if exists shift_record_group_skus cascade;
drop view if exists shift_record_group_materials cascade;
create view shift_record_groups with (security_invoker = true) as
select r.product, r.record_date, r.shift,
       count(*)::int                                                                      as record_count,
       shift_record_is_consolidated(r.record_date)                                          as consolidated,
       coalesce(sum(r.trays_produced), 0)::int                                              as trays_produced,
       coalesce(sum(r.scrap_trays), 0)::int                                                 as scrap_trays,
       coalesce(sum(r.hold_trays), 0)::int                                                  as hold_trays,
       coalesce(sum(r.cum_hold_fg_trays), 0)::int                                           as cum_hold_fg_trays,
       coalesce(sum(r.cum_hold_scrap_trays), 0)::int                                        as cum_hold_scrap_trays,
       coalesce(sum(case when r.fg_generated_at is not null then r.fg_pallets else 0 end), 0)::int as fg_pallets,
       coalesce(sum(case when r.fg_generated_at is not null and r.loose_carried_to is null then r.loose_trays else 0 end), 0)::int as loose_trays,
       (count(*) filter (where r.fg_generated_at is not null))::int                         as records_generated,
       (count(*) filter (where r.fg_generated_at is null and r.trays_produced + r.cum_hold_fg_trays > 0))::int as records_qr_pending,
       min(r.recorded_at)                                                                   as first_recorded_at,
       max(r.recorded_at)                                                                   as last_recorded_at,
       max(r.edited_at)                                                                     as last_edited_at,
       string_agg(distinct m.code, ', ')                                                    as machines,
       string_agg(distinct nullif(btrim(r.shift_supervisor), ''), ', ')                     as supervisors,
       string_agg(distinct u.full_name, ', ')                                               as recorded_by_names,
       string_agg(distinct r.fg_sku_code_snapshot, ', ')                                    as fg_sku_codes,
       lower(r.shift || ' ' || string_agg(r.display_id || ' ' || coalesce(r.fg_sku_code_snapshot, ''), ' ')) as search_text
  from shift_records r
  left join machines m on m.id = r.machine_id
  left join app_users u on u.id = r.recorded_by
 group by r.product, r.record_date, r.shift;

-- SKU-wise breakdown of the FG produced
create view shift_record_group_skus with (security_invoker = true) as
select r.product, r.record_date, r.shift, coalesce(r.fg_sku_code_snapshot, '—') as fg_sku_code,
       count(*)::int as record_count,
       coalesce(sum(r.trays_produced), 0)::int as trays_produced,
       coalesce(sum(r.scrap_trays), 0)::int as scrap_trays,
       coalesce(sum(r.hold_trays), 0)::int as hold_trays,
       coalesce(sum(r.cum_hold_fg_trays), 0)::int as cum_hold_fg_trays,
       coalesce(sum(case when r.fg_generated_at is not null then r.fg_pallets else 0 end), 0)::int as fg_pallets,
       coalesce(sum(case when r.fg_generated_at is not null and r.loose_carried_to is null then r.loose_trays else 0 end), 0)::int as loose_trays
  from shift_records r
 group by r.product, r.record_date, r.shift, coalesce(r.fg_sku_code_snapshot, '—');

-- materials used, per SKU and unit
create view shift_record_group_materials with (security_invoker = true) as
select r.product, r.record_date, r.shift, coalesce(mt.sku_code_snapshot, '—') as sku_code, mt.unit,
       sum(mt.quantity) as quantity, count(*)::int as lines
  from shift_record_materials mt
  join shift_records r on r.id = mt.shift_record_id
 group by r.product, r.record_date, r.shift, coalesce(mt.sku_code_snapshot, '—'), mt.unit;

grant select on shift_record_groups, shift_record_group_skus, shift_record_group_materials to authenticated;

-- check
select record_date, shift, record_count, consolidated, trays_produced, fg_pallets from shift_record_groups order by record_date desc, shift limit 10;
