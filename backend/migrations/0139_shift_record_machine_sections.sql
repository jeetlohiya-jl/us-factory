-- 0139 -- Shift Record: one form, several machine sections.
-- A Shift Record form now holds a shared header (date, shift, supervisor) and any number of MACHINE SECTIONS, each with its own
-- materials used, FG SKU, trays produced, scrap and hold. Saving once creates one ordinary shift_records row per section, all
-- linked by the same entry_id, all-or-nothing in one transaction. Every record is exactly what it was before -- inventory
-- deduction, hold / loose-tray carry-over, FG QR generation, edit, delete and the 2-day consolidated view all stay per record.
-- Additive and re-runnable. Existing records have entry_id null (they are single-section entries).

alter table shift_records add column if not exists entry_id uuid;
create index if not exists idx_shift_records_entry on shift_records (entry_id) where entry_id is not null;

-- Editing a record deletes and re-inserts it (0111): keep its entry link, like its record number (0136).
create or replace function shift_record_remember_no() returns trigger
  language plpgsql as $$
begin
  perform set_config('app.sr_deleted', jsonb_build_object('display_id', OLD.display_id, 'product', OLD.product,
            'record_date', OLD.record_date::text, 'shift', OLD.shift, 'record_no', OLD.record_no,
            'entry_id', OLD.entry_id)::text, true);
  return OLD;
end;
$$;

create or replace function shift_record_assign_no() returns trigger
  language plpgsql as $$
declare _gone jsonb := nullif(current_setting('app.sr_deleted', true), '')::jsonb;
begin
  if NEW.entry_id is null and _gone is not null and _gone->>'display_id' = NEW.display_id and _gone->>'product' = NEW.product
     and nullif(_gone->>'entry_id', '') is not null then
    NEW.entry_id := (_gone->>'entry_id')::uuid;
  end if;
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

-- payload: { request_id, record_date, shift, shift_supervisor, client_time,
--            sections: [ { machine_id, notes, trays_produced, scrap_trays, hold_trays, cum_hold_*, scrap_reason,
--                          total_pcs_per_pallet, materials: [...] }, ... ] }
-- Each section goes through shift_record_save() exactly as a single record would (same validation, same inventory effects).
-- Sections run in order inside one transaction, so a later section sees what an earlier one used; if any section fails,
-- nothing is saved. A repeated submit with the same request_id returns the entries already saved.
create or replace function shift_record_save_multi(_payload jsonb) returns jsonb
  language plpgsql security definer set search_path = public
as $$
declare
  _rid text := nullif(btrim(coalesce(_payload->>'request_id', '')), '');
  _secs jsonb := coalesce(_payload->'sections', '[]'::jsonb);
  _n int := jsonb_array_length(coalesce(_payload->'sections', '[]'::jsonb));
  _eid uuid := gen_random_uuid();
  _head jsonb := coalesce(_payload, '{}'::jsonb) - 'sections' - 'request_id';
  _res jsonb; _out jsonb := '[]'::jsonb; _i int; _first shift_records%rowtype;
begin
  if not app_can('shift_record', 'create') then
    raise exception using errcode = '42501', message = 'You do not have permission to create Shift Records.';
  end if;
  if _n < 1 then raise exception 'Add at least one machine section.'; end if;
  if _n > 20 then raise exception 'A Shift Record can have at most 20 machine sections.'; end if;
  if _rid is not null then
    perform pg_advisory_xact_lock(hashtextextended('shift_record_multi|' || _rid, 0));
    select * into _first from shift_records where product = 'factory' and request_id = _rid || ':1';
    if found then
      return jsonb_build_object('entry_id', _first.entry_id, 'duplicate', true, 'records',
        (select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'display_id', r.display_id) order by r.request_id), '[]'::jsonb)
           from shift_records r where r.product = 'factory' and r.request_id like _rid || ':%'));
    end if;
  end if;
  for _i in 1.._n loop
    begin
      _res := shift_record_save(_head || (_secs->(_i - 1))
                || case when _rid is null then '{}'::jsonb else jsonb_build_object('request_id', _rid || ':' || _i) end);
    exception when others then
      raise exception using errcode = sqlstate, message = format('Machine section %s: %s', _i, sqlerrm);
    end;
    update shift_records set entry_id = _eid where id = (_res->>'id')::uuid;
    _out := _out || jsonb_build_array(jsonb_build_object('id', _res->>'id', 'display_id', _res->>'display_id'));
  end loop;
  return jsonb_build_object('entry_id', _eid, 'duplicate', false, 'records', _out);
end;
$$;
revoke all on function shift_record_save_multi(jsonb) from public;
grant execute on function shift_record_save_multi(jsonb) to authenticated;
