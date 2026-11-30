-- Rollback of 20261231091100_bom_component_return_to_stock.
--
-- Refused once any credit exists in the stock ledger: ledger history is never deleted, and the movement type must stay valid
-- for it. Otherwise restores every function and view exactly as the earlier migrations left them and removes the flag,
-- the credit table and the triggers.

do $$
begin
  if exists (select 1 from public.inventory_transactions where transaction_type = 'PRODUCTION_COMPONENT_RETURN') then
    raise exception 'Components have already been returned to inventory (PRODUCTION_COMPONENT_RETURN ledger entries exist); this migration cannot be rolled back without deleting ledger history.';
  end if;
end;
$$;

-- as 20261102090000_product_master_v2.sql left it
create or replace function public.production_save_bom(
  p_bom_id              uuid,
  p_finished_product_id uuid,
  p_effective_from      date,
  p_effective_to        date,
  p_output_quantity     numeric,
  p_notes               text,
  p_items               jsonb,
  p_idempotency_key     uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company   uuid := private.require_any_permission(array['production_bom.create', 'production_bom.update']);
  v_previous  jsonb;
  v_bom       public.boms;
  v_product   public.products;
  v_component public.products;
  v_item      jsonb;
  v_items     jsonb := coalesce(p_items, '[]'::jsonb);
  v_line      int := 0;
  v_qty       numeric;
  v_wastage   numeric;
  v_unit      text;
  v_source    text;
  v_supplier  uuid;
  v_seen      uuid[] := '{}';
  v_version   int;
  v_code      text;
begin
  if p_bom_id is null then
    if not private.has_permission(v_company, 'production_bom.create') then
      raise exception 'You are not allowed to create BOMs (requires production_bom.create).' using errcode = '42501';
    end if;
    v_previous := private.idempotency_begin(v_company, p_idempotency_key, 'bom_create');
    if v_previous is not null then return v_previous; end if;
  else
    select * into v_bom from public.boms where id = p_bom_id and company_id = v_company for update;
    if not found then
      raise exception 'BOM not found in your company.' using errcode = 'P0001';
    end if;
    if v_bom.status not in ('DRAFT', 'REJECTED') then
      raise exception 'Only draft BOMs can be edited. Use "Edit components" on % v% to start a new version.', v_bom.bom_code, v_bom.version
        using errcode = 'P0001';
    end if;
    if not (private.has_permission(v_company, 'production_bom.update') or v_bom.created_by = auth.uid()) then
      raise exception 'You can only edit your own draft BOMs (requires production_bom.update).' using errcode = '42501';
    end if;
    if p_finished_product_id is distinct from v_bom.finished_product_id then
      raise exception 'The output product of an existing BOM cannot be changed. Create a BOM for the other product.' using errcode = 'P0001';
    end if;
  end if;

  select * into v_product from public.products where id = p_finished_product_id and company_id = v_company;
  if not found then
    raise exception 'Output product not found in your company.' using errcode = 'P0001';
  end if;
  if v_product.status <> 'ACTIVE' or v_product.archived_at is not null then
    raise exception 'Product % is inactive.', v_product.sku using errcode = 'P0001';
  end if;
  if not private.bom_output_type_ok(v_product.product_type) then
    raise exception 'Raw materials, packaging and consumables cannot have a BOM; % is a %.', v_product.sku, lower(replace(v_product.product_type, '_', ' '))
      using errcode = 'P0001';
  end if;
  if p_effective_from is null then
    raise exception 'Enter the date the BOM is effective from.' using errcode = 'P0001';
  end if;
  if p_effective_to is not null and p_effective_to < p_effective_from then
    raise exception 'The effective-to date cannot be before the effective-from date.' using errcode = 'P0001';
  end if;
  if p_output_quantity is null or p_output_quantity <= 0 or p_output_quantity <> round(p_output_quantity, 3) then
    raise exception 'Output quantity must be greater than zero (up to 3 decimals).' using errcode = 'P0001';
  end if;
  if p_notes is not null and length(p_notes) > 2000 then
    raise exception 'Notes are limited to 2000 characters.' using errcode = 'P0001';
  end if;
  if jsonb_typeof(v_items) <> 'array' then
    raise exception 'Components must be a list.' using errcode = 'P0001';
  end if;
  if jsonb_array_length(v_items) > 500 then
    raise exception 'A BOM can have at most 500 components.' using errcode = 'P0001';
  end if;

  -- Validate every component before writing anything.
  for v_item in select value from jsonb_array_elements(v_items) loop
    v_line := v_line + 1;
    begin
      v_qty := (v_item ->> 'quantity_required')::numeric;
      v_wastage := coalesce(nullif(v_item ->> 'wastage_percentage', '')::numeric, 0);
    exception when others then
      raise exception 'Line %: quantity and wastage must be numbers.', v_line using errcode = 'P0001';
    end;
    select * into v_component from public.products
    where id = (v_item ->> 'component_product_id')::uuid and company_id = v_company;
    if not found then
      raise exception 'Line %: component not found in your company.', v_line using errcode = 'P0001';
    end if;
    if v_component.id = v_product.id then
      raise exception 'Line %: a product cannot be a component of itself.', v_line using errcode = 'P0001';
    end if;
    if v_component.status <> 'ACTIVE' or v_component.archived_at is not null then
      raise exception 'Line %: component % is inactive. Activate it in the Product Master first.', v_line, v_component.sku using errcode = 'P0001';
    end if;
    if v_component.id = any(v_seen) then
      raise exception 'Line %: % is listed more than once. Combine the quantities on one line.', v_line, v_component.sku using errcode = 'P0001';
    end if;
    v_seen := v_seen || v_component.id;
    if v_qty is null or v_qty <= 0 or v_qty <> round(v_qty, 6) then
      raise exception 'Line %: quantity must be greater than zero (up to 6 decimals).', v_line using errcode = 'P0001';
    end if;
    if v_wastage < 0 or v_wastage >= 100 or v_wastage <> round(v_wastage, 2) then
      raise exception 'Line %: wastage must be between 0 and 99.99 percent.', v_line using errcode = 'P0001';
    end if;
    v_unit := upper(btrim(coalesce(nullif(v_item ->> 'unit', ''), v_component.base_unit)));
    if v_unit <> v_component.base_unit then
      raise exception 'Line %: unit % does not match the inventory unit of % (%). No unit conversion is configured, so enter the quantity in %.',
        v_line, v_unit, v_component.sku, v_component.base_unit, v_component.base_unit using errcode = 'P0001';
    end if;
    v_source := upper(nullif(btrim(coalesce(v_item ->> 'source_type', '')), ''));
    if v_source is not null and v_source not in ('IN_HOUSE', 'OUTSOURCED', 'PURCHASED') then
      raise exception 'Line %: source must be In-house, Outsourced or Purchased.', v_line using errcode = 'P0001';
    end if;
    v_supplier := nullif(v_item ->> 'preferred_supplier_id', '')::uuid;
    if v_supplier is not null and not exists (select 1 from public.suppliers where id = v_supplier and company_id = v_company) then
      raise exception 'Line %: preferred supplier not found in your company.', v_line using errcode = 'P0001';
    end if;
  end loop;

  if private.bom_creates_cycle(v_company, v_product.id, v_seen) then
    raise exception 'Circular BOM: a component (directly or through its own BOM) requires %.', v_product.sku using errcode = 'P0001';
  end if;

  if p_bom_id is null then
    select coalesce(max(version), 0) + 1, min(bom_code) into v_version, v_code
    from public.boms where company_id = v_company and finished_product_id = v_product.id;
    v_code := coalesce(v_code, private.next_document_number(v_company, 'BOM'));
    insert into public.boms (company_id, bom_code, finished_product_id, version, effective_from, effective_to,
      output_quantity, output_unit, notes, created_by)
    values (v_company, v_code, v_product.id, v_version, p_effective_from, p_effective_to,
      p_output_quantity, v_product.base_unit, nullif(btrim(coalesce(p_notes, '')), ''), auth.uid())
    returning * into v_bom;
  else
    update public.boms
    set effective_from = p_effective_from, effective_to = p_effective_to, output_quantity = p_output_quantity,
        output_unit = v_product.base_unit, notes = nullif(btrim(coalesce(p_notes, '')), ''),
        status = 'DRAFT', review_note = case when status = 'REJECTED' then review_note end
    where id = v_bom.id
    returning * into v_bom;
    delete from public.bom_items where bom_id = v_bom.id;
  end if;

  v_line := 0;
  for v_item in select value from jsonb_array_elements(v_items) loop
    v_line := v_line + 1;
    insert into public.bom_items (company_id, bom_id, line_no, component_product_id, quantity_required, unit, wastage_percentage, notes,
      source_type, preferred_supplier_id)
    select v_company, v_bom.id, v_line, p.id, (v_item ->> 'quantity_required')::numeric, p.base_unit,
      coalesce(nullif(v_item ->> 'wastage_percentage', '')::numeric, 0), nullif(btrim(coalesce(v_item ->> 'notes', '')), ''),
      coalesce(upper(nullif(btrim(coalesce(v_item ->> 'source_type', '')), '')), private.default_bom_source(p)),
      coalesce(nullif(v_item ->> 'preferred_supplier_id', '')::uuid, p.preferred_supplier_id)
    from public.products p where p.id = (v_item ->> 'component_product_id')::uuid;
  end loop;

  perform private.write_audit_log(v_company, case when p_bom_id is null then 'production.bom_created' else 'production.bom_updated' end,
    'bom', v_bom.id::text, jsonb_build_object('bom_code', v_bom.bom_code, 'version', v_bom.version, 'components', v_line));

  v_previous := jsonb_build_object('bom_id', v_bom.id, 'bom_code', v_bom.bom_code, 'version', v_bom.version, 'components', v_line);
  if p_bom_id is null then
    return private.idempotency_finish(v_company, p_idempotency_key, v_previous);
  end if;
  return v_previous;
end;
$$;

-- as 20261102090000_product_master_v2.sql left it
create or replace function public.production_new_bom_version(p_source_bom_id uuid, p_idempotency_key uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company  uuid := private.require_permission('production_bom.create');
  v_previous jsonb;
  v_source   public.boms;
  v_new      public.boms;
begin
  v_previous := private.idempotency_begin(v_company, p_idempotency_key, 'bom_new_version');
  if v_previous is not null then return v_previous; end if;

  select * into v_source from public.boms where id = p_source_bom_id and company_id = v_company;
  if not found then
    raise exception 'BOM not found in your company.' using errcode = 'P0001';
  end if;
  insert into public.boms (company_id, bom_code, finished_product_id, version, effective_from, output_quantity, output_unit, notes, created_by)
  select v_company, v_source.bom_code, v_source.finished_product_id,
    (select max(version) + 1 from public.boms where company_id = v_company and finished_product_id = v_source.finished_product_id),
    greatest(private.company_today(v_company), v_source.effective_from), v_source.output_quantity, v_source.output_unit, v_source.notes, auth.uid()
  returning * into v_new;
  insert into public.bom_items (company_id, bom_id, line_no, component_product_id, quantity_required, unit, wastage_percentage, notes,
    source_type, preferred_supplier_id)
  select v_company, v_new.id, line_no, component_product_id, quantity_required, unit, wastage_percentage, notes, source_type, preferred_supplier_id
  from public.bom_items where bom_id = v_source.id;

  perform private.write_audit_log(v_company, 'production.bom_version_created', 'bom', v_new.id::text,
    jsonb_build_object('bom_code', v_new.bom_code, 'version', v_new.version, 'copied_from_version', v_source.version));
  return private.idempotency_finish(v_company, p_idempotency_key,
    jsonb_build_object('bom_id', v_new.id, 'bom_code', v_new.bom_code, 'version', v_new.version));
end;
$$;

-- as 20261105090000_production_v2.sql left it
create or replace function private.production_v2_post(p_company uuid, p_order_id uuid, p_data jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_today     date := private.company_today(p_company);
  v_data      jsonb := coalesce(p_data, '{}'::jsonb);
  v_order     public.production_orders;
  v_product   public.products;
  v_date      date;
  v_actual    numeric;
  v_rej       numeric;
  v_waste     numeric;
  v_good      numeric;
  v_given     jsonb;
  v_m         record;
  v_qty       numeric;
  v_std       numeric;
  v_left      numeric;
  v_take      numeric;
  v_res       public.stock_reservations;
  v_bal       record;
  v_tx        uuid;
  v_lot_cost  numeric;
  v_cost      numeric := 0;
  v_cost_ok   boolean := true;
  v_short     jsonb := '[]'::jsonb;
  v_warn      jsonb := '[]'::jsonb;
  v_numbers   text[] := '{}';
  v_consumed  jsonb := '[]'::jsonb;
  v_note      text;
  v_ts        timestamptz;
  v_good_loc  public.inventory_locations;
  v_rej_loc   public.inventory_locations;
  v_batch     text;
  v_expiry    date;
  v_unit_cost numeric;
  v_lot       uuid;
  v_good_tx   uuid;
  v_rej_tx    uuid;
  v_number    text;
  v_receipt   uuid;
  v_released  numeric;
  v_from      text;
  v_rej_note  text;
begin
  select * into v_order from public.production_orders where id = p_order_id and company_id = p_company for update;
  if not found then
    raise exception 'Production order not found in your company.' using errcode = 'P0001';
  end if;
  if v_order.status in ('COMPLETED', 'CANCELLED', 'ON_HOLD') then
    raise exception 'A % production order cannot be completed.', lower(replace(v_order.status, '_', ' ')) using errcode = 'P0001';
  end if;
  v_from := v_order.status;

  begin
    v_date := coalesce(nullif(btrim(coalesce(v_data ->> 'production_date', '')), '')::date, v_today);
    v_actual := coalesce(nullif(btrim(coalesce(v_data ->> 'actual_quantity', '')), '')::numeric, 0);
    v_rej := coalesce(nullif(btrim(coalesce(v_data ->> 'rejected_quantity', '')), '')::numeric, 0);
    v_waste := coalesce(nullif(btrim(coalesce(v_data ->> 'wastage_quantity', '')), '')::numeric, 0);
    v_expiry := nullif(btrim(coalesce(v_data ->> 'expiry_date', '')), '')::date;
  exception when others then
    raise exception 'Production date and quantities must be valid (dates as YYYY-MM-DD, quantities as numbers).' using errcode = 'P0001';
  end;
  if v_date > v_today then
    raise exception 'The production date cannot be in the future.' using errcode = 'P0001';
  end if;
  if v_actual < 0 or v_rej < 0 or v_waste < 0 then
    raise exception 'Quantities cannot be negative.' using errcode = 'P0001';
  end if;
  if v_actual <> round(v_actual, 3) or v_rej <> round(v_rej, 3) or v_waste <> round(v_waste, 3) then
    raise exception 'Quantities support at most 3 decimal places.' using errcode = 'P0001';
  end if;
  if v_actual + v_waste = 0 then
    raise exception 'Enter the actual quantity produced.' using errcode = 'P0001';
  end if;
  if v_rej > v_actual then
    raise exception 'The rejected quantity (%) cannot be more than the actual quantity produced (%).', v_rej, v_actual using errcode = 'P0001';
  end if;
  if private.is_whole_unit(v_order.unit) and (v_actual <> trunc(v_actual) or v_rej <> trunc(v_rej) or v_waste <> trunc(v_waste)) then
    raise exception 'This product is counted in whole pieces (%): enter whole quantities.', v_order.unit using errcode = 'P0001';
  end if;
  v_good := v_actual - v_rej;
  v_note := nullif(btrim(coalesce(v_data ->> 'remarks', '')), '');
  if v_note is not null and length(v_note) > 1000 then
    raise exception 'Remarks are limited to 1000 characters.' using errcode = 'P0001';
  end if;
  v_given := v_data -> 'materials';
  if v_given is not null and jsonb_typeof(v_given) not in ('array', 'null') then
    raise exception 'Material consumption must be a list.' using errcode = 'P0001';
  end if;
  v_product := private.require_active_product(p_company, v_order.finished_product_id);
  v_ts := private.effective_timestamp(p_company, v_date);

  -- Open and start the order if needed (single operator: no separate steps).
  if v_order.status in ('DRAFT', 'PENDING_APPROVAL') then
    perform public.production_order_release(v_order.id, null);
    select * into v_order from public.production_orders where id = v_order.id for update;
  end if;
  if v_order.status in ('APPROVED', 'MATERIALS_RESERVED') then
    update public.production_orders set status = 'IN_PROGRESS', actual_start_date = v_date, started_by = auth.uid() where id = v_order.id;
    perform private.log_production_event(p_company, v_order.id, 'START', v_order.status, 'IN_PROGRESS', null, '{}'::jsonb);
  elsif v_order.status not in ('IN_PROGRESS', 'PARTIALLY_COMPLETED') then
    raise exception 'A % production order cannot be completed.', lower(replace(v_order.status, '_', ' ')) using errcode = 'P0001';
  end if;

  -- Material consumption: actual quantities, never the plan.
  for v_m in
    select m.*, p.sku, p.base_unit, p.standard_cost
    from public.production_order_materials m join public.products p on p.id = m.component_product_id
    where m.production_order_id = v_order.id
    order by m.line_no
    for update of m
  loop
    v_std := coalesce((select r.total_requirement from private.bom_requirement_lines(v_order.bom_id, v_actual + v_waste) r
                       where r.component_product_id = v_m.component_product_id), 0);
    v_qty := null;
    if jsonb_typeof(v_given) = 'array' then
      begin
        select nullif(btrim(coalesce(e ->> 'quantity', '')), '')::numeric into v_qty
        from jsonb_array_elements(v_given) e where e ->> 'order_material_id' = v_m.id::text limit 1;
        if not found then v_qty := null; end if;
      exception when others then
        raise exception '%: the quantity consumed must be a number.', v_m.sku using errcode = 'P0001';
      end;
    end if;
    v_qty := coalesce(v_qty, greatest(v_std - v_m.issued_quantity, 0));
    if v_qty < 0 or v_qty <> round(v_qty, 3) then
      raise exception '%: enter a quantity of zero or more (up to 3 decimals).', v_m.sku using errcode = 'P0001';
    end if;
    if private.is_whole_unit(v_m.unit) and v_qty <> trunc(v_qty) then
      raise exception '%: % is counted in whole pieces.', v_m.sku, v_m.unit using errcode = 'P0001';
    end if;
    if v_qty > 0 and v_m.unit <> v_m.base_unit then
      raise exception '%: BOM unit % differs from inventory unit %; it cannot be consumed.', v_m.sku, v_m.unit, v_m.base_unit using errcode = 'P0001';
    end if;

    v_left := v_qty;
    -- 1. this order's reservations first
    if v_left > 0 then
      for v_res in
        select * from public.stock_reservations
        where company_id = p_company and reference_type = 'PRODUCTION_ORDER' and reference_id = v_order.id
          and product_id = v_m.component_product_id and reservation_status in ('ACTIVE', 'PARTIALLY_FULFILLED')
        order by reserved_at, id
        for update
      loop
        v_take := least(v_left, v_res.quantity - v_res.fulfilled_quantity - v_res.released_quantity);
        continue when v_take <= 0;
        v_tx := private.post_movement(p_company, 'PRODUCTION_ISSUE', v_res.batch_id, v_res.location_id, v_take, null,
          'PRODUCTION_ORDER', v_order.production_order_number, v_order.id,
          'Consumed in production ' || v_order.production_order_number, v_note, v_ts, 'PRODUCTION', v_order.id, null, null, null, v_take);
        update public.stock_reservations
        set fulfilled_quantity = fulfilled_quantity + v_take,
            reservation_status = case when quantity - fulfilled_quantity - v_take - released_quantity = 0 then 'FULFILLED' else 'PARTIALLY_FULFILLED' end,
            updated_at = now()
        where id = v_res.id;
        insert into public.production_material_consumption (company_id, production_order_id, order_material_id, component_product_id,
          batch_id, warehouse_id, location_id, planned_quantity, actual_quantity, unit, reserved_quantity_used, inventory_transaction_id,
          consumption_date, over_issue_reason, notes, recorded_by)
        values (p_company, v_order.id, v_m.id, v_m.component_product_id, v_res.batch_id, v_res.warehouse_id, v_res.location_id,
          v_m.planned_quantity, v_take, v_m.unit, v_take, v_tx, v_date,
          case when v_m.issued_quantity + v_qty > v_m.planned_quantity then 'Actual consumption recorded at completion' end, v_note, auth.uid());
        v_numbers := v_numbers || (select transaction_number from public.inventory_transactions where id = v_tx);
        v_lot_cost := coalesce(private.lot_average_cost(v_res.batch_id), v_m.standard_cost);
        if v_lot_cost is null then v_cost_ok := false; else v_cost := v_cost + v_take * v_lot_cost; end if;
        v_left := v_left - v_take;
        exit when v_left = 0;
      end loop;
    end if;
    -- 2. then free stock in the production location, earliest expiry first
    if v_left > 0 then
      for v_bal in
        select b.batch_id, b.location_id, b.warehouse_id, b.on_hand - b.reserved as free
        from public.inventory_balances b
        join public.inventory_locations l on l.id = b.location_id and l.stock_usage = 'STORAGE' and l.status = 'ACTIVE'
        join public.inventory_batches bt on bt.id = b.batch_id
        where b.company_id = p_company and b.product_id = v_m.component_product_id
          and b.warehouse_id = v_order.source_warehouse_id and b.on_hand - b.reserved > 0
          and (bt.expiry_date is null or bt.expiry_date >= v_today)
        order by bt.expiry_date nulls last, bt.created_at, b.location_id
        for update of b
      loop
        v_take := least(v_left, v_bal.free);
        if private.is_whole_unit(v_m.unit) then v_take := trunc(v_take); end if;
        continue when v_take <= 0;
        v_tx := private.post_movement(p_company, 'PRODUCTION_ISSUE', v_bal.batch_id, v_bal.location_id, v_take, null,
          'PRODUCTION_ORDER', v_order.production_order_number, v_order.id,
          'Consumed in production ' || v_order.production_order_number, v_note, v_ts, 'PRODUCTION', v_order.id, null, null, null, 0);
        insert into public.production_material_consumption (company_id, production_order_id, order_material_id, component_product_id,
          batch_id, warehouse_id, location_id, planned_quantity, actual_quantity, unit, reserved_quantity_used, inventory_transaction_id,
          consumption_date, over_issue_reason, notes, recorded_by)
        values (p_company, v_order.id, v_m.id, v_m.component_product_id, v_bal.batch_id, v_bal.warehouse_id, v_bal.location_id,
          v_m.planned_quantity, v_take, v_m.unit, 0, v_tx, v_date,
          case when v_m.issued_quantity + v_qty > v_m.planned_quantity then 'Actual consumption recorded at completion' end, v_note, auth.uid());
        v_numbers := v_numbers || (select transaction_number from public.inventory_transactions where id = v_tx);
        v_lot_cost := coalesce(private.lot_average_cost(v_bal.batch_id), v_m.standard_cost);
        if v_lot_cost is null then v_cost_ok := false; else v_cost := v_cost + v_take * v_lot_cost; end if;
        v_left := v_left - v_take;
        exit when v_left = 0;
      end loop;
    end if;
    if v_left > 0 then
      v_short := v_short || jsonb_build_object('sku', v_m.sku, 'needed', v_qty, 'short', v_left, 'unit', v_m.unit);
    end if;

    update public.production_order_materials set issued_quantity = issued_quantity + v_qty - v_left where id = v_m.id;
    v_consumed := v_consumed || jsonb_build_object('sku', v_m.sku, 'quantity', v_qty, 'standard', v_std, 'unit', v_m.unit,
      'material_wastage', v_m.issued_quantity + v_qty - v_std);
    if v_m.issued_quantity + v_qty > v_std then
      v_warn := v_warn || to_jsonb(format('%s: consumed %s %s, standard for this output is %s (%s extra recorded as material wastage).',
        v_m.sku, trim_scale(v_m.issued_quantity + v_qty), v_m.unit, trim_scale(v_std), trim_scale(v_m.issued_quantity + v_qty - v_std)));
    elsif v_m.issued_quantity + v_qty < v_std then
      v_warn := v_warn || to_jsonb(format('%s: consumed %s %s, less than the standard %s for this output.',
        v_m.sku, trim_scale(v_m.issued_quantity + v_qty), v_m.unit, trim_scale(v_std)));
    end if;
  end loop;

  if jsonb_array_length(v_short) > 0 then
    raise exception 'Not enough stock in the production location to record this production: %. Nothing was posted. Receive the materials first (GRN) or enter the quantity actually used.',
      (select string_agg(format('%s needs %s %s, short by %s', s ->> 'sku', trim_scale((s ->> 'needed')::numeric), s ->> 'unit',
         trim_scale((s ->> 'short')::numeric)), '; ') from jsonb_array_elements(v_short) s)
      using errcode = 'P0001';
  end if;

  -- Finished goods: accepted into stock, rejected separately, wastage recorded only.
  if v_good > 0 then
    select * into v_good_loc from public.inventory_locations
    where id = coalesce(nullif(v_data ->> 'good_location_id', '')::uuid, private.production_v2_default_location(v_order.destination_warehouse_id))
      and company_id = p_company;
    if not found or v_good_loc.warehouse_id <> v_order.destination_warehouse_id or v_good_loc.stock_usage <> 'STORAGE' or v_good_loc.status <> 'ACTIVE' then
      raise exception 'Accepted goods go into an active storage location of the production location''s warehouse.' using errcode = 'P0001';
    end if;
  end if;
  if nullif(v_data ->> 'rejected_location_id', '') is not null then
    if v_rej = 0 then
      raise exception 'A location for rejected goods was chosen but no rejected quantity was entered.' using errcode = 'P0001';
    end if;
    select * into v_rej_loc from public.inventory_locations where id = (v_data ->> 'rejected_location_id')::uuid and company_id = p_company;
    if not found or v_rej_loc.stock_usage <> 'REJECTED' then
      raise exception 'Rejected goods can only be kept in a location for rejected (non-saleable) goods.' using errcode = 'P0001';
    end if;
  end if;

  v_unit_cost := case when v_cost_ok and v_good > 0 and v_cost > 0 then round(v_cost / v_good, 4) end;
  if v_good > 0 or v_rej_loc.id is not null then
    v_batch := nullif(btrim(coalesce(v_data ->> 'batch_number', '')), '');
    if v_product.track_batches and v_batch is null then
      v_batch := v_order.production_order_number;
    end if;
    v_lot := private.ensure_batch(p_company, v_product.id, 'IN_HOUSE', v_batch, case when v_product.track_batches then v_date end,
      case when v_product.track_batches then v_expiry end, v_unit_cost, 'PRODUCTION_ORDER', v_order.id,
      coalesce(v_good_loc.warehouse_id, v_rej_loc.warehouse_id), coalesce(v_good_loc.id, v_rej_loc.id), false);
  end if;
  v_number := private.next_document_number(p_company, 'FGR');
  if v_good > 0 then
    v_good_tx := private.post_movement(p_company, 'PRODUCTION_RECEIPT', v_lot, v_good_loc.id, v_good, v_unit_cost,
      'PRODUCTION_ORDER', v_order.production_order_number, v_order.id,
      'Production output ' || v_order.production_order_number || ' (' || v_number || ')', v_note, v_ts, 'PRODUCTION', v_order.id);
    v_numbers := v_numbers || (select transaction_number from public.inventory_transactions where id = v_good_tx);
  end if;
  v_rej_note := coalesce(nullif(btrim(coalesce(v_data ->> 'rejection_reason', '')), ''),
    case when v_rej > 0 and v_waste > 0 then 'Rejected and wasted in production'
         when v_rej > 0 then 'Rejected in production' when v_waste > 0 then 'Wasted in production' end);
  if v_rej_loc.id is not null then
    v_rej_tx := private.post_movement(p_company, 'PRODUCTION_RECEIPT', v_lot, v_rej_loc.id, v_rej, v_unit_cost,
      'PRODUCTION_ORDER', v_order.production_order_number, v_order.id,
      'Rejected production output ' || v_order.production_order_number || ': ' || v_rej_note, v_note, v_ts, 'PRODUCTION', v_order.id);
    v_numbers := v_numbers || (select transaction_number from public.inventory_transactions where id = v_rej_tx);
  end if;

  insert into public.production_output_receipts (company_id, receipt_number, production_order_id, product_id, batch_id,
    good_quantity, rejected_quantity, scrap_quantity, unit, good_location_id, rejected_location_id, good_transaction_id, rejected_transaction_id,
    production_date, unit_cost, quality_status, rejection_reason, over_production_reason, notes, created_by)
  values (p_company, v_number, v_order.id, v_product.id, v_lot, v_good, v_rej, v_waste, v_order.unit,
    v_good_loc.id, v_rej_loc.id, v_good_tx, v_rej_tx, v_date, v_unit_cost, 'ACCEPTED', v_rej_note,
    case when v_actual + v_waste > v_order.planned_quantity then 'Actual production recorded at completion' end, v_note, auth.uid())
  returning id into v_receipt;

  update public.production_orders
  set completed_quantity = completed_quantity + v_good, rejected_quantity = rejected_quantity + v_rej, scrap_quantity = scrap_quantity + v_waste,
      status = 'COMPLETED', actual_completion_date = v_date, completed_by = auth.uid(), completed_at = now(), completion_note = v_note
  where id = v_order.id;
  v_released := private.release_order_reservations(v_order, 'RELEASED');

  if v_actual + v_waste < v_order.planned_quantity then
    v_warn := v_warn || to_jsonb(format('Produced %s of the planned %s %s.', trim_scale(v_actual + v_waste), trim_scale(v_order.planned_quantity), v_order.unit));
  elsif v_actual + v_waste > v_order.planned_quantity then
    v_warn := v_warn || to_jsonb(format('Produced %s, more than the planned %s %s.', trim_scale(v_actual + v_waste), trim_scale(v_order.planned_quantity), v_order.unit));
  end if;
  if v_good > 0 and v_unit_cost is null then
    v_warn := v_warn || to_jsonb('The cost of some materials is unknown, so the finished goods were added without a unit cost.'::text);
  end if;

  perform private.log_production_event(p_company, v_order.id, 'PRODUCTION_RECORDED', v_from, 'COMPLETED', v_note,
    jsonb_build_object('receipt_number', v_number, 'production_date', v_date, 'actual', v_actual, 'accepted', v_good, 'rejected', v_rej,
      'wastage', v_waste, 'consumed', v_consumed, 'transaction_numbers', to_jsonb(v_numbers), 'released_reservation_quantity', v_released,
      'unit_cost', v_unit_cost));

  return jsonb_build_object('order_id', v_order.id, 'production_order_number', v_order.production_order_number, 'status', 'COMPLETED',
    'receipt_id', v_receipt, 'receipt_number', v_number, 'accepted', v_good, 'rejected', v_rej, 'wastage', v_waste, 'unit', v_order.unit,
    'unit_cost', v_unit_cost, 'consumed', v_consumed, 'transaction_numbers', to_jsonb(v_numbers),
    'released_reservation_quantity', v_released, 'warnings', v_warn);
end;
$$;

-- as 20261105090000_production_v2.sql left it
create or replace function private.production_v2_requirements(p_order uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'order_material_id', m.id, 'line_no', m.line_no, 'component_product_id', m.component_product_id,
    'sku', p.sku, 'product_name', p.product_name, 'product_type', p.product_type,
    'source_type', coalesce(bi.source_type, private.default_bom_source(p)),
    'unit', m.unit, 'quantity_per_unit', m.quantity_per_unit, 'wastage_percentage', m.wastage_percentage,
    'base_quantity', m.base_quantity, 'required', m.planned_quantity, 'issued', m.issued_quantity,
    'reserved', r.qty, 'available', s.available,
    'shortage', case when o.status in ('COMPLETED', 'CANCELLED') then 0
                     else greatest(m.planned_quantity - m.issued_quantity - r.qty - s.available, 0) end
  ) order by m.line_no), '[]'::jsonb)
  from public.production_order_materials m
  join public.production_orders o on o.id = m.production_order_id
  join public.products p on p.id = m.component_product_id
  left join public.bom_items bi on bi.bom_id = o.bom_id and bi.component_product_id = m.component_product_id
  cross join lateral (select private.order_open_reserved(o.id, m.component_product_id) as qty) r
  cross join lateral private.storage_stock(o.company_id, m.component_product_id, o.source_warehouse_id) s
  where m.production_order_id = p_order;
$$;

-- as 20261105090000_production_v2.sql left it
create or replace function public.production_v2_preview(p_product_id uuid, p_quantity numeric default null, p_warehouse_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_any_permission(array['manufacturing.read', 'production_order.create']);
  v_product public.products;
  v_bom     public.boms;
  v_wh      uuid;
  v_lines   jsonb := '[]'::jsonb;
  v_warn    jsonb := '[]'::jsonb;
begin
  select * into v_product from public.products where id = p_product_id and company_id = v_company;
  if not found then
    raise exception 'Product not found in your company.' using errcode = 'P0001';
  end if;
  v_wh := coalesce(p_warehouse_id, (select id from public.warehouses where company_id = v_company and is_default and status = 'ACTIVE' limit 1));
  v_bom := private.production_v2_active_bom(v_company, v_product.id);
  if v_product.status <> 'ACTIVE' or v_product.archived_at is not null then
    v_warn := v_warn || to_jsonb(format('%s is inactive and cannot be produced.', v_product.sku));
  end if;
  if v_bom.id is null then
    v_warn := v_warn || to_jsonb(format('%s has no active BOM. Add its components below; they become BOM version %s.', v_product.sku,
      coalesce((select max(version) from public.boms where finished_product_id = v_product.id), 0) + 1));
  elsif p_quantity is not null and p_quantity > 0 then
    select coalesce(jsonb_agg(jsonb_build_object(
      'component_product_id', r.component_product_id, 'line_no', r.line_no, 'sku', r.sku, 'product_name', r.product_name,
      'product_type', r.product_type, 'source_type', coalesce(bi.source_type, private.default_bom_source(p)), 'unit', r.unit,
      'quantity_per_unit', r.quantity_per_unit, 'wastage_percentage', r.wastage_percentage,
      'base_quantity', r.base_requirement, 'required', r.total_requirement,
      'available', s.available, 'reserved', s.reserved, 'shortage', greatest(r.total_requirement - s.available, 0),
      'unit_matches', r.unit_matches, 'component_active', r.component_active
    ) order by r.line_no), '[]'::jsonb)
    into v_lines
    from private.bom_requirement_lines(v_bom.id, round(p_quantity, 3)) r
    join public.products p on p.id = r.component_product_id
    left join public.bom_items bi on bi.bom_id = v_bom.id and bi.component_product_id = r.component_product_id
    cross join lateral private.storage_stock(v_company, r.component_product_id, v_wh) s;
    v_warn := v_warn || private.production_v2_shortage_warnings(v_lines);
  end if;
  return jsonb_build_object(
    'product', jsonb_build_object('id', v_product.id, 'sku', v_product.sku, 'product_name', v_product.product_name, 'product_type', v_product.product_type,
      'unit', v_product.base_unit, 'track_batches', v_product.track_batches, 'track_expiry', v_product.track_expiry),
    'bom', case when v_bom.id is null then null else jsonb_build_object('id', v_bom.id, 'bom_code', v_bom.bom_code, 'version', v_bom.version,
      'output_quantity', v_bom.output_quantity, 'item_count', (select count(*) from public.bom_items where bom_id = v_bom.id)) end,
    'warehouse_id', v_wh, 'lines', v_lines, 'warnings', v_warn);
end;
$$;

-- as 20261208090000_product_cost_intelligence.sql left it
create or replace function private.bom_cost_store(p_bom uuid, p_event text)
returns public.bom_cost_snapshots
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_b     public.boms;
  v_s     public.bom_cost_snapshots;
  v_lines jsonb;
  v_count integer;
  v_miss  integer;
  v_sum   numeric;
  v_known numeric;
  v_total numeric;
begin
  select * into v_b from public.boms where id = p_bom;
  if not found then return null; end if;
  with l as (
    select bi.line_no, bi.component_product_id, m.sku, bi.quantity_required q, coalesce(bi.wastage_percentage, 0) w, m.master_cost c
    from public.bom_items bi
    left join public.product_master_list m on m.id = bi.component_product_id and m.company_id = bi.company_id
    where bi.bom_id = v_b.id
  ), x as (
    select l.*, l.q * (1 + l.w / 100) * l.c as batch, round(l.q * (1 + l.w / 100) * l.c / v_b.output_quantity, 4) as per_unit from l
  )
  select coalesce(jsonb_agg(jsonb_build_object('line_no', line_no, 'component_product_id', component_product_id, 'sku', sku,
           'quantity', q, 'wastage_percentage', w, 'unit_cost', c, 'line_cost', round(batch, 2), 'per_unit', per_unit) order by line_no), '[]'::jsonb),
         count(*)::int, count(*) filter (where c is null)::int, sum(per_unit), sum(per_unit) filter (where c is not null), sum(batch)
  into v_lines, v_count, v_miss, v_sum, v_known, v_total
  from x;

  insert into public.bom_cost_snapshots as s (bom_id, company_id, finished_product_id, bom_version, output_quantity, unit_cost, known_unit_cost,
    total_cost, line_count, missing_count, status, lines, event, calculated_at)
  values (v_b.id, v_b.company_id, v_b.finished_product_id, v_b.version, v_b.output_quantity,
    case when v_count > 0 and v_miss = 0 then round(v_sum, 2) end, round(coalesce(v_known, 0), 2),
    case when v_count > 0 and v_miss = 0 then round(v_total, 2) end, v_count, v_miss,
    case when v_count = 0 then 'NO_COMPONENTS' when v_miss > 0 then 'MISSING_COSTS' else 'COMPLETE' end, v_lines, p_event, now())
  on conflict (bom_id) do update set unit_cost = excluded.unit_cost, known_unit_cost = excluded.known_unit_cost, total_cost = excluded.total_cost,
    line_count = excluded.line_count, missing_count = excluded.missing_count, status = excluded.status, lines = excluded.lines,
    event = excluded.event, calculated_at = excluded.calculated_at, output_quantity = excluded.output_quantity
  returning * into v_s;
  return v_s;
end;
$$;

-- as 20261118090000_master_versioning.sql left it
CREATE OR REPLACE FUNCTION private.production_cost_rows(p_company uuid, p_from date, p_to date, p_product uuid)
 RETURNS TABLE(row_data jsonb)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  with prod as (
    select o.*, pr.sku as hist_sku, pr.product_name as hist_name,
      (select count(*) from public.production_material_consumption c where c.production_order_id = o.id and c.status = 'POSTED') as issues,
      (select count(*) from public.production_material_consumption c where c.production_order_id = o.id and c.status = 'POSTED'
         and private.lot_average_cost(c.batch_id) is null) as uncosted_issues,
      (select sum(c.actual_quantity * private.lot_average_cost(c.batch_id)) from public.production_material_consumption c
         where c.production_order_id = o.id and c.status = 'POSTED') as material_cost,
      (select count(*) from public.production_order_materials m cross join lateral private.order_material_standard_cost(m) sc
         where m.production_order_id = o.id and sc is null) as missing_standard,
      (select sum(m.planned_quantity * sc) from public.production_order_materials m
         cross join lateral private.order_material_standard_cost(m) sc where m.production_order_id = o.id) as standard_planned
    from public.production_orders o
    cross join lateral private.hist_product(o.finished_product_id, o.product_version_id, o.product_sku_snapshot, o.product_name_snapshot) pr
    where o.company_id = p_company and o.status not in ('DRAFT', 'CANCELLED', 'PENDING_APPROVAL')
      and (p_product is null or o.finished_product_id = p_product)
      and exists (select 1 from public.production_output_receipts r where r.production_order_id = o.id and r.status = 'POSTED'
                  and r.production_date between p_from and p_to)
  ),
  outsrc as (
    select o.*, pr.sku, pr.product_name,
      (select count(*) from public.outsourcing_material_movements mv where mv.outsourcing_order_id = o.id and mv.status = 'POSTED'
         and mv.movement_type = 'CONSUMPTION') as issues,
      (select count(*) from public.outsourcing_material_movements mv where mv.outsourcing_order_id = o.id and mv.status = 'POSTED'
         and mv.movement_type = 'CONSUMPTION' and private.lot_average_cost(mv.batch_id) is null) as uncosted_issues,
      (select sum(mv.quantity * private.lot_average_cost(mv.batch_id)) from public.outsourcing_material_movements mv
         where mv.outsourcing_order_id = o.id and mv.status = 'POSTED' and mv.movement_type = 'CONSUMPTION') as material_cost
    from public.outsourcing_orders o
    join public.products pr on pr.id = o.product_id
    where o.company_id = p_company and o.accepted_quantity > 0
      and (p_product is null or o.product_id = p_product)
      and exists (select 1 from public.outsourcing_receipts r where r.outsourcing_order_id = o.id and r.status = 'POSTED'
                  and r.receipt_date between p_from and p_to)
  )
  select jsonb_build_object(
    'order_type', 'PRODUCTION', 'order_number', production_order_number, 'order_id', id, 'status', status, 'sku', hist_sku,
    'product_name', hist_name, 'unit', unit, 'good_quantity', completed_quantity, 'actual_quantity', actual_quantity,
    'material_cost', case when issues > 0 and uncosted_issues = 0 then round(material_cost, 2) end,
    'outsourcing_cost', null,
    'total_cost', case when issues > 0 and uncosted_issues = 0 then round(material_cost, 2) end,
    'cost_per_good_unit', case when issues > 0 and uncosted_issues = 0 and completed_quantity > 0 then round(material_cost / completed_quantity, 4) end,
    'standard_estimate_for_output', case when missing_standard = 0 and planned_quantity > 0
                                         then round(standard_planned * actual_quantity / planned_quantity, 2) end,
    'variance', case when issues > 0 and uncosted_issues = 0 and missing_standard = 0 and planned_quantity > 0
                     then round(material_cost - standard_planned * actual_quantity / planned_quantity, 2) end,
    'cost_status', case when issues = 0 then 'NO_MATERIAL_ISSUED' when uncosted_issues > 0 then 'COST_DATA_INCOMPLETE' else 'ACTUAL' end,
    'notes', case when uncosted_issues > 0 then format('%s of %s material issues are from lots with unknown cost', uncosted_issues, issues)
                  when missing_standard > 0 then 'No standard-cost estimate: some components have no standard cost' end)
  from prod
  union all
  select jsonb_build_object(
    'order_type', 'OUTSOURCING', 'order_number', outsourcing_order_number, 'order_id', id, 'status', status, 'sku', sku,
    'product_name', product_name, 'unit', unit, 'good_quantity', accepted_quantity, 'actual_quantity', received_quantity,
    'material_cost', case when issues = 0 then 0 when uncosted_issues = 0 then round(material_cost, 2) end,
    'outsourcing_cost', case when unit_cost is not null then round(unit_cost * accepted_quantity, 2) end,
    'total_cost', case when unit_cost is not null and uncosted_issues = 0 then round(coalesce(material_cost, 0) + unit_cost * accepted_quantity, 2) end,
    'cost_per_good_unit', case when unit_cost is not null and uncosted_issues = 0 and accepted_quantity > 0
                               then round((coalesce(material_cost, 0) + unit_cost * accepted_quantity) / accepted_quantity, 4) end,
    'standard_estimate_for_output', null,
    'variance', null,
    'cost_status', case when unit_cost is null or uncosted_issues > 0 then 'COST_DATA_INCOMPLETE' else 'ACTUAL' end,
    'notes', case when unit_cost is null then 'No price / processing charge recorded on the order'
                  when uncosted_issues > 0 then 'Some material sent to the supplier has unknown cost' end)
  from outsrc;
$function$;

-- as 20261029090000_whole_piece_quantities.sql left it
create or replace function public.production_reserve_materials(
  p_order_id        uuid,
  p_allow_partial   boolean default false,
  p_idempotency_key uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company   uuid := private.require_permission('production_material.reserve');
  v_today     date := private.company_today(v_company);
  v_previous  jsonb;
  v_order     public.production_orders;
  v_line      record;
  v_bal       record;
  v_need      numeric;
  v_take      numeric;
  v_whole     boolean;
  v_created   jsonb := '[]'::jsonb;
  v_short     jsonb := '[]'::jsonb;
  v_number    text;
  v_complete  boolean;
begin
  v_previous := private.idempotency_begin(v_company, p_idempotency_key, 'production_reserve');
  if v_previous is not null then return v_previous; end if;

  select * into v_order from public.production_orders where id = p_order_id and company_id = v_company for update;
  if not found then
    raise exception 'Production order not found in your company.' using errcode = 'P0001';
  end if;
  if v_order.status not in ('APPROVED', 'MATERIALS_RESERVED', 'IN_PROGRESS', 'PARTIALLY_COMPLETED') then
    raise exception 'Materials can only be reserved for approved orders (order is %).', v_order.status using errcode = 'P0001';
  end if;

  for v_line in
    select m.*, p.sku, p.base_unit, p.status as product_status, p.archived_at
    from public.production_order_materials m join public.products p on p.id = m.component_product_id
    where m.production_order_id = v_order.id
    order by m.line_no
    for update of m
  loop
    v_need := v_line.planned_quantity - v_line.issued_quantity - private.order_open_reserved(v_order.id, v_line.component_product_id);
    continue when v_need <= 0;
    if v_line.unit <> v_line.base_unit then
      raise exception '%: BOM unit % differs from inventory unit %; materials cannot be reserved.', v_line.sku, v_line.unit, v_line.base_unit
        using errcode = 'P0001';
    end if;
    v_whole := private.is_whole_unit(v_line.unit);
    if v_whole and v_need <> trunc(v_need) then
      raise exception '%: the open requirement of % % is not a whole number (the order was planned before whole-piece rules). Cancel this order and create it again so the plan is recalculated in whole pieces.',
        v_line.sku, trim_scale(v_need), v_line.unit using errcode = 'P0001';
    end if;

    for v_bal in
      select b.id, b.batch_id, b.location_id, b.warehouse_id, b.on_hand, b.reserved
      from public.inventory_balances b
      join public.inventory_locations l on l.id = b.location_id and l.stock_usage = 'STORAGE' and l.status = 'ACTIVE'
      join public.inventory_batches bt on bt.id = b.batch_id
      where b.company_id = v_company and b.product_id = v_line.component_product_id
        and b.warehouse_id = v_order.source_warehouse_id and b.on_hand - b.reserved > 0
        and (bt.expiry_date is null or bt.expiry_date >= v_today)
      order by bt.expiry_date nulls last, bt.created_at, b.location_id
      for update of b
    loop
      v_take := least(v_need, case when v_whole then floor(v_bal.on_hand - v_bal.reserved) else v_bal.on_hand - v_bal.reserved end);
      continue when v_take <= 0;
      update public.inventory_balances set reserved = reserved + v_take, updated_at = now() where id = v_bal.id;
      v_number := private.next_document_number(v_company, 'RES');
      insert into public.stock_reservations (company_id, reservation_number, product_id, batch_id, warehouse_id, location_id,
        quantity, reference_type, reference_number, reference_id, notes, reserved_by)
      values (v_company, v_number, v_line.component_product_id, v_bal.batch_id, v_bal.warehouse_id, v_bal.location_id, v_take,
        'PRODUCTION_ORDER', v_order.production_order_number, v_order.id, 'Material for ' || v_order.production_order_number, auth.uid());
      v_created := v_created || jsonb_build_object('reservation_number', v_number, 'sku', v_line.sku, 'quantity', v_take);
      v_need := v_need - v_take;
      exit when v_need = 0;
    end loop;

    if v_need > 0 then
      v_short := v_short || jsonb_build_object('sku', v_line.sku, 'short', v_need, 'unit', v_line.unit);
    end if;
  end loop;

  if jsonb_array_length(v_short) > 0 and not coalesce(p_allow_partial, false) then
    raise exception 'Not enough usable stock to reserve: %. Nothing was reserved.',
      (select string_agg(format('%s short by %s %s', s ->> 'sku', trim_scale((s ->> 'short')::numeric), s ->> 'unit'), '; ') from jsonb_array_elements(v_short) s)
      using errcode = 'P0001';
  end if;
  if jsonb_array_length(v_created) = 0 and jsonb_array_length(v_short) = 0 then
    raise exception 'All materials for this order are already reserved or issued.' using errcode = 'P0001';
  end if;

  v_complete := jsonb_array_length(v_short) = 0;
  if v_order.status = 'APPROVED' and v_complete then
    update public.production_orders set status = 'MATERIALS_RESERVED' where id = v_order.id;
  end if;
  perform private.log_production_event(v_company, v_order.id, 'MATERIALS_RESERVED', v_order.status,
    case when v_order.status = 'APPROVED' and v_complete then 'MATERIALS_RESERVED' else v_order.status end, null,
    jsonb_build_object('reservations', v_created, 'shortages', v_short));

  return private.idempotency_finish(v_company, p_idempotency_key, jsonb_build_object(
    'reservations', v_created, 'shortages', v_short, 'fully_reserved', v_complete,
    'status', (select status from public.production_orders where id = v_order.id)));
end;
$$;

-- as 20261013090300_production_orders.sql left it
create or replace function public.production_issue_materials(
  p_order_id          uuid,
  p_lines             jsonb,
  p_consumption_date  date default null,
  p_over_issue_reason text default null,
  p_notes             text default null,
  p_idempotency_key   uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company  uuid := private.require_permission('production_material.issue');
  v_today    date;
  v_previous jsonb;
  v_order    public.production_orders;
  v_input    jsonb;
  v_line     public.production_order_materials;
  v_product  public.products;
  v_location public.inventory_locations;
  v_lot      public.inventory_batches;
  v_qty      numeric;
  v_res      public.stock_reservations;
  v_use      numeric;
  v_consume  numeric;
  v_res_ids  uuid[];
  v_res_uses numeric[];
  v_tx       uuid;
  v_date     date;
  v_reason   text := nullif(btrim(coalesce(p_over_issue_reason, '')), '');
  v_over     boolean := false;
  v_numbers  text[] := '{}';
  i          int;
begin
  v_previous := private.idempotency_begin(v_company, p_idempotency_key, 'production_issue');
  if v_previous is not null then return v_previous; end if;
  v_today := private.company_today(v_company);
  v_date := coalesce(p_consumption_date, v_today);

  select * into v_order from public.production_orders where id = p_order_id and company_id = v_company for update;
  if not found then
    raise exception 'Production order not found in your company.' using errcode = 'P0001';
  end if;
  if v_order.status not in ('IN_PROGRESS', 'PARTIALLY_COMPLETED') then
    raise exception 'Start production before issuing materials (order is %).', v_order.status using errcode = 'P0001';
  end if;
  if v_date > v_today then
    raise exception 'The consumption date cannot be in the future.' using errcode = 'P0001';
  end if;
  if v_order.actual_start_date is not null and v_date < v_order.actual_start_date then
    raise exception 'The consumption date cannot be before production started (%).', v_order.actual_start_date using errcode = 'P0001';
  end if;
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) = 0 then
    raise exception 'Add at least one material line to issue.' using errcode = 'P0001';
  end if;

  for v_input in select value from jsonb_array_elements(p_lines) loop
    select * into v_line from public.production_order_materials
    where id = (v_input ->> 'order_material_id')::uuid and production_order_id = v_order.id
    for update;
    if not found then
      raise exception 'A material line does not belong to this order.' using errcode = 'P0001';
    end if;
    select * into v_product from public.products where id = v_line.component_product_id;
    if v_line.unit <> v_product.base_unit then
      raise exception '%: BOM unit % differs from inventory unit %; it cannot be issued.', v_product.sku, v_line.unit, v_product.base_unit
        using errcode = 'P0001';
    end if;
    begin
      v_qty := (v_input ->> 'quantity')::numeric;
    exception when others then
      raise exception '%: quantity must be a number.', v_product.sku using errcode = 'P0001';
    end;
    if v_qty is null or v_qty <= 0 or v_qty <> round(v_qty, 3) then
      raise exception '%: enter a quantity greater than zero (up to 3 decimals).', v_product.sku using errcode = 'P0001';
    end if;
    select * into v_location from public.inventory_locations where id = (v_input ->> 'location_id')::uuid and company_id = v_company;
    if not found or v_location.warehouse_id <> v_order.source_warehouse_id or v_location.stock_usage <> 'STORAGE' then
      raise exception '%: issue from a storage location in the order''s source warehouse.', v_product.sku using errcode = 'P0001';
    end if;
    select * into v_lot from public.inventory_batches
    where id = (v_input ->> 'batch_id')::uuid and company_id = v_company and product_id = v_product.id;
    if not found then
      raise exception '%: the selected batch/lot does not belong to this material.', v_product.sku using errcode = 'P0001';
    end if;

    if v_line.issued_quantity + v_qty > v_line.planned_quantity then
      v_over := true;
      if not private.has_permission(v_company, 'production_exception.approve') then
        raise exception '%: issuing % would exceed the planned % %. Over-consumption needs production_exception.approve.',
          v_product.sku, v_qty, v_line.planned_quantity, v_line.unit using errcode = '42501';
      end if;
      if v_reason is null or length(v_reason) < 5 then
        raise exception '%: issuing more than planned requires a documented reason.', v_product.sku using errcode = 'P0001';
      end if;
    end if;

    -- Fulfil this order's reservations on the same lot and location first.
    v_consume := 0;
    v_res_ids := '{}';
    v_res_uses := '{}';
    for v_res in
      select * from public.stock_reservations
      where company_id = v_company and reference_type = 'PRODUCTION_ORDER' and reference_id = v_order.id
        and batch_id = v_lot.id and location_id = v_location.id and reservation_status in ('ACTIVE', 'PARTIALLY_FULFILLED')
      order by reserved_at
      for update
    loop
      v_use := least(v_qty - v_consume, v_res.quantity - v_res.fulfilled_quantity - v_res.released_quantity);
      continue when v_use <= 0;
      v_consume := v_consume + v_use;
      v_res_ids := v_res_ids || v_res.id;
      v_res_uses := v_res_uses || v_use;
      exit when v_consume = v_qty;
    end loop;

    v_tx := private.post_movement(v_company, 'PRODUCTION_ISSUE', v_lot.id, v_location.id, v_qty, null,
      'PRODUCTION_ORDER', v_order.production_order_number, v_order.id,
      'Issued to production ' || v_order.production_order_number, p_notes,
      private.effective_timestamp(v_company, v_date), 'PRODUCTION', v_order.id, null, null, null, v_consume);

    for i in 1 .. coalesce(array_length(v_res_ids, 1), 0) loop
      update public.stock_reservations
      set fulfilled_quantity = fulfilled_quantity + v_res_uses[i],
          reservation_status = case when quantity - fulfilled_quantity - v_res_uses[i] - released_quantity = 0 then 'FULFILLED' else 'PARTIALLY_FULFILLED' end,
          updated_at = now()
      where id = v_res_ids[i];
    end loop;

    insert into public.production_material_consumption (company_id, production_order_id, order_material_id, component_product_id,
      batch_id, warehouse_id, location_id, planned_quantity, actual_quantity, unit, reserved_quantity_used, inventory_transaction_id,
      consumption_date, over_issue_reason, notes, recorded_by)
    values (v_company, v_order.id, v_line.id, v_product.id, v_lot.id, v_location.warehouse_id, v_location.id, v_line.planned_quantity,
      v_qty, v_line.unit, v_consume, v_tx, v_date,
      case when v_line.issued_quantity + v_qty > v_line.planned_quantity then v_reason end,
      nullif(btrim(coalesce(p_notes, '')), ''), auth.uid());

    update public.production_order_materials set issued_quantity = issued_quantity + v_qty where id = v_line.id;
    v_numbers := v_numbers || (select transaction_number from public.inventory_transactions where id = v_tx);
  end loop;

  perform private.log_production_event(v_company, v_order.id, 'MATERIALS_ISSUED', v_order.status, v_order.status,
    case when v_over then v_reason end,
    jsonb_build_object('transaction_numbers', to_jsonb(v_numbers), 'over_issue', v_over));

  return private.idempotency_finish(v_company, p_idempotency_key, jsonb_build_object('transaction_numbers', to_jsonb(v_numbers)));
end;
$$;

-- as 20261029090000_whole_piece_quantities.sql left it
create or replace function private.production_discrepancies(p_order public.production_orders)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(d), '[]'::jsonb) from (
    select jsonb_build_object('type', 'OUTPUT_SHORT', 'planned', p_order.planned_quantity, 'actual', p_order.actual_quantity) as d
    where p_order.actual_quantity < p_order.planned_quantity
    union all
    select jsonb_build_object('type', 'MATERIAL_UNDER_ISSUED', 'sku', p.sku, 'issued', m.issued_quantity, 'expected', s.expected, 'unit', m.unit)
    from public.production_order_materials m
    join public.products p on p.id = m.component_product_id
    cross join lateral (select private.material_standard_for_output(p_order, m) as expected) s
    where m.production_order_id = p_order.id
      and m.issued_quantity < s.expected
  ) x;
$$;

-- as 20261013090100_production_inventory_extensions.sql left it
create or replace function private.lot_average_cost(p_batch_id uuid)
returns numeric
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when count(*) = 0 or count(*) filter (where t.unit_cost is null) > 0 then null
    else round(sum(t.quantity * t.unit_cost) / nullif(sum(t.quantity), 0), 4)
  end
  from public.inventory_transactions t
  where t.batch_id = p_batch_id
    and t.transaction_type in ('OPENING_STOCK', 'RECEIPT', 'CUSTOMER_RETURN', 'ADJUSTMENT_IN', 'PRODUCTION_RECEIPT', 'SUBCONTRACT_RECEIPT')
    and not exists (select 1 from public.inventory_transactions r where r.reversal_of_transaction_id = t.id);
$$;

-- as 20261013090100_production_inventory_extensions.sql left it
create or replace function private.post_movement(
  p_company          uuid,
  p_type             text,
  p_batch_id         uuid,
  p_location_id      uuid,
  p_quantity         numeric,
  p_unit_cost        numeric,
  p_reference_type   text,
  p_reference_number text,
  p_reference_id     uuid,
  p_reason           text,
  p_notes            text,
  p_transaction_date timestamptz,
  p_document_type    text,
  p_document_id      uuid,
  p_transfer_group   uuid default null,
  p_reversal_of      uuid default null,
  p_approved_by      uuid default null,
  p_consume_reserved numeric default 0,
  p_direction        smallint default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_lot       public.inventory_batches;
  v_product   public.products;
  v_location  public.inventory_locations;
  v_wh_status text;
  v_balance   public.inventory_balances;
  v_dir       smallint;
  v_id        uuid;
  v_available numeric;
begin
  if p_quantity is null or p_quantity <= 0 then
    raise exception 'Quantity must be greater than zero.' using errcode = 'P0001';
  end if;
  if p_quantity <> round(p_quantity, 3) then
    raise exception 'Quantities support at most 3 decimal places.' using errcode = 'P0001';
  end if;
  if p_reason is null or btrim(p_reason) = '' then
    raise exception 'A reason is required for every stock movement.' using errcode = 'P0001';
  end if;
  if p_transaction_date is null or p_transaction_date > now() + interval '5 minutes' then
    raise exception 'Stock movements cannot be dated in the future.' using errcode = 'P0001';
  end if;

  v_dir := case
    when p_type in ('OPENING_STOCK', 'RECEIPT', 'TRANSFER_IN', 'ADJUSTMENT_IN', 'CUSTOMER_RETURN', 'PRODUCTION_RECEIPT', 'SUBCONTRACT_RECEIPT') then 1
    when p_type in ('ISSUE', 'TRANSFER_OUT', 'ADJUSTMENT_OUT', 'SUPPLIER_RETURN', 'PRODUCTION_ISSUE', 'SUBCONTRACT_CONSUMPTION') then -1
    when p_type = 'REVERSAL' then p_direction
  end;
  if v_dir is null then
    raise exception 'Invalid transaction type %.', p_type using errcode = 'P0001';
  end if;

  select * into v_lot from public.inventory_batches where id = p_batch_id and company_id = p_company;
  if not found then
    raise exception 'Batch/lot not found in your company.' using errcode = 'P0001';
  end if;
  select * into v_product from public.products where id = v_lot.product_id;
  select * into v_location from public.inventory_locations where id = p_location_id and company_id = p_company;
  if not found then
    raise exception 'Location not found in your company.' using errcode = 'P0001';
  end if;
  select status into v_wh_status from public.warehouses where id = v_location.warehouse_id;
  if v_location.status <> 'ACTIVE' or v_wh_status <> 'ACTIVE' then
    raise exception 'Location % is inactive and cannot be used for new transactions.', v_location.location_code using errcode = 'P0001';
  end if;
  if v_location.stock_usage = 'EXTERNAL_PROCESSING'
     and coalesce(p_document_type, '') not in ('OUTSOURCING', 'OPENING', 'ADJUSTMENT', 'COUNT', 'REVERSAL') then
    raise exception 'Location % is an external-processing location: stock there moves only through outsourcing orders.',
      v_location.location_code using errcode = 'P0001';
  end if;

  insert into public.inventory_balances (company_id, product_id, batch_id, warehouse_id, location_id, source_type)
  values (p_company, v_lot.product_id, v_lot.id, v_location.warehouse_id, v_location.id, v_lot.source_type)
  on conflict (batch_id, location_id) do nothing;

  select * into v_balance from public.inventory_balances
  where batch_id = v_lot.id and location_id = v_location.id
  for update;

  if v_dir = 1 then
    if p_consume_reserved <> 0 then
      raise exception 'Only outgoing movements can fulfil a reservation.' using errcode = 'P0001';
    end if;
    update public.inventory_balances
    set on_hand = on_hand + p_quantity,
        last_movement_at = greatest(coalesce(last_movement_at, p_transaction_date), p_transaction_date),
        updated_at = now()
    where id = v_balance.id;
  else
    if p_consume_reserved < 0 or p_consume_reserved > v_balance.reserved or p_consume_reserved > p_quantity then
      raise exception 'Reservation quantity does not match the reserved stock.' using errcode = 'P0001';
    end if;
    v_available := v_balance.on_hand - v_balance.reserved;
    if p_quantity - p_consume_reserved > v_available then
      raise exception 'Insufficient available stock for % at %: available %, requested %.',
        v_product.sku, v_location.location_code, v_available, p_quantity - p_consume_reserved
        using errcode = 'P0001';
    end if;
    update public.inventory_balances
    set on_hand = on_hand - p_quantity,
        reserved = reserved - p_consume_reserved,
        last_movement_at = greatest(coalesce(last_movement_at, p_transaction_date), p_transaction_date),
        updated_at = now()
    where id = v_balance.id;
  end if;

  insert into public.inventory_transactions (
    company_id, transaction_number, transaction_type, direction, product_id, batch_id, warehouse_id, location_id,
    quantity, unit, source_type, unit_cost, reference_type, reference_number, reference_id, reason, notes,
    transaction_date, document_type, document_id, transfer_group_id, reversal_of_transaction_id, created_by, approved_by)
  values (
    p_company, private.next_document_number(p_company, 'TXN'), p_type, v_dir, v_lot.product_id, v_lot.id,
    v_location.warehouse_id, v_location.id, p_quantity, v_product.base_unit, v_lot.source_type, p_unit_cost,
    nullif(btrim(coalesce(p_reference_type, '')), ''), nullif(btrim(coalesce(p_reference_number, '')), ''), p_reference_id,
    btrim(p_reason), nullif(btrim(coalesce(p_notes, '')), ''), p_transaction_date, p_document_type, p_document_id,
    p_transfer_group, p_reversal_of, auth.uid(), p_approved_by)
  returning id into v_id;

  return v_id;
end;
$$;

-- as 20261231090700_accounting_gst_returns.sql left it
create or replace function private.erp_reset_tables()
returns table (ord int, table_name text, category text, label text)
language sql
stable
set search_path = ''
as $$
  select * from (values
    (-13, 'gst_return_filings', 'Accounting', 'GST return filing records'),
    (-14, 'gst_2b_match_history', 'Accounting', 'GSTR-2B match history'),
    (-14, 'gst_file_access_grants', 'Accounting', 'GST file download grants'),
    (-13, 'gst_2b_matches', 'Accounting', 'GSTR-2B matches'),
    (-12, 'gst_2b_document_versions', 'Accounting', 'GSTR-2B document versions'),
    (-11, 'gst_2b_lines', 'Accounting', 'GSTR-2B imported rows'),
    (-11, 'gst_2b_documents', 'Accounting', 'GSTR-2B supplier documents'),
    (-10, 'gst_2b_imports', 'Accounting', 'GSTR-2B imports'),
    (-13, 'gst_period_current_snapshot', 'Accounting', 'GST current snapshot pointers'),
    (-13, 'gst_snapshot_documents', 'Accounting', 'GST snapshot documents'),
    (-13, 'gst_amendment_exceptions', 'Accounting', 'GST amendment exceptions'),
    (-13, 'gst_set_off_lines', 'Accounting', 'GST set-off lines'),
    (-13, 'gst_set_off_events', 'Accounting', 'GST set-off history'),
    (-13, 'gst_challan_heads', 'Accounting', 'GST challan amounts by head'),
    (-13, 'gst_sales_document_detail_history', 'Accounting', 'GST sales detail history'),
    (-12, 'gst_period_snapshots', 'Accounting', 'GST return snapshots'),
    (-12, 'gst_challan_payments', 'Accounting', 'GST challan payments'),
    (-12, 'gst_set_offs', 'Accounting', 'GST set-offs'),
    (-12, 'gst_period_events', 'Accounting', 'GST period history'),
    (-12, 'gst_return_adjustments', 'Accounting', 'GST return adjustments'),
    (-12, 'gst_sales_document_details', 'Accounting', 'GST sales document details'),
    (-12, 'gst_itc_decisions', 'Accounting', 'ITC decision history'),
    (-12, 'gst_itc_adjustments', 'Accounting', 'ITC reversals and reclaims'),
    (-11, 'gst_challans', 'Accounting', 'GST challans'),
    (-10, 'gst_return_periods', 'Accounting', 'GST return periods'),
    (-10, 'bank_reconciliation_match_items', 'Accounting', 'Bank reconciliation match lines'),
    (-9, 'bank_reconciliation_matches', 'Accounting', 'Bank reconciliation matches'),
    (-9, 'bank_reconciliations', 'Accounting', 'Saved bank reconciliations'),
    (-9, 'bank_statement_files', 'Accounting', 'Imported bank statement files'),
    (-8, 'bank_statement_lines', 'Accounting', 'Imported bank statement lines'),
    (-7, 'bank_statement_imports', 'Accounting', 'Bank statement import batches'),
    (-6, 'bank_transfers', 'Accounting', 'Bank / cash transfers'),
    (-6, 'bank_payment_assignments', 'Accounting', 'Bank / cash account of receipts and payments'),
    (-9, 'purchase_invoice_allocations', 'Accounting', 'Supplier invoice cost-centre splits'),
    (-8, 'purchase_invoice_lines', 'Accounting', 'Supplier invoice lines'),
    (-8, 'purchase_invoice_history', 'Accounting', 'Supplier invoice history'),
    (-8, 'supplier_payment_allocations', 'Accounting', 'Supplier payments allocated to invoices'),
    (-6, 'purchase_invoices', 'Accounting', 'Supplier (purchase) invoices'),
    (-8, 'accounting_cost_allocations', 'Accounting', 'Cost centre allocations'),
    (-4, 'accounting_budget_lines', 'Accounting', 'Cost centre budget lines'),
    (-4, 'accounting_budget_history', 'Accounting', 'Cost centre budget history'),
    (-3, 'accounting_budgets', 'Accounting', 'Cost centre budgets'),
    (-7, 'accounting_voucher_lines', 'Accounting', 'Accounting voucher lines'),
    (-7, 'accounting_opening_balance_lines', 'Accounting', 'Accounting opening balance lines'),
    (-6, 'accounting_posting_events', 'Accounting', 'Automatic accounting posting events'),
    (-6, 'accounting_opening_balance_batches', 'Accounting', 'Accounting opening balance batches'),
    (-5, 'accounting_vouchers', 'Accounting', 'Accounting vouchers'),
    (-3, 'support_call_signals', 'Support Centre', 'Realtime call signals'),
    (0, 'support_ticket_field_values', 'Support Centre', 'Custom ticket field values'),
    (0, 'support_ticket_products', 'Support Centre', 'Products on support tickets'),
    (0, 'support_ticket_field_layout', 'Support Centre', 'New Ticket form layout'),
    (1, 'support_ticket_field_definitions', 'Support Centre', 'Custom ticket fields'),
    (0, 'support_ticket_stage_history', 'Support Centre', 'Ticket stage history'),
    (4, 'support_pipeline_stages', 'Support Centre', 'Pipeline stages'),
    (5, 'support_pipelines', 'Support Centre', 'Support pipelines'),
    (0, 'support_customer_field_values', 'Support Centre', 'Custom customer field values'),
    (0, 'support_customer_activities', 'Support Centre', 'Customer tasks, follow-ups and appointments'),
    (-4, 'support_note_revisions', 'Support Centre', 'Note history'),
    (-2, 'support_call_events', 'Support Centre', 'Call status history'),
    (2, 'support_ticket_escalations', 'Support Centre', 'SLA warnings, breaches and escalations'),
    (3, 'support_ticket_rules', 'Support Centre', 'Ticket automation rules'),
    (3, 'support_business_calendar', 'Support Centre', 'Business hours'),
    (3, 'support_holidays', 'Support Centre', 'Holidays'),
    (3, 'support_sla_escalation_levels', 'Support Centre', 'SLA escalation levels'),
    (3, 'support_assignment_rules', 'Support Centre', 'Ticket assignment rules'),
    (0, 'support_whatsapp_messages', 'Support Centre', 'WhatsApp messages'),
    (0, 'support_whatsapp_statuses', 'Support Centre', 'WhatsApp delivery statuses'),
    (1, 'support_whatsapp_threads', 'Support Centre', 'WhatsApp contacts per conversation'),
    (3, 'support_whatsapp_templates', 'Support Centre', 'WhatsApp templates (from Meta)'),
    (3, 'support_whatsapp_webhook_events', 'Support Centre', 'WhatsApp webhook events'),
    (3, 'support_whatsapp_config', 'Support Centre', 'WhatsApp settings'),
    (0, 'support_email_messages', 'Support Centre', 'Email messages (Gmail)'),
    (1, 'support_email_templates', 'Support Centre', 'Email templates'),
    (3, 'support_email_config', 'Support Centre', 'Email settings'),
    (3, 'support_email_credentials', 'Support Centre', 'Email connection (encrypted)'),
    (3, 'support_oauth_states', 'Support Centre', 'Email authorisation requests'),
    (-1, 'support_calls', 'Support Centre', 'Phone calls'),
    (3, 'support_phone_agents', 'Support Centre', 'Phone agent lines'),
    (3, 'support_phone_config', 'Support Centre', 'Phone settings'),
    (0, 'support_attachments', 'Support Centre', 'Support attachments'),
    (0, 'support_audit_logs', 'Support Centre', 'Support activity log'),
    (0, 'support_automation_rules', 'Support Centre', 'Support automation rules'),
    (0, 'support_conversation_tags', 'Support Centre', 'Support conversation tags'),
    (0, 'support_conversation_prefs', 'Support Centre', 'Pinned / muted / favourite conversations'),
    (0, 'support_email_thread_state', 'Support Centre', 'Email starred / snoozed / folder state'),
    (0, 'support_email_sync_queue', 'Support Centre', 'Email sync queue'),
    (1, 'support_email_sync_jobs', 'Support Centre', 'Email full re-sync jobs'),
    (0, 'support_email_sync_state', 'Support Centre', 'Email sync lock and progress'),
    (0, 'support_integration_events', 'Support Centre', 'Support integration events'),
    (-3, 'support_internal_notes', 'Support Centre', 'Support internal notes'),
    (0, 'support_kb_articles', 'Support Centre', 'Knowledge base articles'),
    (0, 'support_ticket_events', 'Support Centre', 'Support ticket history'),
    (1, 'support_messages', 'Support Centre', 'Support messages and calls'),
    (1, 'support_tags', 'Support Centre', 'Support tags'),
    (2, 'support_conversations', 'Support Centre', 'Support conversations'),
    (3, 'support_tickets', 'Support Centre', 'Support tickets'),
    (5, 'support_agents', 'Support Centre', 'Support agents'),
    (4, 'support_channel_accounts', 'Support Centre', 'Support channel accounts'),
    (4, 'support_customers', 'Support Centre', 'Support customers'),
    (4, 'support_sla_policies', 'Support Centre', 'Support SLA policies'),
    (0, 'amazon_ad_change_requests', 'Amazon', 'Amazon ad change requests'),
    (0, 'amazon_ad_groups', 'Amazon', 'Amazon ad groups'),
    (0, 'amazon_ad_product_daily', 'Amazon', 'Amazon advertised-product daily data'),
    (0, 'amazon_budget_plans', 'Amazon', 'Amazon budget plans'),
    (0, 'amazon_campaign_daily', 'Amazon', 'Amazon campaign daily data'),
    (0, 'amazon_campaigns', 'Amazon', 'Amazon campaigns'),
    (0, 'amazon_inventory_snapshots', 'Amazon', 'Amazon inventory snapshots'),
    (0, 'amazon_listings', 'Amazon', 'Amazon listings'),
    (0, 'amazon_search_term_daily', 'Amazon', 'Amazon search-term daily data'),
    (0, 'amazon_sku_daily', 'Amazon', 'Amazon SKU daily sales'),
    (0, 'amazon_sync_errors', 'Amazon', 'Amazon sync errors'),
    (0, 'amazon_targets', 'Amazon', 'Amazon targets'),
    (0, 'approval_decisions', 'Approvals, notifications & imports', 'Approval decisions'),
    (0, 'billing_events', 'Billing & receivables', 'Billing history'),
    (0, 'bom_items', 'Production & BOMs', 'BOM components'),
    (0, 'bom_template_items', 'Production & BOMs', 'BOM template components'),
    (0, 'bom_cost_snapshots', 'Production & BOMs', 'BOM cost calculations'),
    (0, 'bom_change_batch_lines', 'Production & BOMs', 'Bulk BOM change lines'),
    (0, 'bom_change_approvals', 'Production & BOMs', 'Bulk BOM change approvals and history'),
    (0, 'customer_po_allocation_runs', 'Customer purchase orders', 'Customer PO allocation runs'),
    (0, 'customer_po_analysis_snapshots', 'Customer purchase orders', 'Customer PO analysis snapshots'),
    (0, 'customer_po_events', 'Customer purchase orders', 'Customer PO history'),
    (0, 'customer_po_shortage_notes', 'Customer purchase orders', 'Customer PO shortage notes'),
    (0, 'customer_product_codes', 'Customers & suppliers', 'Customer product codes'),
    (0, 'customer_return_lines', 'Sales & fulfilment', 'Customer return lines'),
    (0, 'delivery_events', 'Sales & fulfilment', 'Delivery history'),
    (0, 'erp_form_drafts', 'Approvals, notifications & imports', 'Unsaved form drafts'),
    (0, 'goods_receipt_lines', 'Supplier purchasing', 'Goods receipt lines'),
    (0, 'import_job_rows', 'Approvals, notifications & imports', 'Import rows'),
    (0, 'inventory_adjustments', 'Inventory', 'Stock adjustments'),
    (0, 'inventory_alerts', 'Inventory', 'Stock alerts'),
    (0, 'inventory_balances', 'Inventory', 'Stock balances'),
    (0, 'inventory_count_lines', 'Inventory', 'Stock count lines'),
    (0, 'inventory_opening_lines', 'Inventory', 'Opening stock lines'),
    (0, 'inventory_requests', 'Inventory', 'Stock operation requests'),
    (0, 'invoice_adjustment_note_lines', 'Billing & receivables', 'Credit / debit note lines'),
    (0, 'invoice_payment_allocations', 'Billing & receivables', 'Payment allocations'),
    (0, 'notifications', 'Approvals, notifications & imports', 'Notifications'),
    (0, 'outsourcing_material_movements', 'Outsourcing', 'Outsourcing material movements'),
    (0, 'outsourcing_order_events', 'Outsourcing', 'Outsourcing history'),
    (0, 'product_last_purchase_costs', 'Supplier purchasing', 'Last purchase costs'),
    (0, 'product_purchase_cost_events', 'Supplier purchasing', 'Purchase cost history'),
    (0, 'product_cost_history', 'Products & catalogue', 'Product cost history'),
    (0, 'product_cost_profiles', 'Products & catalogue', 'Product cost sources'),
    (0, 'production_material_consumption', 'Production & BOMs', 'Material issues'),
    (0, 'production_order_events', 'Production & BOMs', 'Production history'),
    (0, 'production_order_requests', 'Production & BOMs', 'Production order request ids'),
    (0, 'production_output_receipts', 'Production & BOMs', 'Production output'),
    (0, 'purchase_document_refs', 'Supplier purchasing', 'Supplier invoice / challan references'),
    (0, 'purchase_order_amendments', 'Supplier purchasing', 'Purchase order amendments'),
    (0, 'purchase_order_events', 'Supplier purchasing', 'Purchase order history'),
    (0, 'purchase_order_import_refs', 'Supplier purchasing', 'Purchase order import references'),
    (0, 'sales_invoice_dispatch_allocations', 'Billing & receivables', 'Invoice dispatch allocations'),
    (0, 'sales_order_events', 'Sales & fulfilment', 'Sales order history'),
    (1, 'amazon_recommendations', 'Amazon', 'Amazon recommendations'),
    (1, 'amazon_sync_jobs', 'Amazon', 'Amazon sync jobs'),
    (1, 'approval_requests', 'Approvals, notifications & imports', 'Approval requests'),
    (1, 'bom_templates', 'Production & BOMs', 'BOM templates'),
    (1, 'bom_change_batches', 'Production & BOMs', 'Bulk BOM change batches'),
    (1, 'customer_payments', 'Billing & receivables', 'Customer payments'),
    (1, 'supplier_payments', 'Customers & suppliers', 'Supplier payments'),
    (1, 'goods_receipts', 'Supplier purchasing', 'Goods receipts'),
    (1, 'import_jobs', 'Approvals, notifications & imports', 'Import jobs'),
    (1, 'inventory_counts', 'Inventory', 'Stock counts'),
    (1, 'inventory_opening_batches', 'Inventory', 'Opening stock documents'),
    (1, 'invoice_adjustment_notes', 'Billing & receivables', 'Credit / debit notes'),
    (1, 'outsourcing_order_materials', 'Outsourcing', 'Outsourcing material plans'),
    (1, 'outsourcing_receipts', 'Outsourcing', 'Outsourcing receipts'),
    (1, 'production_order_materials', 'Production & BOMs', 'Production material plans'),
    (1, 'purchase_order_lines', 'Supplier purchasing', 'Purchase order lines'),
    (1, 'sales_invoice_lines', 'Billing & receivables', 'Invoice lines'),
    (2, 'customer_returns', 'Sales & fulfilment', 'Customer returns'),
    (2, 'parties', 'Customers & suppliers', 'Ledger parties'),
    (2, 'fulfilment_lines', 'Sales & fulfilment', 'Fulfilment lines'),
    (2, 'outsourcing_orders', 'Outsourcing', 'Outsourcing orders'),
    (2, 'production_orders', 'Production & BOMs', 'Production orders'),
    (2, 'purchase_orders', 'Supplier purchasing', 'Supplier purchase orders'),
    (2, 'sales_invoices', 'Billing & receivables', 'Sales invoices'),
    (3, 'boms', 'Production & BOMs', 'Bills of materials'),
    (3, 'fulfilments', 'Sales & fulfilment', 'Fulfilments and dispatches'),
    (3, 'inventory_transactions', 'Inventory', 'Stock ledger'),
    (3, 'production_order_revisions', 'Production & BOMs', 'Production order revisions'),
    (3, 'sales_order_lines', 'Sales & fulfilment', 'Sales order lines'),
    (3, 'stock_reservations', 'Inventory', 'Stock reservations'),
    (3, 'suppliers', 'Customers & suppliers', 'Suppliers'),
    (4, 'customer_purchase_order_lines', 'Customer purchase orders', 'Customer PO lines'),
    (4, 'inventory_batches', 'Inventory', 'Stock batches / lots'),
    (4, 'sales_orders', 'Sales & fulfilment', 'Sales orders'),
    (5, 'customer_purchase_orders', 'Customer purchase orders', 'Customer purchase orders'),
    (6, 'customer_po_import_batches', 'Customer purchase orders', 'Customer PO import batches'),
    (6, 'customers', 'Customers & suppliers', 'Customers')
  ) t (ord, table_name, category, label)
  union all
  select 0, 'demo_presentation_data', 'Demo data', 'Demo presentation data'
  where exists (select 1 from pg_catalog.pg_attribute a
                where a.attrelid = to_regclass('public.demo_presentation_data') and a.attname = 'company_id' and not a.attisdropped);
$$;

drop trigger if exists production_output_component_returns on public.production_output_receipts;
drop function if exists private.production_receipt_component_returns();
drop function if exists private.production_post_component_returns(uuid, jsonb);
drop function if exists private.production_component_return_value(jsonb, numeric, boolean);
drop function if exists private.production_component_return_plan(public.production_orders, numeric, numeric, jsonb, uuid);
drop function if exists private.component_return_cost(uuid, uuid, uuid);
drop trigger if exists production_order_materials_return_flag on public.production_order_materials;
drop function if exists private.order_material_return_flag();
drop table if exists public.production_component_returns;

-- Views as 20261118090000_master_versioning.sql left them (before the columns go).
create or replace view public.production_order_list
with (security_invoker = true) as
SELECT
    o.*,
    h.sku,
    h.product_name,
    sw.warehouse_code AS source_warehouse_code,
    dw.warehouse_code AS destination_warehouse_code,
    COALESCE(m.lines, (0)::bigint) AS material_lines,
    COALESCE(m.lines_issued, (0)::bigint) AS material_lines_issued,
        CASE
            WHEN (COALESCE(m.issued_any, false) = false) THEN 'NOT_ISSUED'::text
            WHEN (m.lines_issued = m.lines) THEN 'FULLY_ISSUED'::text
            ELSE 'PARTIALLY_ISSUED'::text
        END AS material_status,
    ((o.status <> ALL (ARRAY['COMPLETED'::text, 'CANCELLED'::text])) AND (o.target_completion_date < ((now() AT TIME ZONE COALESCE(c.timezone, 'UTC'::text)))::date)) AS is_overdue
   FROM (((((production_orders o
     JOIN products p ON ((p.id = o.finished_product_id)))
     JOIN companies c ON ((c.id = o.company_id)))
     LEFT JOIN warehouses sw ON ((sw.id = o.source_warehouse_id)))
     LEFT JOIN warehouses dw ON ((dw.id = o.destination_warehouse_id)))
     LEFT JOIN ( SELECT production_order_materials.production_order_id,
            count(*) AS lines,
            count(*) FILTER (WHERE (production_order_materials.issued_quantity >= production_order_materials.planned_quantity)) AS lines_issued,
            bool_or((production_order_materials.issued_quantity > (0)::numeric)) AS issued_any
           FROM production_order_materials
          GROUP BY production_order_materials.production_order_id) m ON ((m.production_order_id = o.id)))
     CROSS JOIN LATERAL private.hist_product(o.finished_product_id, o.product_version_id, o.product_sku_snapshot, o.product_name_snapshot) h;
revoke all on public.production_order_list from anon, authenticated;
grant select on public.production_order_list to authenticated;

drop view if exists public.bom_item_list;
alter table public.production_order_materials drop column if exists return_to_stock;
alter table public.bom_items drop column if exists return_to_stock;
create view public.bom_item_list
with (security_invoker = true) as
SELECT
    bi.*,
    h.sku,
    h.product_name,
    p.product_type,
    p.base_unit AS inventory_unit,
    p.status AS product_status,
    (p.archived_at IS NOT NULL) AS product_archived,
    p.standard_cost
   FROM (bom_items bi
     JOIN products p ON ((p.id = bi.component_product_id)))
     CROSS JOIN LATERAL private.bom_item_snapshot(bi.bom_id, bi.component_product_id, bi.component_version_id) h;
revoke all on public.bom_item_list from anon, authenticated;
grant select on public.bom_item_list to authenticated;

-- Movement types as 20261013090100 left them.
alter table public.inventory_transactions drop constraint if exists inventory_transactions_transaction_type_check;
alter table public.inventory_transactions add constraint inventory_transactions_transaction_type_check check (transaction_type in (
  'OPENING_STOCK', 'RECEIPT', 'ISSUE', 'TRANSFER_OUT', 'TRANSFER_IN', 'ADJUSTMENT_IN', 'ADJUSTMENT_OUT', 'CUSTOMER_RETURN',
  'SUPPLIER_RETURN', 'REVERSAL', 'PRODUCTION_ISSUE', 'PRODUCTION_RECEIPT', 'SUBCONTRACT_CONSUMPTION', 'SUBCONTRACT_RECEIPT'));
alter table public.inventory_transactions drop constraint if exists inventory_transactions_direction_matches_type;
alter table public.inventory_transactions add constraint inventory_transactions_direction_matches_type check (
  (transaction_type in ('OPENING_STOCK', 'RECEIPT', 'TRANSFER_IN', 'ADJUSTMENT_IN', 'CUSTOMER_RETURN', 'PRODUCTION_RECEIPT', 'SUBCONTRACT_RECEIPT') and direction = 1)
  or (transaction_type in ('ISSUE', 'TRANSFER_OUT', 'ADJUSTMENT_OUT', 'SUPPLIER_RETURN', 'PRODUCTION_ISSUE', 'SUBCONTRACT_CONSUMPTION') and direction = -1)
  or (transaction_type = 'REVERSAL'));
