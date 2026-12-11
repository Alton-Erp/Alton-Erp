-- Sale quantities and customer snapshots have distinct lifecycles.
create or replace function private.so_v2_line_production_open(p_line uuid)
returns numeric language sql stable security definer set search_path = '' as $$
  select coalesce(sum(q), 0) from (
    select greatest(o.planned_quantity-o.completed_quantity,0) as q from public.production_orders o
    where o.sales_order_line_id = p_line and o.status not in ('COMPLETED', 'CANCELLED')
      and not exists (select 1 from private.production_sales_allocations a where a.production_order_id = o.id)
    union all
    select a.quantity - a.released - a.credited from private.production_sales_allocations a
    join public.production_orders o on o.id = a.production_order_id
    where a.sales_order_line_id = p_line and o.status not in ('COMPLETED', 'CANCELLED')
  ) supply;
$$;


-- Only receipt-linked completed stock is eligible for automatic allocation release.
create or replace function private.completed_sales_reservation_releasable(p_res public.stock_reservations)
returns boolean language sql stable security definer set search_path = '' as $$
  select not exists (
    select 1 from public.production_orders o
    join public.production_output_receipts r on r.production_order_id=o.id and r.company_id=o.company_id
    where o.company_id=p_res.company_id and o.status='COMPLETED' and r.status='POSTED' and r.batch_id=p_res.batch_id
      and (o.sales_order_line_id=p_res.reference_id or exists (
        select 1 from private.production_sales_allocations a
        where a.production_order_id=o.id and a.sales_order_line_id=p_res.reference_id))
  ) or exists (
    select 1 from private.po_eligible_stock(p_res.company_id,p_res.product_id,p_res.warehouse_id) b
    where b.batch_id=p_res.batch_id and b.location_id=p_res.location_id and b.eligible and b.stock_usage='STORAGE'
  );
$$;

create or replace function private.reconcile_completed_sales_allocations(p_line uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_line public.sales_order_lines;
  v_site uuid;
  v_excess numeric;
  v_take numeric;
  v_stock numeric;
  v_legacy_review numeric;
  v_a record;
  v_events jsonb := '[]';
begin
  select * into strict v_line from public.sales_order_lines where id=p_line;
  select warehouse_id into v_site from public.sales_orders where id=v_line.sales_order_id;
  perform 1 from private.production_sales_allocations a where a.sales_order_line_id=p_line
    order by a.production_order_id for update;
  select greatest(coalesce(sum(a.quantity-a.released),0)
    - greatest(v_line.quantity_ordered-v_line.quantity_cancelled-v_line.quantity_dispatched,0),0)
    into v_excess from private.production_sales_allocations a
    join public.production_orders o on o.id=a.production_order_id and o.status='COMPLETED'
    where a.sales_order_line_id=p_line;
  -- A historical direct link preserves provenance, but does not identify a releasable allocation.
  select greatest(coalesce(sum(o.completed_quantity),0) -
    greatest(v_line.quantity_ordered-v_line.quantity_cancelled-v_line.quantity_dispatched,0),0)
  into v_legacy_review from public.production_orders o
  where o.company_id=v_line.company_id and o.sales_order_line_id=p_line and o.status='COMPLETED'
    and not exists (select 1 from private.production_sales_allocations a where a.production_order_id=o.id);
  if v_excess=0 then return jsonb_build_object('released','[]'::jsonb,'review_quantity',v_legacy_review); end if;

  perform 1 from public.inventory_balances b
    where b.company_id=v_line.company_id and b.product_id=v_line.product_id order by b.id for update;
  perform 1 from public.inventory_batches b
    where b.company_id=v_line.company_id and b.product_id=v_line.product_id order by b.id for share;
  perform 1 from public.inventory_locations l
    where l.company_id=v_line.company_id and l.warehouse_id=v_site order by l.id for share;

  for v_a in select a.*,o.destination_warehouse_id from private.production_sales_allocations a
    join public.production_orders o on o.id=a.production_order_id and o.status='COMPLETED'
    where a.sales_order_line_id=p_line and a.quantity>a.released order by a.production_order_id
  loop
    exit when v_excess<=0;
    continue when v_site is null or v_a.destination_warehouse_id is distinct from v_site;
    select coalesce(sum(least(receipts.good, greatest(b.available+coalesce(owned.quantity,0),0))),0) into v_stock
    from (
      select r.batch_id,r.good_location_id,sum(r.good_quantity) as good
      from public.production_output_receipts r where r.company_id=v_line.company_id
        and r.production_order_id=v_a.production_order_id and r.status='POSTED' and r.good_quantity>0
      group by r.batch_id,r.good_location_id
    ) receipts
    join private.po_eligible_stock(v_line.company_id,v_line.product_id,v_site) b
      on b.batch_id=receipts.batch_id and b.location_id=receipts.good_location_id and b.eligible and b.stock_usage='STORAGE'
    left join lateral (
      select sum(greatest(r.quantity-r.fulfilled_quantity-r.released_quantity-private.reservation_planned(r.id),0)) as quantity
      from public.stock_reservations r where r.company_id=v_line.company_id and r.reference_type='SALES_ORDER_LINE'
        and r.reference_id=p_line and r.batch_id=b.batch_id and r.location_id=b.location_id
        and r.reservation_status in ('ACTIVE','PARTIALLY_FULFILLED') and (r.expires_at is null or r.expires_at>=now())
    ) owned on true;
    -- Goods already freed from this receipt must not justify another release.
    select greatest(v_stock-coalesce(sum(completed_released),0),0) into v_stock
      from private.production_sales_allocations where production_order_id=v_a.production_order_id;
    v_take:=least(v_excess,v_a.quantity-v_a.released,v_stock);
    if private.is_whole_unit(v_line.unit) then v_take:=trunc(v_take); end if;
    if v_take>0 then
      update private.production_sales_allocations
      set released=released+v_take,completed_released=completed_released+v_take,
        credited=least(credited,quantity-released-v_take)
      where production_order_id=v_a.production_order_id and sales_order_line_id=p_line;
      v_excess:=v_excess-v_take;
      v_events:=v_events || jsonb_build_object('production_order_id',v_a.production_order_id,'released_completed',v_take);
    end if;
  end loop;
  return jsonb_build_object('released',v_events,'review_quantity',v_excess+v_legacy_review);
end;
$$;
revoke all on function private.completed_sales_reservation_releasable(public.stock_reservations),
  private.reconcile_completed_sales_allocations(uuid) from public,anon,authenticated;

create or replace function private.record_sales_cancellation_impact()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_order public.sales_orders;
  v_excess numeric;
  v_release numeric;
  v_allocation record;
  v_allocations jsonb := '[]';
  v_completed jsonb;
begin
  if new.quantity_cancelled <= old.quantity_cancelled then return new; end if;
  select * into v_order from public.sales_orders where id = new.sales_order_id;
  v_excess := greatest(private.so_v2_line_production_open(new.id)
    - greatest(new.quantity_ordered - new.quantity_cancelled - new.quantity_dispatched - private.so_line_open_reserved(new.id), 0), 0);
  for v_allocation in
    select a.*, o.status from private.production_sales_allocations a
    join public.production_orders o on o.id = a.production_order_id
    where a.sales_order_line_id = new.id and a.released < a.quantity and o.status not in ('COMPLETED','CANCELLED')
    order by a.production_order_id for update of a
  loop
    if new.quantity_ordered = new.quantity_cancelled + new.quantity_dispatched then
      v_release := v_allocation.quantity - v_allocation.released;
    elsif v_allocation.status <> 'COMPLETED' then
      v_release := least(v_excess, v_allocation.quantity - v_allocation.released - v_allocation.credited);
    else
      v_release := 0;
    end if;
    if v_release > 0 then
      update private.production_sales_allocations set released = released + v_release,
        credited = least(credited, quantity - released - v_release)
      where production_order_id = v_allocation.production_order_id and sales_order_line_id = new.id;
      v_excess := greatest(v_excess - v_release, 0);
      v_allocations := v_allocations || jsonb_build_object('production_order_id', v_allocation.production_order_id, 'released', v_release, 'released_completed', greatest(v_release - (v_allocation.quantity - v_allocation.released - v_allocation.credited),0));
    end if;
  end loop;
  v_completed:=private.reconcile_completed_sales_allocations(new.id);
  insert into private.sales_cancellation_impacts (company_id, sales_order_id, sales_order_line_id, source, details)
  values (new.company_id, new.sales_order_id, new.id, 'LINE_CANCELLATION',
    jsonb_build_object('previous_cancelled', old.quantity_cancelled, 'quantity_cancelled', new.quantity_cancelled,
      'dispatched', new.quantity_dispatched, 'released_allocations', v_allocations || (v_completed->'released'),
      'completed_stock_review_quantity',v_completed->'review_quantity'));
  return new;
end;
$$;
drop trigger if exists sales_line_cancellation_impact on public.sales_order_lines;
create trigger sales_line_cancellation_impact after update of quantity_cancelled on public.sales_order_lines
for each row execute function private.record_sales_cancellation_impact();

create or replace function private.release_cancelled_sales_materials()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if old.order_status <> 'CANCELLED' and new.order_status = 'CANCELLED' then
    perform private.so_v2_release_materials(new.id);
  end if;
  return new;
end;
$$;
drop trigger if exists release_cancelled_sales_materials on public.sales_orders;
create trigger release_cancelled_sales_materials after update of order_status on public.sales_orders
for each row execute function private.release_cancelled_sales_materials();

create or replace function private.trim_sales_line_reservations(p_company uuid, p_line uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_line public.sales_order_lines;
  v_bom public.boms;
  v_make numeric;
  v_excess numeric;
  v_need numeric;
  v_release numeric;
  v_component record;
  v_res public.stock_reservations;
begin
  select * into strict v_line from public.sales_order_lines where id=p_line and company_id=p_company for update;
  v_excess := greatest(private.so_line_open_reserved(p_line) -
    (v_line.quantity_ordered-v_line.quantity_cancelled-v_line.quantity_dispatched),0);
  for v_res in select r.* from public.stock_reservations r where company_id=p_company and reference_id=p_line
    and reference_type='SALES_ORDER_LINE' and reservation_status in ('ACTIVE','PARTIALLY_FULFILLED')
    and private.completed_sales_reservation_releasable(r)
    order by location_id,batch_id,id for update
  loop
    exit when v_excess <= 0;
    v_release := least(v_excess, v_res.quantity-v_res.fulfilled_quantity-v_res.released_quantity-private.reservation_planned(v_res.id));
    v_excess := v_excess - private.release_reservation_qty(v_res,v_release,'RELEASED');
  end loop;
  v_make := private.so_v2_to_produce(v_line);
  v_bom := private.production_v2_active_bom(p_company,v_line.product_id);
  for v_component in
    select distinct r.product_id from public.stock_reservations r where r.company_id=p_company and r.reference_id=p_line
      and r.reference_type='SALES_ORDER_MATERIAL' and r.reservation_status in ('ACTIVE','PARTIALLY_FULFILLED') order by r.product_id
  loop
    v_need := 0;
    if v_bom.id is not null and v_make > 0 then
      select coalesce(sum(q.total_requirement),0) into v_need from private.bom_requirement_lines(v_bom.id,v_make) q
      where q.component_product_id=v_component.product_id and q.unit_matches;
    end if;
    v_excess := greatest(private.so_v2_material_reserved(p_line,v_component.product_id)-v_need,0);
    for v_res in select * from public.stock_reservations where company_id=p_company and reference_id=p_line
      and product_id=v_component.product_id and reference_type='SALES_ORDER_MATERIAL' and reservation_status in ('ACTIVE','PARTIALLY_FULFILLED')
      order by location_id,batch_id,id for update
    loop
      exit when v_excess <= 0;
      v_excess := v_excess-private.release_reservation_qty(v_res,v_excess,'RELEASED');
    end loop;
  end loop;
end;
$$;
revoke all on function private.trim_sales_line_reservations(uuid,uuid) from public,anon,authenticated;

create or replace function private.multi_po_cancel_line(p_company uuid, p_order uuid, p_line uuid, p_quantity numeric, p_reason text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_line public.sales_order_lines;
  v_so public.sales_orders;
  v_floor numeric;
begin
  if not private.has_permission(p_company, 'sales_orders.cancel') then
    raise exception 'Sales cancellation permission is required.' using errcode = '42501';
  end if;
  if nullif(btrim(p_reason), '') is null or length(p_reason) > 500 then
    raise exception 'Enter a cancellation reason of up to 500 characters.';
  end if;
  select * into strict v_so from public.sales_orders where id = p_order and company_id = p_company for update;
  select * into strict v_line from public.sales_order_lines where id = p_line and sales_order_id = p_order for update;
  if v_so.order_status in ('CANCELLED', 'FULFILLED') then raise exception 'This sales order is closed.'; end if;
  v_floor := greatest(v_line.quantity_dispatched + private.so_line_planned(v_line.id),
    private.so_line_invoiced(v_line.id));
  if p_quantity is null or p_quantity <= 0 or p_quantity <> round(p_quantity, 3)
    or (private.is_whole_unit(v_line.unit) and p_quantity <> trunc(p_quantity))
    or p_quantity > v_line.quantity_ordered - v_line.quantity_cancelled - v_floor then
    raise exception 'Cancellation exceeds eligible open quantity for %.', v_line.sku_snapshot;
  end if;
  update public.sales_order_lines set quantity_cancelled = quantity_cancelled + p_quantity where id = p_line;
  perform private.trim_sales_line_reservations(p_company,p_line);
  perform private.so_v2_price(p_order);
  perform private.so_recompute(p_order);
  perform private.log_so_event(p_company, p_order, null, null, p_line, 'EDITED', v_so.order_status, null, p_reason,
    jsonb_build_object('changes', jsonb_build_array(jsonb_build_object('line_no', v_line.line_no, 'field', 'quantity',
      'old', v_line.quantity_ordered - v_line.quantity_cancelled,
      'new', v_line.quantity_ordered - v_line.quantity_cancelled - p_quantity)),
      'cancelled_quantity', p_quantity, 'dispatched', v_line.quantity_dispatched));
  return jsonb_build_object('line_id', p_line, 'cancelled_quantity', p_quantity);
end;
$$;

create or replace function public.sales_line_cancel_quantity(p_order uuid, p_line uuid, p_quantity numeric, p_reason text, p_request uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_company uuid := private.require_permission('sales_orders.cancel');
  v_prior jsonb;
begin
  if p_request is null then raise exception 'Request identity is required.'; end if;
  v_prior := private.idempotency_begin(v_company, p_request, 'sales_line_cancel_quantity');
  if v_prior is not null then return v_prior; end if;
  return private.idempotency_finish(v_company, p_request,
    private.multi_po_cancel_line(v_company, p_order, p_line, p_quantity, p_reason));
end;
$$;

-- Candidate payload contains all source fields plus normalized SKU, EAN and quantities.

-- A reviewed defer/exclusion preserves existing orders and reservations, but suppresses new supply.
create or replace function private.multi_po_demand_on_hold(p_line uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select demand_on_hold from private.multi_po_lines where sales_order_line_id=p_line),false);
$$;

create or replace function private.so_v2_to_produce(p_line public.sales_order_lines)
returns numeric language sql stable security definer set search_path = '' as $$
  select case when private.multi_po_demand_on_hold(p_line.id) then 0
    else greatest(p_line.quantity_ordered-p_line.quantity_cancelled-p_line.quantity_dispatched
      -private.so_line_open_reserved(p_line.id)-private.so_v2_line_production_open(p_line.id),0) end;
$$;

-- Guard the existing reservations entry point without duplicating its ledger behavior.
do $$
begin
  if to_regprocedure('private.so_v2_reserve_line_before_multi_po(uuid,public.sales_orders,uuid)') is null then
    alter function private.so_v2_reserve_line(uuid,public.sales_orders,uuid) rename to so_v2_reserve_line_before_multi_po;
  end if;
end;
$$;

create or replace function private.so_v2_reserve_line(p_company uuid,p_so public.sales_orders,p_line_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if private.multi_po_demand_on_hold(p_line_id) then
    return jsonb_build_object('finished_reserved',0,'material_reserved',0,'released',0,'shortages','[]'::jsonb,
      'review_required',true);
  end if;
  if exists (select 1 from private.multi_po_lines where sales_order_line_id=p_line_id) then
    perform private.multi_po_active_warehouse(p_company,p_so.warehouse_id);
  end if;
  return private.so_v2_reserve_line_before_multi_po(p_company,p_so,p_line_id);
end;
$$;

create or replace function private.multi_po_active_warehouse(p_company uuid,p_warehouse uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.warehouses where id=p_warehouse and company_id=p_company and status='ACTIVE' for share) then
    raise exception 'Warehouse review required: select an active fulfilment warehouse in this company.';
  end if;
  return p_warehouse;
end;
$$;

create or replace function private.multi_po_review_warehouse(p_company uuid,p_existing uuid,p_rows jsonb,p_header jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_default uuid;
  v_warehouse uuid;
  v_map jsonb := coalesce(nullif(p_header->'destination_mapping','null'),'{}');
  v_row jsonb;
  v_destination text;
  v_destinations integer;
begin
  if jsonb_typeof(v_map) <> 'object' then raise exception 'Warehouse review required: invalid destination map.'; end if;
  v_default := coalesce(nullif(p_header->>'warehouse_id','')::uuid,p_existing);
  perform private.multi_po_active_warehouse(p_company,v_default);
  if p_existing is not null and p_existing <> v_default then
    raise exception 'Warehouse review required: a PO revision cannot move the existing order to another warehouse.';
  end if;
  select count(distinct nullif(x#>>'{source,destination}','')) into v_destinations from jsonb_array_elements(p_rows) x;
  if v_destinations>1 and exists (
    select 1 from jsonb_array_elements(p_rows) x
    where nullif(x#>>'{source,destination}','') is not null
      and nullif(v_map->>(x#>>'{source,destination}'),'') is null
  ) then raise exception 'Warehouse review required: explicitly map every customer destination on this PO.'; end if;
  for v_row in select value from jsonb_array_elements(p_rows) loop
    v_destination := coalesce(v_row#>>'{source,destination}','');
    if (v_row->>'destination_changed')::boolean and nullif(v_map->>v_destination,'') is null then
      raise exception 'Warehouse review required: map the changed customer destination explicitly.';
    end if;
    v_warehouse := coalesce(nullif(v_map->>v_destination,'')::uuid,v_default);
    perform private.multi_po_active_warehouse(p_company,v_warehouse);
    if v_warehouse <> v_default then
      raise exception 'Warehouse review required: this PO resolves to multiple fulfilment warehouses.';
    end if;
  end loop;
  return v_default;
end;
$$;

revoke all on function private.multi_po_demand_on_hold(uuid),
  private.so_v2_reserve_line(uuid,public.sales_orders,uuid),
  private.multi_po_active_warehouse(uuid,uuid),
  private.multi_po_review_warehouse(uuid,uuid,jsonb,jsonb) from public,anon,authenticated;


-- Every commit repeats preview inside the transaction under a lock scoped to the PO.
create or replace function private.multi_po_preview(p_company uuid, p_customer uuid, p_po text, p_rows jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_po private.multi_po_orders;
  v_order public.sales_orders;
  v_line public.sales_order_lines;
  v_prev jsonb := '[]';
  v_old jsonb;
  v_row jsonb;
  v_product public.products;
  v_sku text;
  v_ean text;
  v_key text;
  v_accepted numeric;
  v_outstanding numeric;
  v_review jsonb;
  v_identity jsonb;
  v_choice text;
  v_candidates jsonb;
  v_ambiguous_move boolean;
  v_result jsonb := '[]';
  v_issues text[] := '{}';
  v_row_issues text[];
  v_fingerprint text;
  v_seen text[] := '{}';
  v_match_count integer;
  v_currency_count integer;
  v_currency text;
  v_has_change boolean := false;
begin
  if not exists (select 1 from public.customers where company_id = p_company and id = p_customer and status = 'ACTIVE')
     or p_po is null or length(btrim(p_po)) not between 1 and 100
     or jsonb_typeof(p_rows) is distinct from 'array' or jsonb_array_length(p_rows) not between 1 and 500 then
    raise exception 'Choose an active customer, a PO number and between 1 and 500 lines.';
  end if;
  select * into v_po from private.multi_po_orders where company_id = p_company and customer_id = p_customer and po_key = lower(btrim(p_po));
  if v_po.id is not null then
    select source_snapshot -> 'rows' into v_prev from private.multi_po_revisions where po_id = v_po.id and revision = v_po.revision;
    select * into v_order from public.sales_orders where id = v_po.sales_order_id;
  else
    -- Existing sales orders can be adopted only when there is a unique product-to-line mapping.
    select count(*) into v_match_count from public.sales_orders
    where company_id = p_company and customer_id = p_customer and lower(btrim(customer_po_number)) = lower(btrim(p_po));
    if v_match_count > 1 then v_issues := array_append(v_issues, 'More than one existing sales order matches this PO.'); end if;
    if v_match_count = 1 then
      select * into v_order from public.sales_orders
      where company_id = p_company and customer_id = p_customer and lower(btrim(customer_po_number)) = lower(btrim(p_po));
      if exists (select 1 from private.multi_po_orders where sales_order_id = v_order.id) then
        v_issues := array_append(v_issues, 'This sales order is already linked to another imported PO identity.');
      end if;
    end if;
    if v_order.id is null and exists (
      select 1 from public.customer_purchase_orders
      where company_id = p_company and customer_id = p_customer and lower(btrim(customer_po_number)) = lower(btrim(p_po))
    ) then
      v_issues := array_append(v_issues, 'Convert the existing Customer PO to a sales order before importing this revision.');
    end if;
  end if;
  if v_order.order_status in ('CANCELLED', 'FULFILLED') then v_issues := array_append(v_issues, 'The matching sales order is closed.'); end if;

  select count(distinct code), min(code) into v_currency_count, v_currency from (
    select nullif(upper(btrim(r.value->>f.key)),'') as code
    from jsonb_array_elements(p_rows) r cross join (values('unit_currency'),('total_currency')) f(key)
  ) c where code is not null;
  if v_currency_count>1 or (v_currency is not null and v_currency !~ '^[A-Z]{3}$')
    or (v_order.currency is not null and v_currency is not null and v_order.currency<>v_currency) then
    v_issues := array_append(v_issues, 'Source currencies are inconsistent with this sales order.');
  end if;

  for v_row in select value from jsonb_array_elements(p_rows) loop
    v_row_issues := '{}';
    v_review := v_row->'outstanding_review';
    v_identity := v_row->'identity_review';
    v_choice := v_review->>'decision';
    if v_row ->> 'identity_override' = 'true' then
      v_row_issues := array_append(v_row_issues,'Use an audited Product Master resolution.');
    end if;
    v_sku := nullif(lower(btrim(v_row ->> 'sku')), '');
    v_ean := nullif(btrim(v_row ->> 'ean'), '');
    v_accepted := private.so_v2_num(v_row, 'accepted', 'Accepted quantity');
    select count(*) into v_match_count from public.products p
    where p.company_id = p_company and p.archived_at is null and p.status = 'ACTIVE'
      and (lower(p.sku) = v_sku or p.ean = v_ean);
    v_product := null;
    if v_match_count = 1 then
      select * into v_product from public.products p
      where p.company_id = p_company and p.archived_at is null and p.status = 'ACTIVE'
        and (v_sku is null or lower(p.sku) = v_sku) and (v_ean is null or p.ean = v_ean)
        and (v_sku is not null or v_ean is not null);
    end if;
    select coalesce(jsonb_agg(to_jsonb(candidate)),'[]') into v_candidates from (
      select p.id,p.sku,p.ean,p.product_name,c.collection,coalesce(c.category,'UNCLASSIFIED') as category
      from public.products p left join private.production_report_classes c on c.company_id=p.company_id and c.product_id=p.id
      where p.company_id=p_company and p.archived_at is null and p.status='ACTIVE'
        and (lower(p.sku)=v_sku or p.ean=v_ean)
      order by p.sku,p.id limit 10
    ) candidate;
    if jsonb_typeof(v_identity)='object' then
      if not private.has_permission(p_company,'customer_po.match')
        or length(trim(coalesce(v_identity->>'reason',''))) not between 3 and 500
        or not exists (select 1 from jsonb_array_elements(v_candidates) c where c->>'id'=v_identity->>'product_id') then
        v_row_issues := array_append(v_row_issues,'Product resolution requires matching permission, an eligible candidate and a reason.');
      else
        select * into v_product from public.products where id=(v_identity->>'product_id')::uuid and company_id=p_company;
      end if;
    end if;
    if v_product.id is null then
      v_row_issues := array_append(v_row_issues, 'SKU/EAN conflict, duplicate or unmatched product.');
    end if;
    v_outstanding := private.so_v2_num(v_row,'outstanding','Outstanding quantity');
    if v_outstanding is null then
      if v_choice is null or v_choice not in ('VERIFY','ZERO','DEFER','EXCLUDE') then
        v_row_issues := array_append(v_row_issues,'Blank outstanding quantity requires an explicit review decision.');
      elsif not private.has_permission(p_company,'customer_po.revise') then
        v_row_issues := array_append(v_row_issues,'Outstanding review requires customer PO revision permission.');
      elsif length(trim(coalesce(v_review->>'reason',''))) not between 3 and 500 then
        v_row_issues := array_append(v_row_issues,'Outstanding review requires a documented reason.');
      elsif v_choice in ('VERIFY','ZERO') and (
        coalesce(v_review->>'verification_method','') not in ('CUSTOMER_CONFIRMATION','AMENDED_CUSTOMER_PO','VERIFIED_CUSTOMER_PORTAL')
        or length(btrim(coalesce(v_review->>'evidence_reference',''))) not between 3 and 250
        or lower(btrim(v_review->>'evidence_reference')) in ('confirmed','verified','acknowledged','yes','ok','unknown','n/a')
        or lower(btrim(v_review->>'evidence_reference')) = lower(btrim(v_review->>'reason'))
      ) then
        v_row_issues := array_append(v_row_issues,'Provide a verification method and a distinct customer evidence reference.');
      elsif v_choice='VERIFY' then
        v_outstanding := private.so_v2_num(v_review,'quantity','Verified outstanding quantity');
        if v_outstanding is null or v_outstanding<=0 then
          v_row_issues := array_append(v_row_issues,'Enter a positive verified quantity or explicitly confirm zero.');
        end if;
      elsif v_choice='ZERO' then
        v_outstanding := 0;
      end if;
    elsif v_choice is not null then
      v_row_issues := array_append(v_row_issues,'Outstanding review decisions only apply to blank source quantities.');
    end if;
    if v_outstanding is not null and (v_outstanding<0 or v_outstanding>v_accepted
      or v_outstanding<>round(v_outstanding,3)
      or (v_product.id is not null and private.is_whole_unit(v_product.base_unit) and v_outstanding<>trunc(v_outstanding))) then
      v_row_issues := array_append(v_row_issues,'Outstanding quantity must be within the accepted quantity and valid for the product unit.');
    end if;
    if v_accepted is null or v_accepted < 0 or v_accepted <> round(v_accepted, 3)
      or (v_product.id is not null and private.is_whole_unit(v_product.base_unit) and v_accepted <> trunc(v_accepted)) then
      v_row_issues := array_append(v_row_issues, 'Invalid accepted quantity.');
    end if;
    if exists (select 1 from unnest(array['outstanding', 'received', 'requested', 'unit_cost']) as k
      where private.so_v2_num(v_row, k, k) < 0) then
      v_row_issues := array_append(v_row_issues, 'Source quantities and costs must be nonnegative.');
    end if;
    if v_accepted is not null and (private.so_v2_num(v_row,'received','Received quantity') > v_accepted
      or private.so_v2_num(v_row,'outstanding','Outstanding quantity') > v_accepted) then
      v_row_issues := array_append(v_row_issues, 'Received or outstanding quantity exceeds accepted quantity.');
    end if;
    v_key := coalesce(nullif(btrim(v_row ->> 'line_ref'), ''),
      jsonb_build_array(v_product.id, lower(btrim(coalesce(v_row ->> 'destination', ''))),
        upper(btrim(coalesce(v_row ->> 'asin', ''))))::text);
    if v_key = any(v_seen) then v_row_issues := array_append(v_row_issues, 'Duplicate source line. Map a stable customer line ID.'); end if;
    v_seen := array_append(v_seen, v_key);
    v_line := null;
    v_old := null;
    if v_po.id is not null then
      select l.* into v_line from public.sales_order_lines l join private.multi_po_lines m on m.sales_order_line_id = l.id
      where m.po_id = v_po.id and m.source_key = v_key;
      select x into v_old from jsonb_array_elements(coalesce(v_prev, '[]')) x where x ->> 'source_key' = v_key;
    elsif v_order.id is not null and v_product.id is not null then
      select count(*) into v_match_count from public.sales_order_lines where sales_order_id = v_order.id and product_id = v_product.id;
      if v_match_count > 1 then v_row_issues := array_append(v_row_issues, 'Repeated product on the existing order needs manual reconciliation.'); end if;
      if v_match_count = 1 then
        select * into v_line from public.sales_order_lines where sales_order_id = v_order.id and product_id = v_product.id;
      end if;
    end if;
    if v_line.id is not null and v_line.product_id <> v_product.id then
      v_row_issues := array_append(v_row_issues, 'The source line is already linked to a different product.');
    end if;
    if v_line.id is not null and exists (select 1 from jsonb_array_elements(v_result) x where x ->> 'line_id' = v_line.id::text) then
      v_row_issues := array_append(v_row_issues, 'Two source rows match the same existing sales order line.');
    end if;
    v_ambiguous_move := v_po.id is not null and v_line.id is null and v_old is null
      and exists (select 1 from jsonb_array_elements(coalesce(v_prev,'[]')) old
        where old->>'product_id'=v_product.id::text and old #>> '{source,destination}' is distinct from v_row->>'destination'
          and not exists (select 1 from jsonb_array_elements(p_rows) supplied
            where lower(trim(supplied->>'sku'))=lower(trim(old#>>'{source,sku}'))
              and supplied->>'destination'=old#>>'{source,destination}'));
    if v_ambiguous_move then
      v_row_issues := array_append(v_row_issues,'Destination change is ambiguous. Provide the stable source line identity for review.');
    end if;
    v_result := v_result || jsonb_build_object(
      'destination_changed', (
        v_line.id is not null and ((v_old is not null and
          v_old #>> '{source,destination}' is distinct from v_row->>'destination')
          or (v_old is null and v_row->>'destination' is not null)))
        or (v_order.id is not null and v_line.id is null and v_row->>'destination' is not null
          and not exists (select 1 from jsonb_array_elements(coalesce(v_prev,'[]')) prior
            where prior#>>'{source,destination}'=v_row->>'destination')),
      'outstanding_quantity',v_outstanding,'mapping_candidates',v_candidates,
      'effective_quantity',case when v_outstanding is null then null
        else least(v_accepted,v_outstanding+coalesce(v_line.quantity_dispatched,0)) end,
      'source_key', v_key, 'source', v_row, 'product_id', v_product.id, 'sku', v_product.sku,
      'product_name', v_product.product_name, 'unit', v_product.base_unit, 'line_id', v_line.id,
      'ordered', v_line.quantity_ordered, 'cancelled', v_line.quantity_cancelled, 'dispatched', v_line.quantity_dispatched,
      'finished_reserved', private.so_line_open_reserved(v_line.id),
      'materials_reserved', private.so_v2_material_reserved(v_line.id), 'open_production', private.so_v2_line_production_open(v_line.id),
      'previous_accepted', coalesce((v_old #>> '{source,accepted}')::numeric, v_line.quantity_ordered - v_line.quantity_cancelled),
      'previous_outstanding', v_old #> '{source,outstanding}', 'errors', to_jsonb(v_row_issues));
    v_has_change := v_has_change or cardinality(v_row_issues) > 0;
  end loop;
  select md5(coalesce(jsonb_agg(jsonb_build_array(
    x ->> 'source_key', (x -> 'source') - 'row_number'
  ) order by x ->> 'source_key', ((x -> 'source') - 'row_number')::text), '[]')::text)
  into v_fingerprint from jsonb_array_elements(v_result) x;

  return jsonb_build_object('po', btrim(p_po), 'sales_order_id', v_order.id, 'warehouse_id',v_order.warehouse_id, 'revision', coalesce(v_po.revision, 0),
    'fingerprint', v_fingerprint, 'currency', v_currency, 'rows', v_result, 'errors', to_jsonb(v_issues), 'blocked', cardinality(v_issues) > 0 or v_has_change,
    'missing', (select coalesce(jsonb_agg(x || jsonb_build_object('line_id',l.id,'ordered',l.quantity_ordered,
      'cancelled',l.quantity_cancelled,'dispatched',l.quantity_dispatched)), '[]')
      from jsonb_array_elements(coalesce(v_prev,'[]')) x
      left join private.multi_po_lines m on m.po_id=v_po.id and m.source_key=x->>'source_key'
      left join public.sales_order_lines l on l.id=m.sales_order_line_id
      where not (x->>'source_key'=any(v_seen))),
    'identical', coalesce(v_fingerprint = (select fingerprint from private.multi_po_revisions where po_id = v_po.id and revision = v_po.revision), false));
end;
$$;

create or replace function public.sales_multi_po_preview(p_customer uuid, p_po text, p_rows jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_company uuid := private.require_permission('customer_po.import');
begin
  if not (private.has_permission(v_company, 'sales_orders.create') or private.has_permission(v_company, 'sales_orders.update')) then
    raise exception 'Sales create or update permission is required.' using errcode = '42501';
  end if;
  return private.multi_po_preview(v_company, p_customer, p_po, p_rows);
end;
$$;


-- Apply recomputes precisely the same scope after acquiring the order and line locks.
create or replace function private.multi_po_cancellation_scope(
  p_company uuid,p_customer uuid,p_po text,p_rows jsonb,p_header jsonb,p_preview jsonb,
  p_order public.sales_orders,p_warehouse uuid,p_cancel_missing boolean,p_reason text)
returns jsonb language sql stable security definer set search_path = '' as $$
  with reductions as (
    select (x->>'line_id')::uuid as line_id, x->>'sku' as sku,
      (x->>'ordered')::numeric-(x->>'cancelled')::numeric-(x->>'effective_quantity')::numeric as quantity
    from jsonb_array_elements(p_preview->'rows') x
    where x->>'effective_quantity' is not null and x->>'line_id' is not null
    union all
    select l.id,l.sku_snapshot,l.quantity_ordered-l.quantity_cancelled-l.quantity_dispatched
    from jsonb_array_elements(p_preview->'missing') x
    join private.multi_po_orders o on o.company_id=p_company and o.customer_id=p_customer and o.po_key=lower(btrim(p_po))
    join private.multi_po_lines m on m.po_id=o.id and m.source_key=x->>'source_key'
    join public.sales_order_lines l on l.id=m.sales_order_line_id
    where coalesce(p_cancel_missing,false)
  )
  select jsonb_build_object(
    'company',p_company,'customer',p_customer,'po',lower(btrim(p_po)), 'order_id',p_order.id,
    'revision',p_preview->'revision','source_snapshot',p_rows,'header',coalesce(p_header,'{}')-'cancellation_approval',
    'warehouse',p_warehouse,'reviewer',auth.uid(),'reason',btrim(p_reason),'cancel_missing',coalesce(p_cancel_missing,false),
    'order_state',to_jsonb(p_order),'line_impact',p_preview->'rows',
    'line_state',coalesce((select jsonb_agg(to_jsonb(l) || jsonb_build_object(
      'planned',private.so_line_planned(l.id),'invoiced',private.so_line_invoiced(l.id)) order by l.id)
      from public.sales_order_lines l where l.sales_order_id=p_order.id),'[]'),
    'reductions',coalesce((select jsonb_agg(to_jsonb(r) order by line_id) from reductions r where quantity>0),'[]'));
$$;

create or replace function public.sales_multi_po_review_cancellation(
  p_customer uuid,p_po text,p_rows jsonb,p_header jsonb,p_revision integer,p_fingerprint text,
  p_cancel_missing boolean,p_reason text,p_expected_reductions jsonb default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_company uuid := private.require_permission('customer_po.import');
  v_preview jsonb;
  v_order public.sales_orders;
  v_warehouse uuid;
  v_scope jsonb;
  v_session uuid;
  v_approval uuid;
begin
  perform private.require_permission('customer_po.revise');
  perform private.require_permission('sales_orders.update');
  perform private.require_permission('sales_orders.cancel');
  if length(btrim(coalesce(p_reason,''))) not between 3 and 500
    or coalesce(p_header->>'source_file_sha256','') !~ '^[0-9a-f]{64}$'
    or nullif(p_header->>'import_session','') is null then
    raise exception 'Provide the import session, source file fingerprint and cancellation reason.';
  end if;
  v_session := (p_header->>'import_session')::uuid;
  perform pg_advisory_xact_lock(hashtextextended(v_company::text || ':' || p_customer::text || ':' || lower(btrim(p_po)), 0));
  v_preview := private.multi_po_preview(v_company,p_customer,p_po,p_rows);
  select * into v_order from public.sales_orders where id=(v_preview->>'sales_order_id')::uuid for update;
  if not found or v_order.warehouse_id is null then raise exception 'Cancellation review requires an existing sales order and fulfilment site.'; end if;
  perform 1 from public.sales_order_lines where sales_order_id=v_order.id order by id for update;
  v_preview := private.multi_po_preview(v_company,p_customer,p_po,p_rows);
  if (v_preview->>'blocked')::boolean or p_revision is distinct from (v_preview->>'revision')::integer
    or p_fingerprint is distinct from v_preview->>'fingerprint' then raise exception 'The revision changed. Review it again.'; end if;
  v_warehouse := private.multi_po_review_warehouse(v_company,v_order.warehouse_id,v_preview->'rows',p_header);
  v_scope := private.multi_po_cancellation_scope(v_company,p_customer,p_po,p_rows,p_header,v_preview,v_order,v_warehouse,p_cancel_missing,p_reason);
  if v_scope->'reductions'='[]'::jsonb or nullif(p_expected_reductions,'null'::jsonb) is null then
    return jsonb_build_object('scope',v_scope-'source_snapshot'-'order_state'-'line_state'-'line_impact'-'header','approval',null,'scope_fingerprint',encode(sha256(convert_to(v_scope::text,'UTF8')),'hex'));
  end if;
  if p_expected_reductions->'reductions' is distinct from v_scope->'reductions'
    or p_expected_reductions->>'scope_fingerprint' is distinct from encode(sha256(convert_to(v_scope::text,'UTF8')),'hex') then
    raise exception 'The proposed cancellation quantities changed. Review the updated revision.';
  end if;
  delete from private.multi_po_cancellation_approvals where expires_at<=clock_timestamp();
  insert into private.multi_po_cancellation_approvals(company_id,reviewer_id,import_session,scope)
  values(v_company,auth.uid(),v_session,v_scope) returning id into v_approval;
  return jsonb_build_object('scope',v_scope-'source_snapshot'-'order_state'-'line_state'-'line_impact'-'header','approval',v_approval);
end;
$$;
revoke all on function private.multi_po_cancellation_scope(uuid,uuid,text,jsonb,jsonb,jsonb,public.sales_orders,uuid,boolean,text) from public,anon,authenticated;
revoke all on function public.sales_multi_po_review_cancellation(uuid,text,jsonb,jsonb,integer,text,boolean,text,jsonb) from public,anon;
grant execute on function public.sales_multi_po_review_cancellation(uuid,text,jsonb,jsonb,integer,text,boolean,text,jsonb) to authenticated;

create or replace function public.sales_multi_po_apply(p_customer uuid, p_po text, p_rows jsonb, p_header jsonb,
  p_revision integer, p_fingerprint text, p_allow_reductions boolean, p_cancel_missing boolean, p_reason text, p_request uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_company uuid := private.require_permission('customer_po.import');
  v_prior jsonb;
  v_preview jsonb;
  v_result jsonb;
  v_order public.sales_orders;
  v_po private.multi_po_orders;
  v_line public.sales_order_lines;
  v_row jsonb;
  v_rows jsonb;
  v_qty numeric;
  v_delta numeric;
  v_line_no integer := 0;
  v_changes jsonb := '[]';
  v_product uuid;
  v_context text;
  v_warehouse uuid;
  v_sales_lines jsonb;
  v_scope jsonb;
  v_approval uuid;
begin
  if p_request is null then raise exception 'Request identity is required.'; end if;
  if not (private.has_permission(v_company, 'sales_orders.create') or private.has_permission(v_company, 'sales_orders.update')) then
    raise exception 'Sales create or update permission is required.' using errcode = '42501';
  end if;
  if coalesce(p_allow_reductions,false) or nullif(p_header->>'cancellation_approval','') is not null then
    perform private.require_permission('customer_po.revise');
    perform private.require_permission('sales_orders.update');
    perform private.require_permission('sales_orders.cancel');
  end if;
  v_prior := private.idempotency_begin(v_company, p_request, 'sales_multi_po_apply');
  if v_prior is not null then return v_prior; end if;
  perform pg_advisory_xact_lock(hashtextextended(v_company::text || ':' || p_customer::text || ':' || lower(btrim(p_po)), 0));
  v_preview := private.multi_po_preview(v_company, p_customer, p_po, p_rows);
  if v_preview ->> 'sales_order_id' is not null then
    select * into strict v_order from public.sales_orders where id = (v_preview ->> 'sales_order_id')::uuid for update;
    perform 1 from public.sales_order_lines where sales_order_id=v_order.id order by id for update;
    v_preview := private.multi_po_preview(v_company, p_customer, p_po, p_rows);
  end if;
  if p_fingerprint is distinct from v_preview ->> 'fingerprint' then raise exception 'Source data changed. Preview it again.'; end if;
  if v_order.id is not null and v_order.warehouse_id is null then
    raise exception 'Warehouse review required: assign the existing sales order fulfilment warehouse first.';
  end if;
  v_warehouse := private.multi_po_review_warehouse(v_company,v_order.warehouse_id,v_preview->'rows',p_header);
  if (v_preview ->> 'identical')::boolean and not (v_preview->>'blocked')::boolean
    and not coalesce(p_cancel_missing, false) and nullif(p_header->>'cancellation_approval','') is null then
    return private.idempotency_finish(v_company, p_request, jsonb_build_object('status', 'UNCHANGED',
      'sales_order_id', v_preview ->> 'sales_order_id', 'revision', v_preview -> 'revision'));
  end if;
  if p_revision is distinct from (v_preview ->> 'revision')::integer or (v_preview ->> 'blocked')::boolean then
    raise exception 'The PO changed since preview or has unresolved validation errors.';
  end if;
  if v_order.id is not null then
    v_scope := private.multi_po_cancellation_scope(v_company,p_customer,p_po,p_rows,p_header,v_preview,v_order,v_warehouse,p_cancel_missing,p_reason);
    if v_scope->'reductions'<>'[]'::jsonb or nullif(p_header->>'cancellation_approval','') is not null then
      if not coalesce(p_allow_reductions,false) then raise exception 'Approve reduced outstanding demand before committing.'; end if;
      perform private.require_permission('sales_orders.cancel');
      delete from private.multi_po_cancellation_approvals
      where id=nullif(p_header->>'cancellation_approval','')::uuid and company_id=v_company and reviewer_id=auth.uid()
        and import_session=nullif(p_header->>'import_session','')::uuid and scope=v_scope and expires_at>clock_timestamp()
      returning id into v_approval;
      if v_approval is null then raise exception 'Current scoped cancellation approval is required.'; end if;
    end if;
  end if;
  select coalesce(jsonb_agg(x || case
    when jsonb_typeof(x#>'{source,outstanding_review}')='object' or jsonb_typeof(x#>'{source,identity_review}')='object'
    then jsonb_build_object('reviewed_by',auth.uid(),'reviewed_at',transaction_timestamp()) else '{}' end order by ordinal),'[]')
  into v_rows from jsonb_array_elements(v_preview->'rows') with ordinality arr(x,ordinal);
  select jsonb_agg(jsonb_build_object('product_id',x->'product_id','quantity',x->'effective_quantity',
    'unit_price',x#>'{source,unit_cost}') order by ordinal) into v_sales_lines
  from jsonb_array_elements(v_rows) with ordinality arr(x,ordinal) where (x->>'effective_quantity')::numeric>0;
  if v_order.id is null and v_sales_lines is not null then
    perform private.require_permission('sales_orders.create');
    v_context := (select string_agg(distinct x #>> '{source,destination}', ', ') from jsonb_array_elements(v_rows) x);
    v_result := public.sales_order_v2_save(null, jsonb_build_object(
      'customer_id', p_customer, 'customer_po_number', btrim(p_po), 'customer_reference', btrim(p_po),
      'order_date', p_header -> 'order_date', 'warehouse_id', v_warehouse,
      'shipping_address', left(v_context, 1000), 'expiry_date', p_header -> 'expiry_date', 'currency', v_preview -> 'currency'),
      v_sales_lines, gen_random_uuid());
    select * into strict v_order from public.sales_orders where id = (v_result ->> 'sales_order_id')::uuid for update;
    v_context := 'NEW';
  elsif v_order.id is null then
    perform private.require_permission('sales_orders.create');
    v_context := 'REVIEW_ONLY';
  else
    perform private.require_permission('customer_po.revise');
    perform private.require_permission('sales_orders.update');
    v_context := 'REVISED';
  end if;

  insert into private.multi_po_orders(company_id, customer_id, po_key, sales_order_id)
  values(v_company, p_customer, lower(btrim(p_po)), v_order.id)
  on conflict (company_id, customer_id, po_key) do update
  set sales_order_id=coalesce(private.multi_po_orders.sales_order_id,excluded.sales_order_id);
  select * into strict v_po from private.multi_po_orders
  where company_id = v_company and customer_id = p_customer and po_key = lower(btrim(p_po)) for update;

  for v_row in select value from jsonb_array_elements(v_rows) loop
    v_qty := (v_row ->> 'effective_quantity')::numeric;
    if v_context='REVIEW_ONLY' then continue; end if;
    if v_qty is null then
      if v_row->>'line_id' is not null and v_row#>>'{source,outstanding_review,decision}'='DEFER' then
        insert into private.multi_po_lines(po_id,source_key,sales_order_line_id,demand_on_hold)
        values(v_po.id,v_row->>'source_key',(v_row->>'line_id')::uuid,true)
        on conflict (po_id,source_key) do update set demand_on_hold=true;
      end if;
      continue;
    end if;
    v_product := (v_row ->> 'product_id')::uuid;
    v_line := null;
    if v_context = 'NEW' and v_qty > 0 then
      v_line_no := v_line_no + 1;
      select * into strict v_line from public.sales_order_lines where sales_order_id = v_order.id and line_no = v_line_no;
    elsif v_row ->> 'line_id' is not null then
      select * into strict v_line from public.sales_order_lines where id = (v_row ->> 'line_id')::uuid and sales_order_id = v_order.id for update;
      update private.multi_po_lines set demand_on_hold=false where po_id=v_po.id and source_key=v_row->>'source_key';
      v_delta := v_qty - (v_line.quantity_ordered - v_line.quantity_cancelled);
      if v_delta < 0 then
        if not coalesce(p_allow_reductions, false) then raise exception 'Approve reduced outstanding demand before committing.'; end if;
        perform private.multi_po_cancel_line(v_company, v_order.id, v_line.id, -v_delta, p_reason);
      elsif v_delta > 0 then
        update public.sales_order_lines set quantity_ordered = quantity_ordered + v_delta where id = v_line.id;
        perform private.so_v2_reserve_line(v_company, v_order, v_line.id);
      end if;
      if v_delta <> 0 then
        v_changes := v_changes || jsonb_build_object('line_id', v_line.id, 'sku', v_line.sku_snapshot, 'delta', v_delta,
          'previous', v_line.quantity_ordered-v_line.quantity_cancelled, 'revised', v_qty);
      end if;
    elsif v_qty > 0 then
      insert into public.sales_order_lines (company_id, sales_order_id, line_no, product_id, sku_snapshot, product_name_snapshot,
        quantity_ordered, unit, unit_price_snapshot, gst_rate, currency, requested_delivery_date)
      select v_company, v_order.id, (select coalesce(max(line_no), 0) + 1 from public.sales_order_lines where sales_order_id = v_order.id),
        p.id, p.sku, p.product_name, v_qty, p.base_unit, coalesce((v_row #>> '{source,unit_cost}')::numeric, p.selling_price),
        p.gst_rate, v_order.currency, (v_row #>> '{source,expected_date}')::date
      from public.products p where p.id = v_product and p.company_id = v_company returning * into strict v_line;
      perform private.so_v2_reserve_line(v_company, v_order, v_line.id);
      v_changes := v_changes || jsonb_build_object('line_id', v_line.id, 'sku', v_line.sku_snapshot, 'delta', v_qty, 'revised', v_qty);
    end if;
    if v_line.id is not null then
      if v_context = 'NEW' and v_row #>> '{source,expected_date}' is not null then
        update public.sales_order_lines set requested_delivery_date = (v_row #>> '{source,expected_date}')::date where id = v_line.id;
      end if;
      insert into private.multi_po_lines(po_id, source_key, sales_order_line_id)
      values (v_po.id, v_row ->> 'source_key', v_line.id) on conflict (po_id, source_key) do update set demand_on_hold=false;
    end if;
  end loop;

  if coalesce(p_cancel_missing, false) then
    if not coalesce(p_allow_reductions, false) then raise exception 'Approve cancellation before removing missing lines.'; end if;
    for v_row in select value from jsonb_array_elements(v_preview -> 'missing') loop
      select l.* into v_line from public.sales_order_lines l join private.multi_po_lines m on m.sales_order_line_id = l.id
      where m.po_id = v_po.id and m.source_key = v_row ->> 'source_key' for update of l;
      if found and v_line.quantity_ordered > v_line.quantity_cancelled + v_line.quantity_dispatched then
        v_delta := v_line.quantity_ordered - v_line.quantity_cancelled - v_line.quantity_dispatched;
        perform private.multi_po_cancel_line(v_company, v_order.id, v_line.id, v_delta, p_reason);
        v_changes := v_changes || jsonb_build_object('line_id', v_line.id, 'sku', v_line.sku_snapshot, 'delta', -v_delta, 'missing', true);
      end if;
    end loop;
  else
    -- An incomplete source preserves prior accepted quantities for omitted identities.
    v_rows := v_rows || (v_preview -> 'missing');
  end if;

  if v_order.id is not null then
    perform private.so_v2_price(v_order.id);
    perform private.so_recompute(v_order.id);
  end if;
  update private.multi_po_orders set revision = revision + 1 where id = v_po.id returning revision into v_po.revision;
  insert into private.multi_po_revisions(po_id, revision, fingerprint, source_snapshot, changes, reason, approved_by)
  values (v_po.id, v_po.revision, p_fingerprint,
    jsonb_build_object('po', btrim(p_po), 'rows', v_rows, 'received_rows', p_rows, 'header', coalesce(p_header, '{}')),
    v_changes, p_reason, auth.uid());
  perform private.write_audit_log(v_company, 'sales_order.multi_po_revision', 'sales_order', coalesce(v_order.id,v_po.id)::text,
    jsonb_build_object('revision', v_po.revision, 'changes', v_changes, 'reason', p_reason, 'authoritative', coalesce(p_cancel_missing, false), 'cancellation_approval',v_approval));
  return private.idempotency_finish(v_company, p_request, jsonb_build_object('status', v_context,
    'sales_order_id', v_order.id, 'revision', v_po.revision, 'changes', v_changes,
    'committed_rows',(select count(*) from jsonb_array_elements(v_preview->'rows') x where (x->>'effective_quantity')::numeric>0),
    'deferred_rows',(select count(*) from jsonb_array_elements(v_preview->'rows') x where x#>>'{source,outstanding_review,decision}'='DEFER'),
    'excluded_rows',(select count(*) from jsonb_array_elements(v_preview->'rows') x where x#>>'{source,outstanding_review,decision}'='EXCLUDE')));
end;
$$;

create or replace function public.sales_multi_po_profile(p_customer uuid, p_profile jsonb default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_company uuid := private.require_permission('customer_po.import');
begin
  if not exists (select 1 from public.customers where company_id = v_company and id = p_customer) then
    raise exception 'Customer not found.';
  end if;
  if p_profile is not null then
    if jsonb_typeof(p_profile) <> 'object' or length(p_profile::text) > 12000 then raise exception 'Invalid mapping profile.'; end if;
    insert into private.multi_po_profiles(company_id, customer_id, profile, updated_by)
    values (v_company, p_customer, p_profile, auth.uid())
    on conflict (company_id, customer_id) do update set profile = excluded.profile, updated_at = now(), updated_by = auth.uid();
  end if;
  return (select profile from private.multi_po_profiles where company_id = v_company and customer_id = p_customer);
end;
$$;

revoke all on function private.record_sales_cancellation_impact(), private.release_cancelled_sales_materials(),
  private.multi_po_cancel_line(uuid, uuid, uuid, numeric, text), private.multi_po_preview(uuid, uuid, text, jsonb)
from public, anon, authenticated;
revoke all on function public.sales_line_cancel_quantity(uuid, uuid, numeric, text, uuid),
  public.sales_multi_po_preview(uuid, text, jsonb),
  public.sales_multi_po_apply(uuid, text, jsonb, jsonb, integer, text, boolean, boolean, text, uuid),
  public.sales_multi_po_profile(uuid, jsonb) from public, anon;
grant execute on function public.sales_line_cancel_quantity(uuid, uuid, numeric, text, uuid),
  public.sales_multi_po_preview(uuid, text, jsonb),
  public.sales_multi_po_apply(uuid, text, jsonb, jsonb, integer, text, boolean, boolean, text, uuid),
  public.sales_multi_po_profile(uuid, jsonb) to authenticated;


-- Preserve the baseline manual/expiry cancellation flow while protecting restricted completed-output reservations.
create or replace function private.so_cancel_apply(p_company uuid, p_so_id uuid, p_reason text, p_source text, p_details jsonb default '{}'::jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_so       public.sales_orders;
  v_reason   text := nullif(btrim(coalesce(p_reason, '')), '');
  v_res      public.stock_reservations;
  v_released numeric := 0;
  v_fuls     int;
  v_disp     numeric;
begin
  if p_source not in ('MANUAL', 'AUTO_EXPIRY') then
    raise exception 'Unknown cancellation source %.', p_source using errcode = 'P0001';
  end if;
  select * into v_so from public.sales_orders where id = p_so_id and company_id = p_company for update;
  if not found then
    raise exception 'Sales order not found in your company.' using errcode = 'P0001';
  end if;
  if v_so.order_status in ('CANCELLED', 'FULFILLED') then
    raise exception 'A % sales order cannot be cancelled.%', lower(v_so.order_status),
      case when v_so.order_status = 'FULFILLED' then ' Use Customer Returns for dispatched goods.' else '' end using errcode = 'P0001';
  end if;
  if v_reason is null or length(v_reason) < 3 then
    raise exception 'Enter the reason for the cancellation.' using errcode = 'P0001';
  end if;

  update public.fulfilments set fulfilment_status = 'CANCELLED', cancel_reason = left('Order cancelled: ' || v_reason, 500), cancelled_by = auth.uid(), cancelled_at = now()
  where sales_order_id = v_so.id and fulfilment_status in ('PENDING', 'PICKING', 'PICKED', 'PACKING', 'PACKED', 'READY_FOR_DISPATCH');
  get diagnostics v_fuls = row_count;

  perform 1 from public.sales_order_lines where sales_order_id=v_so.id order by id for update;
  perform 1 from private.production_sales_allocations a
    where a.sales_order_line_id in (select id from public.sales_order_lines where sales_order_id=v_so.id)
    order by a.production_order_id,a.sales_order_line_id for update;
  perform 1 from public.inventory_balances b where b.company_id=p_company
    and b.product_id in (select product_id from public.sales_order_lines where sales_order_id=v_so.id)
    order by b.id for update;
  for v_res in
    select r.* from public.stock_reservations r
    join public.sales_order_lines l on l.id = r.reference_id and l.sales_order_id = v_so.id
    where r.company_id = p_company and r.reference_type = 'SALES_ORDER_LINE' and r.reservation_status in ('ACTIVE', 'PARTIALLY_FULFILLED')
      and private.completed_sales_reservation_releasable(r)
    order by r.location_id, r.batch_id
    for update of r
  loop
    v_released := v_released + private.release_reservation_remaining(v_res, 'CANCELLED');
  end loop;

  update public.sales_order_lines set quantity_cancelled = quantity_ordered - quantity_dispatched where sales_order_id = v_so.id;
  select coalesce(sum(quantity_dispatched), 0) into v_disp from public.sales_order_lines where sales_order_id = v_so.id;
  update public.sales_orders set order_status = 'CANCELLED', status_before_hold = null, cancel_reason = v_reason, cancelled_by = auth.uid(), cancelled_at = now(),
    cancellation_source = p_source, expiry_review_reason = null, expiry_review_at = null, expiry_last_error = null
  where id = v_so.id;
  perform private.so_recompute(v_so.id);
  perform private.log_so_event(p_company, v_so.id, null, null, null, 'CANCELLED', v_so.order_status, 'CANCELLED', v_reason,
    jsonb_build_object('released_quantity', v_released, 'fulfilments_cancelled', v_fuls, 'dispatched_kept', v_disp)
    || case when p_source = 'MANUAL' then '{}'::jsonb else jsonb_build_object('source', p_source) || coalesce(p_details, '{}'::jsonb) end);
  return jsonb_build_object('status', 'CANCELLED', 'released_quantity', v_released, 'fulfilments_cancelled', v_fuls, 'dispatched_kept', v_disp);
end;
$$;
