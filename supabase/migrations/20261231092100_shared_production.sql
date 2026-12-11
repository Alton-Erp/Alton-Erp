-- Shared production keeps the original sales order lines and uses the existing production lifecycle.
create or replace function private.production_allocation_guard()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_reserved numeric;
  v_remaining numeric;
  v_take numeric;
  v_allocation private.production_sales_allocations;
begin
  select coalesce(sum(quantity - released), 0) into v_reserved
  from private.production_sales_allocations where production_order_id = old.id;
  if v_reserved > 0 and (new.finished_product_id, new.bom_id, new.unit, new.source_warehouse_id, new.destination_warehouse_id)
    is distinct from (old.finished_product_id, old.bom_id, old.unit, old.source_warehouse_id, old.destination_warehouse_id) then
    raise exception 'Release or reallocate this batch''s sales demand before changing its product, BOM or site.';
  end if;
  if new.planned_quantity < v_reserved then raise exception 'Planned quantity cannot be below allocated sales demand.'; end if;
  if new.completed_quantity > old.completed_quantity then
    v_remaining := new.completed_quantity-old.completed_quantity;
    for v_allocation in select * from private.production_sales_allocations where production_order_id=old.id
      and quantity>released+credited order by created_at,sales_order_line_id for update
    loop
      exit when v_remaining<=0;
      v_take := least(v_remaining,v_allocation.quantity-v_allocation.released-v_allocation.credited);
      update private.production_sales_allocations set credited=credited+v_take
      where production_order_id=old.id and sales_order_line_id=v_allocation.sales_order_line_id;
      v_remaining := v_remaining-v_take;
    end loop;
  elsif new.completed_quantity < old.completed_quantity then
    select greatest(coalesce(sum(credited),0)-new.completed_quantity,0) into v_remaining
    from private.production_sales_allocations where production_order_id=old.id;
    for v_allocation in select * from private.production_sales_allocations where production_order_id=old.id
      and credited>0 order by created_at desc,sales_order_line_id desc for update
    loop
      exit when v_remaining<=0;
      v_take := least(v_remaining,v_allocation.credited);
      update private.production_sales_allocations set credited=credited-v_take
      where production_order_id=old.id and sales_order_line_id=v_allocation.sales_order_line_id;
      v_remaining := v_remaining-v_take;
    end loop;
  end if;
  if old.status <> 'CANCELLED' and new.status = 'CANCELLED' then
    update private.production_sales_allocations set released = quantity, credited=0 where production_order_id = new.id and released < quantity;
  end if;
  return new;
end;
$$;
drop trigger if exists production_allocation_guard on public.production_orders;
create trigger production_allocation_guard before update on public.production_orders
for each row execute function private.production_allocation_guard();


create or replace function private.review_completed_sales_allocations()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_line record;
  v_impact jsonb;
begin
  for v_line in
    select l.id,l.sales_order_id,l.company_id from private.production_sales_allocations a
    join public.sales_order_lines l on l.id=a.sales_order_line_id
    where a.production_order_id=new.id and a.quantity>a.released order by l.id
  loop
    v_impact:=private.reconcile_completed_sales_allocations(v_line.id);
    if v_impact->'released'<>'[]'::jsonb or (v_impact->>'review_quantity')::numeric>0 then
      insert into private.sales_cancellation_impacts(company_id,sales_order_id,sales_order_line_id,source,details)
      values(v_line.company_id,v_line.sales_order_id,v_line.id,'LINE_CANCELLATION',
        jsonb_build_object('production_order_id',new.id,'released_allocations',v_impact->'released',
          'completed_stock_review_quantity',v_impact->'review_quantity'));
    end if;
  end loop;
  return new;
end;
$$;
revoke all on function private.review_completed_sales_allocations() from public,anon,authenticated;
drop trigger if exists review_completed_sales_allocations on public.production_orders;
create trigger review_completed_sales_allocations after update of status on public.production_orders
for each row when (new.status='COMPLETED' and old.status is distinct from new.status)
execute function private.review_completed_sales_allocations();


create or replace function private.multi_po_consolidated_plan(p_company uuid,p_lines uuid[],p_legacy boolean default false)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  v_row record;
  v_lot record;
  v_bom public.boms;
  v_reserved numeric;
  v_allocated numeric;
  v_open numeric;
  v_remaining numeric;
  v_available numeric;
  v_take numeric;
  v_used jsonb := '{}';
  v_picks jsonb := '[]';
  v_rows jsonb := '[]';
  v_skipped jsonb := '[]';
  v_count integer := 0;
begin
  if cardinality(coalesce(p_lines,'{}'))=0 or (not p_legacy and cardinality(p_lines)>500)
    or (select count(distinct x) from unnest(p_lines) x) <> cardinality(p_lines) then
    raise exception 'Select 1 to 500 distinct sales lines.';
  end if;
  for v_row in
    select l.id,l.product_id,l.unit,l.quantity_ordered,l.quantity_cancelled,l.quantity_dispatched,
      s.id as sales_order_id,case when p_legacy and ml.sales_order_line_id is null
        then private.so_v2_material_warehouse(s) else s.warehouse_id end as warehouse_id,
      s.order_status,s.expiry_date,s.sales_order_number,s.customer_po_number,
      p.sku,p.is_manufacturable,c.category,w.warehouse_code
    from public.sales_order_lines l
    join public.sales_orders s on s.id=l.sales_order_id and s.company_id=l.company_id
    join public.products p on p.id=l.product_id and p.company_id=l.company_id
    left join private.multi_po_lines ml on ml.sales_order_line_id=l.id
    left join public.warehouses w on w.id=(case when p_legacy and ml.sales_order_line_id is null then private.so_v2_material_warehouse(s) else s.warehouse_id end)
      and w.company_id=s.company_id
    left join private.production_report_classes c on c.company_id=l.company_id and c.product_id=p.id
    where l.id=any(p_lines) and l.company_id=p_company and p.base_unit=l.unit and p.status='ACTIVE' and p.archived_at is null
    order by l.id
  loop
    v_count:=v_count+1;
    if v_row.order_status in ('DRAFT','PENDING_CONFIRMATION','CANCELLED','FULFILLED','ON_HOLD')
      or v_row.expiry_date<private.so_expiry_today() then
      raise exception 'Sales line % is closed, expired, held or requires quantity review.',v_row.sku;
    end if;
    if private.multi_po_demand_on_hold(v_row.id) then
      if not p_legacy then raise exception 'Sales line % requires quantity review.',v_row.sku; end if;
      v_skipped:=v_skipped || jsonb_build_object('line',v_row.id,'sku',v_row.sku,'reason','Outstanding quantity review required');
      continue;
    end if;
    if not exists(select 1 from public.warehouses w where w.id=v_row.warehouse_id and w.company_id=p_company and w.status='ACTIVE') then
      raise exception 'Warehouse review required for sales line %.',v_row.sku;
    end if;
    if exists (
      select 1 from public.stock_reservations r where r.company_id=p_company and r.reference_type='SALES_ORDER_LINE'
        and r.reference_id=v_row.id and r.reservation_status in ('ACTIVE','PARTIALLY_FULFILLED')
        and r.quantity>r.fulfilled_quantity+r.released_quantity
        and (r.warehouse_id is distinct from v_row.warehouse_id or r.product_id<>v_row.product_id or r.expires_at<now()
          or not exists(select 1 from private.po_eligible_stock(p_company,v_row.product_id,v_row.warehouse_id) b
            where b.batch_id=r.batch_id and b.location_id=r.location_id and b.eligible))
    ) or exists (
      select 1 from public.production_orders o where o.company_id=p_company and o.status not in ('CANCELLED','COMPLETED')
        and (o.sales_order_line_id=v_row.id or exists(select 1 from private.production_sales_allocations a
          where a.production_order_id=o.id and a.sales_order_line_id=v_row.id and a.quantity>a.released+a.credited))
        and (o.destination_warehouse_id is distinct from v_row.warehouse_id or o.finished_product_id<>v_row.product_id or o.unit<>v_row.unit)
    ) then
      raise exception 'Warehouse or stock review required: an existing reservation or production allocation is incompatible for %.',v_row.sku;
    end if;
    v_open:=greatest(v_row.quantity_ordered-v_row.quantity_cancelled-v_row.quantity_dispatched,0);
    v_reserved:=private.so_line_open_reserved(v_row.id);
    v_allocated:=private.so_v2_line_production_open(v_row.id);
    v_remaining:=greatest(v_open-v_reserved-v_allocated,0);
    v_available:=0;
    v_picks:='[]';
    for v_lot in
      select * from private.po_eligible_stock(p_company,v_row.product_id,v_row.warehouse_id) b
      where b.eligible and b.stock_usage='STORAGE' and b.available>0
      order by (b.source_type='IN_HOUSE') desc,b.expiry_date nulls last,b.lot_created_at,b.balance_id
    loop
      exit when v_remaining<=0;
      v_take:=least(v_remaining,v_lot.available-coalesce((v_used->>v_lot.balance_id::text)::numeric,0));
      if private.is_whole_unit(v_row.unit) then v_take:=trunc(v_take); end if;
      continue when v_take<=0;
      v_used:=jsonb_set(v_used,array[v_lot.balance_id::text],
        to_jsonb(coalesce((v_used->>v_lot.balance_id::text)::numeric,0)+v_take));
      v_picks:=v_picks || jsonb_build_object('balance_id',v_lot.balance_id,'quantity',v_take);
      v_available:=v_available+v_take;
      v_remaining:=v_remaining-v_take;
    end loop;
    v_bom:=null;
    if v_remaining>0 then
      v_bom:=private.production_v2_active_bom(p_company,v_row.product_id);
      if not v_row.is_manufacturable or v_bom.id is null or v_bom.output_unit<>v_row.unit
        or (not p_legacy and not coalesce(v_row.category in ('MANUFACTURING','ASSEMBLING'),false)) then
        if not p_legacy then
          raise exception 'Production review required: % needs a manufacturing/assembling classification and approved BOM in this unit.',v_row.sku;
        end if;
        v_skipped:=v_skipped || jsonb_build_object('line',v_row.id,'sku',v_row.sku,'reason','An approved BOM in this unit is required','quantity',v_remaining);
        v_remaining:=0;
        v_bom:=null;
      end if;
    end if;
    v_rows:=v_rows || jsonb_build_object('line',v_row.id,'sales_order',v_row.sales_order_id,'po',v_row.customer_po_number,
      'sales_order_number',v_row.sales_order_number,'product',v_row.product_id,'sku',v_row.sku,'unit',v_row.unit,
      'warehouse',v_row.warehouse_id,'warehouse_code',v_row.warehouse_code,'bom',v_bom.id,'open',v_open,'reserved',v_reserved,'allocated',v_allocated,
      'stock',v_available,'quantity',v_remaining,'picks',v_picks);
  end loop;
  if v_count<>cardinality(p_lines) then raise exception 'One or more lines are unavailable in your company.'; end if;
  return jsonb_build_object('rows',v_rows,'token',md5(v_rows::text),'skipped',v_skipped);
end;
$$;

create or replace function public.sales_preview_consolidated_production(p_lines uuid[])
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_company uuid := private.require_permission('production_order.create');
begin
  perform private.require_permission('sales_orders.read');
  perform private.require_permission('production_plan.create');
  return private.multi_po_consolidated_plan(v_company,p_lines);
end;
$$;

drop function if exists public.sales_create_consolidated_production(uuid[],uuid);
create or replace function private.multi_po_apply_stock_first(
  v_company uuid,p_lines uuid[],p_confirmed_plan text,p_legacy boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_product_group record;
  v_line_id uuid;
  v_inputs jsonb;
  v_result jsonb := '[]';
  v_order jsonb;
  v_plan jsonb;
  v_row jsonb;
  v_pick jsonb;
  v_sites uuid[];
begin
  if cardinality(coalesce(p_lines,'{}'))=0 or (not p_legacy and cardinality(p_lines)>500) then
    raise exception 'Select eligible sales lines (up to 500 for consolidated planning).';
  end if;
  -- Lock demands before allocations and inventory. The ledger's allocator uses the same balance row locks.
  perform 1 from public.sales_orders s where s.company_id=v_company
    and s.id in (select l.sales_order_id from public.sales_order_lines l where l.id=any(p_lines)) order by s.id for update;
  perform 1 from public.sales_order_lines l where l.company_id=v_company and l.id=any(p_lines) order by l.id for update;
  perform 1 from public.production_orders o where o.company_id=v_company
    and (o.sales_order_line_id=any(p_lines) or exists(select 1 from private.production_sales_allocations a
      where a.production_order_id=o.id and a.sales_order_line_id=any(p_lines))) order by o.id for share;
  perform 1 from private.production_sales_allocations a
    where a.company_id=v_company and a.sales_order_line_id=any(p_lines) order by a.production_order_id,a.sales_order_line_id for update;
  select array_agg(distinct case when p_legacy and ml.sales_order_line_id is null
       then private.so_v2_material_warehouse(s) else s.warehouse_id end) into v_sites
    from public.sales_order_lines l join public.sales_orders s on s.id=l.sales_order_id
    left join private.multi_po_lines ml on ml.sales_order_line_id=l.id
    where l.company_id=v_company and l.id=any(p_lines);
  perform 1 from public.warehouses w where w.company_id=v_company and w.id=any(v_sites) order by w.id for share;
  perform 1 from public.inventory_balances b where b.company_id=v_company and b.product_id in (
    select l.product_id from public.sales_order_lines l where l.company_id=v_company and l.id=any(p_lines)
    union
    select i.component_product_id from public.sales_order_lines l
      cross join lateral private.production_v2_active_bom(v_company,l.product_id) bom
      join public.bom_items i on i.bom_id=bom.id where l.company_id=v_company and l.id=any(p_lines)
  ) order by b.id for update;
  -- Stock can become ineligible without a balance update (lot or location status).
  perform 1 from public.inventory_batches bt where bt.company_id=v_company and bt.product_id in (
    select l.product_id from public.sales_order_lines l where l.company_id=v_company and l.id=any(p_lines)
  ) order by bt.id for share;
  perform 1 from public.inventory_locations loc where loc.company_id=v_company and loc.warehouse_id in (
    select s.warehouse_id from public.sales_order_lines l join public.sales_orders s on s.id=l.sales_order_id where l.id=any(p_lines)
  ) order by loc.id for share;
  v_plan:=private.multi_po_consolidated_plan(v_company,p_lines,p_legacy);
  if not p_legacy and v_plan->>'token' is distinct from p_confirmed_plan then
    return jsonb_build_object('status','RECONFIRM','plan',v_plan,'orders','[]'::jsonb);
  end if;
  v_inputs:=v_plan->'rows';
  for v_row in select value from jsonb_array_elements(v_inputs) loop
    for v_pick in select value from jsonb_array_elements(v_row->'picks') loop
      perform private.reserve_balance(v_company,(v_pick->>'balance_id')::uuid,(v_pick->>'quantity')::numeric,
        'SALES_ORDER_LINE',v_row->>'sales_order_number',(v_row->>'line')::uuid,'Finished goods reserved during consolidated production review');
    end loop;
    if (v_row->>'stock')::numeric>0 then
      perform private.trim_sales_line_reservations(v_company,(v_row->>'line')::uuid);
      perform private.so_recompute((v_row->>'sales_order')::uuid);
    end if;
  end loop;
  for v_product_group in
    select q.product, q.warehouse, q.bom, q.unit, sum(q.quantity) as quantity, array_agg(q.line order by q.line) as ids
    from jsonb_to_recordset(v_inputs) as q(line uuid, product uuid, unit text, warehouse uuid, bom uuid, quantity numeric)
    where q.quantity>0 group by q.product, q.warehouse, q.bom, q.unit, case when p_legacy then q.line end
    order by q.product, q.warehouse, q.bom, q.unit, case when p_legacy then q.line end
  loop
    foreach v_line_id in array v_product_group.ids loop
      perform private.so_v2_release_materials((select sales_order_id from public.sales_order_lines where id = v_line_id), v_line_id);
    end loop;
    v_order := public.production_order_v2_save(null, jsonb_build_object('product_id', v_product_group.product,
      'warehouse_id', v_product_group.warehouse, 'planned_quantity', v_product_group.quantity), gen_random_uuid());
    if not exists (select 1 from public.production_orders
       where id = (v_order ->> 'order_id')::uuid and bom_id = v_product_group.bom) then
      raise exception 'The approved BOM changed. Preview production again.';
    end if;
    if p_legacy then
      update public.production_orders set sales_order_line_id=v_product_group.ids[1],
        sales_order_id=(select sales_order_id from public.sales_order_lines where id=v_product_group.ids[1])
      where id=(v_order->>'order_id')::uuid;
    end if;
    insert into private.production_sales_allocations(company_id, production_order_id, sales_order_line_id, quantity, created_by)
    select v_company, (v_order ->> 'order_id')::uuid, q.line, q.quantity, auth.uid()
    from jsonb_to_recordset(v_inputs) as q(line uuid, quantity numeric) where q.line = any(v_product_group.ids) and q.quantity>0;
    perform private.write_audit_log(v_company, 'production.consolidate_sales_orders', 'production_order', v_order ->> 'order_id',
      jsonb_build_object('sales_lines', v_product_group.ids, 'planned_quantity', v_product_group.quantity, 'bom_id', v_product_group.bom));
    v_result := v_result || (v_order || jsonb_build_object('sales_lines',v_product_group.ids,
      'quantity',v_product_group.quantity,'unit',v_product_group.unit,'sku',(select sku from public.products where id=v_product_group.product),
      'line_no',case when p_legacy then (select line_no from public.sales_order_lines where id=v_product_group.ids[1]) end));
  end loop;
  return jsonb_build_object('status','APPLIED','plan',v_plan,'orders',v_result);
end;
$$;

create or replace function public.sales_create_consolidated_production(p_lines uuid[],p_request uuid,p_confirmed_plan text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_company uuid := private.require_permission('production_order.create');
  v_prior jsonb;
begin
  perform private.require_permission('sales_orders.read');
  perform private.require_permission('production_plan.create');
  if p_request is null or p_confirmed_plan is null or p_confirmed_plan !~ '^[0-9a-f]{32}$' then
    raise exception 'Preview the stock and production plan before confirming.';
  end if;
  v_prior:=private.idempotency_begin(v_company,p_request,'sales_create_consolidated_production');
  if v_prior is not null then return v_prior; end if;
  return private.idempotency_finish(v_company,p_request,private.multi_po_apply_stock_first(v_company,p_lines,p_confirmed_plan,false));
end;
$$;

-- Keep the existing single-order permission and response, and use the same stock-first transaction.
create or replace function public.sales_order_v2_create_production(p_so_id uuid,p_line_id uuid default null,p_idempotency_key uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_company uuid := private.require_permission('production_order.create');
  v_prior jsonb;
  v_result jsonb;
  v_lines uuid[];
begin
  v_prior:=private.idempotency_begin(v_company,p_idempotency_key,'sales_order_v2_production');
  if v_prior is not null then return v_prior; end if;
  perform 1 from public.sales_orders where id=p_so_id and company_id=v_company for update;
  if not found then raise exception 'Sales order not found in your company.'; end if;
  select array_agg(id order by id) into v_lines from public.sales_order_lines
    where sales_order_id=p_so_id and (p_line_id is null or id=p_line_id);
  if v_lines is null then raise exception 'Select a line from this sales order.'; end if;
  v_result:=private.multi_po_apply_stock_first(v_company,v_lines,null,true);
  perform private.so_recompute(p_so_id);
  perform private.log_so_event(v_company,p_so_id,null,null,p_line_id,'PRODUCTION_ORDERS_CREATED',null,null,null,
    jsonb_build_object('created',v_result->'orders','stock_first',true));
  return private.idempotency_finish(v_company,p_idempotency_key,jsonb_build_object(
    'created',v_result->'orders','skipped',v_result#>'{plan,skipped}','stock_plan',v_result#>'{plan,rows}',
    'status',private.so_v2_status(p_so_id)));
end;
$$;
revoke all on function private.multi_po_consolidated_plan(uuid,uuid[],boolean),
  private.multi_po_apply_stock_first(uuid,uuid[],text,boolean) from public,anon,authenticated;
revoke all on function public.sales_preview_consolidated_production(uuid[]) from public,anon;
grant execute on function public.sales_preview_consolidated_production(uuid[]) to authenticated;

create or replace function private.production_batch_impact(p_company uuid, p_order uuid, p_action text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_order public.production_orders;
  v_materials jsonb;
  v_allocations jsonb;
  v_reason text;
  v_has_issue boolean;
  v_has_output boolean;
  v_permission text;
begin
  select * into v_order from public.production_orders where company_id = p_company and id = p_order;
  if not found then return jsonb_build_object('id', p_order, 'eligible', false, 'reason', 'Order not found.'); end if;
  select coalesce(jsonb_agg(to_jsonb(x) order by x.unit), '[]') into v_materials from (
    select m.unit, sum(m.issued_quantity) as issued,
      sum(coalesce((select sum(r.quantity - r.fulfilled_quantity - r.released_quantity) from public.stock_reservations r
      where r.company_id = p_company and r.reference_type = 'PRODUCTION_ORDER' and r.reference_id = p_order
        and r.product_id = m.component_product_id and r.reservation_status in ('ACTIVE', 'PARTIALLY_FULFILLED')), 0)) as reserved
    from public.production_order_materials m where m.production_order_id = p_order group by m.unit
  ) x;
  select coalesce(jsonb_agg(jsonb_build_object('sales_order_id', l.sales_order_id, 'line_id', a.sales_order_line_id,
    'quantity', a.quantity - a.released, 'finished_reserved', private.so_line_open_reserved(l.id)) order by l.id), '[]')
  into v_allocations from private.production_sales_allocations a join public.sales_order_lines l on l.id = a.sales_order_line_id
  where a.company_id = p_company and a.production_order_id = p_order and a.released < a.quantity;
  if v_order.sales_order_line_id is not null and jsonb_array_length(v_allocations) = 0 then
    v_allocations := jsonb_build_array(jsonb_build_object('sales_order_id', v_order.sales_order_id, 'line_id', v_order.sales_order_line_id,
      'quantity', v_order.planned_quantity, 'finished_reserved', private.so_line_open_reserved(v_order.sales_order_line_id)));
  end if;
  v_has_issue := exists (select 1 from public.production_material_consumption where production_order_id = p_order and status = 'POSTED');
  v_has_output := exists (select 1 from public.production_output_receipts where production_order_id = p_order and status = 'POSTED');
  v_permission := case p_action
    when 'APPROVE' then 'production_order.approve'
    when 'RESERVE' then 'production_material.reserve' when 'RESERVE_AVAILABLE' then 'production_material.reserve'
    when 'RELEASE' then 'production_material.reserve' when 'CANCEL' then 'production_order.cancel'
    when 'RELEASE_CANCEL' then 'production_order.cancel' when 'COMPLETE' then 'production_order.complete'
    when 'RECALCULATE' then 'production_order.update' when 'START' then 'production_order.update'
    when 'HOLD' then 'production_order.update' when 'RESUME' then 'production_order.update' end;
  v_reason := case
    when v_permission is null then 'Unknown action.'
    when not private.has_permission(p_company, v_permission) then 'Action permission is required.'
    when p_action = 'APPROVE' and v_order.status <> 'PENDING_APPROVAL' then 'Order is not awaiting approval.'
    when p_action in ('RESERVE', 'RESERVE_AVAILABLE') and v_order.status not in ('APPROVED', 'MATERIALS_RESERVED', 'IN_PROGRESS', 'PARTIALLY_COMPLETED') then 'Order must be approved and open.'
    when p_action = 'RELEASE' and (v_order.status in ('CANCELLED', 'COMPLETED') or not exists (select 1 from jsonb_array_elements(v_materials) x where (x ->> 'reserved')::numeric > 0)) then 'No eligible open reservations.'
    when p_action in ('CANCEL', 'RELEASE_CANCEL') and (v_order.status in ('CANCELLED', 'COMPLETED', 'PARTIALLY_COMPLETED') or v_has_issue or v_has_output) then 'Order is closed or has posted material or output. Review the postings.'
    when p_action = 'START' and v_order.status not in ('APPROVED', 'MATERIALS_RESERVED') then 'Order must be approved.'
    when p_action = 'HOLD' and v_order.status not in ('APPROVED', 'MATERIALS_RESERVED', 'IN_PROGRESS', 'PARTIALLY_COMPLETED') then 'Order cannot be put on hold.'
    when p_action = 'RESUME' and v_order.status <> 'ON_HOLD' then 'Order is not on hold.'
    when p_action = 'RECALCULATE' and (v_has_issue or v_has_output or v_order.status not in ('DRAFT','PENDING_APPROVAL','APPROVED','MATERIALS_RESERVED','IN_PROGRESS')) then 'Order cannot be recalculated with its current status or postings.'
    when p_action = 'COMPLETE' and (v_order.status in ('ON_HOLD', 'CANCELLED', 'COMPLETED') or
      not private.has_permission(p_company, 'production_material.issue') or not private.has_permission(p_company, 'production_output.receive')) then 'Completion requires an open order and material issue and output permissions.'
    end;
  return jsonb_build_object('id', p_order, 'number', v_order.production_order_number, 'status', v_order.status,
    'quantity', v_order.planned_quantity, 'unit', v_order.unit, 'materials', v_materials, 'allocations', v_allocations,
    'posted_issue', v_has_issue, 'posted_output', v_has_output, 'completed', v_order.completed_quantity,
    'eligible', v_reason is null, 'reason', v_reason, 'version', md5(jsonb_build_array(v_order.updated_at, p_action, v_materials, v_allocations, v_has_issue, v_has_output)::text));
end;
$$;

create or replace function public.production_batch_preview(p_ids uuid[], p_action text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_company uuid := private.require_permission('manufacturing.read');
begin
  if cardinality(coalesce(p_ids, '{}')) not between 1 and 500 then raise exception 'Choose 1 to 500 orders per batch.'; end if;
  return (select jsonb_agg(private.production_batch_impact(v_company, x, p_action) order by x) from (select distinct unnest(p_ids) as x) s);
end;
$$;

create or replace function public.production_batch_apply(p_items jsonb, p_action text, p_note text, p_request uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_company uuid := private.require_permission('manufacturing.read');
  v_item jsonb;
  v_preview jsonb;
  v_id uuid;
  v_data jsonb;
  v_result jsonb := '[]';
  v_prior jsonb;
begin
  if p_request is null or jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) not between 1 and 500 then
    raise exception 'Choose 1 to 500 orders per batch and supply a request identity.';
  end if;
  if (select count(distinct x ->> 'id') from jsonb_array_elements(p_items) x) <> jsonb_array_length(p_items) then
    raise exception 'Each production order may appear only once in a batch.';
  end if;
  v_prior := private.idempotency_begin(v_company, p_request, 'production_batch_apply');
  if v_prior is not null then return v_prior -> 'items'; end if;
  for v_item in select value from jsonb_array_elements(p_items) order by value ->> 'id' loop
    v_id := (v_item ->> 'id')::uuid;
    begin
      perform 1 from public.production_orders where id = v_id and company_id = v_company for update;
      v_preview := private.production_batch_impact(v_company, v_id, p_action);
      if not (v_preview ->> 'eligible')::boolean or v_item ->> 'version' is distinct from v_preview ->> 'version' then
        v_result := v_result || jsonb_build_object('id', v_id, 'status', 'BLOCKED',
          'reason', coalesce(v_preview ->> 'reason', 'Order changed. Review its impact again.'));
        continue;
      end if;
      case p_action
        when 'RESERVE', 'RESERVE_AVAILABLE' then v_data := public.production_reserve_materials(v_id, p_action = 'RESERVE_AVAILABLE', gen_random_uuid());
        when 'RELEASE' then v_data := public.production_release_reservations(v_id, p_note);
        when 'RECALCULATE' then v_data := public.production_order_v2_save(v_id, '{}', gen_random_uuid());
        when 'COMPLETE' then
          if exists (select 1 from unnest(array['good_quantity', 'rejected_quantity', 'scrap_quantity']) k
            where jsonb_typeof(v_item -> 'actual' -> k) is distinct from 'number') then
            raise exception 'Enter actual good, rejected and scrap quantities for this order.';
          end if;
          if exists (select 1 from unnest(array['good_quantity','rejected_quantity','scrap_quantity']) k
            where (v_item -> 'actual' ->> k)::numeric < 0) then raise exception 'Actual quantities must be nonnegative.'; end if;
          v_data := public.production_order_v2_complete(v_id, v_item -> 'actual' || jsonb_build_object(
            'actual_quantity',(v_item #>> '{actual,good_quantity}')::numeric + (v_item #>> '{actual,rejected_quantity}')::numeric,
            'wastage_quantity',v_item #> '{actual,scrap_quantity}'), gen_random_uuid());
        when 'RELEASE_CANCEL' then
          -- Native cancellation releases reservations and changes status in the same transaction.
          v_data := public.production_order_action(v_id, 'CANCEL', p_note, gen_random_uuid());
        else v_data := public.production_order_action(v_id, p_action, p_note, gen_random_uuid());
      end case;
      v_result := v_result || jsonb_build_object('id', v_id, 'status', 'SUCCEEDED', 'result', v_data);
    exception when sqlstate 'P0001' or insufficient_privilege or check_violation then
      v_result := v_result || jsonb_build_object('id', v_id, 'status', 'FAILED', 'reason', sqlerrm);
    end;
  end loop;
  perform private.write_audit_log(v_company, 'production.batch', 'production_order', p_request::text,
    jsonb_build_object('action', p_action, 'note', p_note, 'results', v_result));
  return private.idempotency_finish(v_company, p_request, jsonb_build_object('items', v_result)) -> 'items';
end;
$$;

-- Bulk selection explicitly requests every existing search match.
create or replace function private.production_order_search_ids(p_search text, p_limit integer default 2000)
returns setof uuid
language sql
stable
security invoker
set search_path = ''
as $$
  select o.id
  from public.production_order_list o
  cross join (select private.search_patterns(p_search) as pats) q
  where o.company_id = private.current_company_id() and cardinality(q.pats) > 0
    and private.search_match(concat_ws(' ', o.production_order_number, o.status, o.priority, o.bom_code, 'v' || o.bom_version, o.sku, o.product_name,
          o.product_sku_snapshot, o.product_name_snapshot, o.source_warehouse_code, o.destination_warehouse_code, o.notes,
          (select string_agg(concat_ws(' ', m.component_sku_snapshot, m.component_name_snapshot, cp.sku, cp.product_name, cp.barcode, cp.description), ' ')
           from public.production_order_materials m left join public.products cp on cp.id = m.component_product_id where m.production_order_id = o.id),
          (select string_agg(concat_ws(' ', r.receipt_number, r.batch_number, r.good_location_code, r.good_warehouse_code), ' ')
           from public.production_output_list r where r.production_order_id = o.id),
          (select string_agg(concat_ws(' ', c.batch_number, c.transaction_number, c.warehouse_code, c.location_code), ' ')
           from public.production_consumption_list c where c.production_order_id = o.id)), q.pats)
  order by o.created_at desc, o.id
  limit case when p_limit=0 then null else least(greatest(coalesce(p_limit,2000),1),5000) end;
$$;

create or replace function public.production_batch_order_ids(p_status text, p_search text default null)
returns uuid[] language plpgsql stable security definer set search_path = '' as $$
declare v_company uuid := private.require_permission('manufacturing.read');
begin
  if nullif(btrim(p_search), '') is not null then
    return (select coalesce(array_agg(o.id order by o.id), '{}')
      from public.production_orders o
      where o.company_id = v_company and o.id in (select private.production_order_search_ids(p_search,0))
        and (p_status is null or (p_status='OPEN' and o.status not in ('CANCELLED','COMPLETED'))
          or (p_status='RUNNING' and o.status in ('IN_PROGRESS','PARTIALLY_COMPLETED')) or o.status=p_status));
  end if;
  return (select coalesce(array_agg(o.id order by o.id), '{}') from public.production_orders o
    where o.company_id = v_company and (p_status is null or (p_status = 'OPEN' and o.status not in ('CANCELLED', 'COMPLETED'))
       or (p_status = 'RUNNING' and o.status in ('IN_PROGRESS', 'PARTIALLY_COMPLETED')) or o.status = p_status));
end;
$$;

-- Keep the existing public contract while projecting shared portions into its payload.
do $$
begin
  if to_regprocedure('private.sales_order_fulfilment_base(uuid[])') is null then
    alter function public.sales_order_fulfilment_data(uuid[]) rename to sales_order_fulfilment_base;
    alter function public.sales_order_fulfilment_base(uuid[]) set schema private;
  end if;
end;
$$;
revoke all on function private.sales_order_fulfilment_base(uuid[]) from public, anon, authenticated;
create or replace function public.sales_production_fulfilment_data(p_so_ids uuid[])
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_company uuid := private.require_permission('sales_orders.read');
  v_data jsonb := private.sales_order_fulfilment_base(p_so_ids);
  v_allocated jsonb;
begin
  if jsonb_typeof(v_data -> 'production') <> 'array' then return v_data; end if;
  with portions as (
    select a.*, l.sales_order_id, a.quantity - a.released as allocation
    from private.production_sales_allocations a join public.sales_order_lines l on l.id = a.sales_order_line_id
    where a.company_id = v_company and a.quantity > a.released
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', o.id, 'production_order_number', o.production_order_number, 'finished_product_id', o.finished_product_id,
    'sku', o.product_sku_snapshot, 'product_name', o.product_name_snapshot, 'unit', o.unit,
    'bom_code', o.bom_code, 'bom_version', o.bom_version, 'status', o.status, 'priority', o.priority,
    'planned_quantity', a.allocation, 'completed_quantity', a.credited,
    'rejected_quantity', 0, 'scrap_quantity', 0, 'planned_start_date', o.planned_start_date, 'actual_start_date', o.actual_start_date,
    'target_completion_date', o.target_completion_date, 'actual_completion_date', o.actual_completion_date,
    'sales_order_id', a.sales_order_id, 'sales_order_line_id', a.sales_order_line_id, 'hold_reason', o.hold_reason
  ) order by o.id, a.sales_order_line_id), '[]') into v_allocated
  from portions a join public.production_orders o on o.id = a.production_order_id
  where a.sales_order_id = any(p_so_ids);
  return jsonb_set(v_data, '{production}', (
    select coalesce(jsonb_agg(x), '[]') from jsonb_array_elements(v_data -> 'production') x
    where not exists (select 1 from private.production_sales_allocations a where a.company_id = v_company and a.production_order_id = (x ->> 'id')::uuid)
  ) || v_allocated);
end;
$$;

create or replace function public.sales_order_fulfilment_data(p_so_ids uuid[])
returns jsonb language sql stable security definer set search_path = '' as $$
  select public.sales_production_fulfilment_data(p_so_ids);
$$;
revoke all on function public.sales_order_fulfilment_data(uuid[]) from public, anon;
grant execute on function public.sales_order_fulfilment_data(uuid[]) to authenticated;

revoke all on function private.production_allocation_guard(), private.production_batch_impact(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.sales_create_consolidated_production(uuid[], uuid, text), public.production_batch_preview(uuid[], text),
  public.production_batch_apply(jsonb, text, text, uuid), public.production_batch_order_ids(text, text),
  public.sales_production_fulfilment_data(uuid[]) from public, anon;
grant execute on function public.sales_create_consolidated_production(uuid[], uuid, text), public.production_batch_preview(uuid[], text),
  public.production_batch_apply(jsonb, text, text, uuid), public.production_batch_order_ids(text, text),
  public.sales_production_fulfilment_data(uuid[]) to authenticated;
