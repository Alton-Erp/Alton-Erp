-- Review actions use existing posting and reservation primitives and never rewrite stock history.
create or replace function public.sales_production_review_queue(p_limit integer default 100, p_offset integer default 0)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_company uuid := private.require_permission('sales_orders.read');
begin
  perform private.require_permission('manufacturing.read');
  return (select coalesce(jsonb_agg(to_jsonb(j) order by j.created_at desc, j.id), '[]') from (
    select i.id, i.sales_order_id, s.sales_order_number, s.customer_po_number, s.customer_name_snapshot,
      coalesce(s.cancellation_source, i.source) as source, i.created_at, l.sku_snapshot as sku
    from private.sales_cancellation_impacts i join public.sales_orders s on s.id = i.sales_order_id
    left join public.sales_order_lines l on l.id = i.sales_order_line_id
    where i.company_id = v_company and i.reviewed_at is null
    order by i.created_at desc, i.id limit least(greatest(coalesce(p_limit,100),1),500) offset greatest(coalesce(p_offset,0),0)
  ) j);
end;
$$;

create or replace function public.sales_production_reduce_plan(p_order uuid, p_quantity numeric, p_reason text, p_request uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_company uuid := private.require_permission('production_order.update');
  v_order public.production_orders;
  v_prior jsonb;
  v_result jsonb;
  v_floor numeric;
begin
  perform private.require_permission('production_plan.create');
  if p_request is null or length(btrim(coalesce(p_reason,''))) not between 3 and 500 then
    raise exception 'Supply a request identity and a documented reason.';
  end if;
  v_prior := private.idempotency_begin(v_company, p_request, 'sales_production_reduce_plan');
  if v_prior is not null then return v_prior; end if;
  select * into strict v_order from public.production_orders where id=p_order and company_id=v_company for update;
  if v_order.status not in ('DRAFT','PENDING_APPROVAL','APPROVED','MATERIALS_RESERVED') or v_order.actual_start_date is not null
    or (private.production_v2_active_bom(v_company, v_order.finished_product_id)).id is distinct from v_order.bom_id
    or exists (select 1 from public.production_material_consumption where production_order_id=p_order and status='POSTED')
    or exists (select 1 from public.production_output_receipts where production_order_id=p_order and status='POSTED') then
    raise exception 'Put this order through production review. Its work, material postings or BOM require attention.';
  end if;
  select coalesce(sum(quantity - released),0) into v_floor from private.production_sales_allocations where production_order_id=p_order;
  if v_order.sales_order_line_id is not null and not exists (
    select 1 from private.production_sales_allocations where production_order_id = p_order
  ) then
    select greatest(l.quantity_ordered-l.quantity_cancelled-l.quantity_dispatched-private.so_line_open_reserved(l.id),0)
    into v_floor from public.sales_order_lines l where l.id=v_order.sales_order_line_id and l.company_id=v_company;
  end if;
  if p_quantity is null or p_quantity <= 0 or p_quantity >= v_order.planned_quantity or p_quantity < coalesce(v_floor,0) then
    raise exception 'New planned quantity must be positive, below the current plan and at least the remaining sales allocation.';
  end if;
  v_result := public.production_order_v2_save(p_order, jsonb_build_object('planned_quantity',p_quantity),gen_random_uuid());
  perform private.write_audit_log(v_company, 'production.reduce_plan', 'production_order', p_order::text,
    jsonb_build_object('previous',v_order.planned_quantity,'new',p_quantity,'protected_demand',v_floor,'reason',btrim(p_reason)));
  return private.idempotency_finish(v_company,p_request,v_result);
end;
$$;

-- Reserve accessible free stock after an originating sales-line cancellation. This creates an
-- ordinary target sales-line reservation, with the cancelled line recorded for traceability.
create or replace function public.sales_reallocate_released_stock(p_source_line uuid, p_target_line uuid,
  p_quantity numeric, p_reason text, p_request uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_company uuid := private.require_permission('sales_orders.update');
  v_source public.sales_order_lines;
  v_target public.sales_order_lines;
  v_so public.sales_orders;
  v_source_order public.sales_orders;
  v_remaining numeric := p_quantity;
  v_take numeric;
  v_lot record;
  v_prior jsonb;
begin
  perform private.require_permission('inventory.read');
  if p_request is null or p_source_line = p_target_line or p_quantity is null or p_quantity <= 0
    or p_quantity <> round(p_quantity,3) or length(btrim(coalesce(p_reason,''))) not between 3 and 500 then
    raise exception 'Choose a different target, a positive quantity and a documented reason.';
  end if;
  v_prior := private.idempotency_begin(v_company,p_request,'sales_reallocate_released_stock');
  if v_prior is not null then return v_prior; end if;
  perform 1 from public.sales_orders s where s.company_id=v_company and s.id in (
    select l.sales_order_id from public.sales_order_lines l where l.id in (p_source_line,p_target_line)
  ) order by s.id for update;
  perform 1 from public.sales_order_lines where company_id=v_company and id in (p_source_line,p_target_line) order by id for update;
  select * into strict v_source from public.sales_order_lines where company_id=v_company and id=p_source_line;
  select * into strict v_target from public.sales_order_lines where company_id=v_company and id=p_target_line;
  select * into strict v_so from public.sales_orders where id=v_target.sales_order_id;
  select * into strict v_source_order from public.sales_orders where id=v_source.sales_order_id;
  perform private.multi_po_active_warehouse(v_company,v_so.warehouse_id);
  if private.multi_po_demand_on_hold(v_target.id) or v_source.product_id <> v_target.product_id or v_source.unit <> v_target.unit or v_source.quantity_cancelled < p_quantity
    or v_source_order.warehouse_id is distinct from v_so.warehouse_id or (private.is_whole_unit(v_target.unit) and p_quantity <> trunc(p_quantity))
    or v_so.order_status in ('DRAFT','PENDING_CONFIRMATION','FULFILLED','CANCELLED','ON_HOLD') or v_so.expiry_date < private.so_expiry_today()
    or p_quantity > private.so_v2_to_produce(v_target) then
    raise exception 'The source cancellation and target demand do not support this quantity, product, unit or warehouse.';
  end if;
  perform 1 from public.inventory_balances where company_id=v_company and product_id=v_target.product_id order by id for update;
  for v_lot in select * from private.po_eligible_stock(v_company,v_target.product_id,v_so.warehouse_id) s
    where s.eligible and s.stock_usage='STORAGE' and s.available>0 order by s.expiry_date nulls last,s.lot_created_at,s.balance_id
  loop
    exit when v_remaining <= 0;
    v_take := least(v_remaining,v_lot.available);
    if private.is_whole_unit(v_target.unit) then v_take := trunc(v_take); end if;
    continue when v_take <= 0;
    perform private.reserve_balance(v_company,v_lot.balance_id,v_take,'SALES_ORDER_LINE',v_so.sales_order_number,v_target.id,
      'Finished-goods reallocation after cancellation of ' || v_source_order.sales_order_number);
    v_remaining := v_remaining-v_take;
  end loop;
  if v_remaining > 0 then raise exception 'Insufficient free eligible stock. The reservation was rolled back.'; end if;
  perform private.trim_sales_line_reservations(v_company,v_target.id);
  perform private.so_recompute(v_so.id);
  perform private.write_audit_log(v_company,'sales_order.reallocate_finished_stock','sales_order',v_so.id::text,
    jsonb_build_object('source_line_id',p_source_line,'target_line_id',p_target_line,'quantity',p_quantity,'reason',btrim(p_reason)));
  return private.idempotency_finish(v_company,p_request,jsonb_build_object('reserved',p_quantity));
end;
$$;

create or replace function public.sales_return_verified_unused_issue(p_sales_order uuid,p_issue uuid,p_quantity numeric,
  p_reason text,p_verified boolean,p_request uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_company uuid := private.require_permission('production_exception.approve');
  v_issue public.production_material_consumption;
  v_production public.production_orders;
  v_prior jsonb;
  v_result jsonb;
begin
  perform private.require_permission('sales_orders.read');
  perform private.require_permission('manufacturing.read');
  if p_verified is distinct from true or p_request is null or p_quantity is null or p_quantity<=0
    or length(btrim(coalesce(p_reason,''))) not between 5 and 500 then
    raise exception 'Confirm the physical count and document the verification.';
  end if;
  v_prior := private.idempotency_begin(v_company,p_request,'sales_return_verified_unused_issue');
  if v_prior is not null then return v_prior; end if;
  select o.* into strict v_production from public.production_orders o join public.production_material_consumption c
    on c.production_order_id=o.id where c.id=p_issue and o.company_id=v_company for update of o;
  select * into strict v_issue from public.production_material_consumption where id=p_issue and company_id=v_company for update;
  if v_issue.status <> 'POSTED' or p_quantity <> v_issue.actual_quantity or v_production.status in ('COMPLETED','CANCELLED')
    or exists (select 1 from public.production_output_receipts where production_order_id=v_production.id and status='POSTED')
    or exists (select 1 from private.production_sales_allocations where production_order_id=v_production.id and quantity>released)
    or not exists (select 1 from public.sales_order_lines l
      where l.company_id=v_company and l.sales_order_id=p_sales_order and l.quantity_cancelled>0
        and (l.id=v_production.sales_order_line_id or exists (
          select 1 from private.production_sales_allocations a where a.production_order_id=v_production.id and a.sales_order_line_id=l.id
        )))
    or exists (select 1 from public.sales_order_lines l
      where l.id=v_production.sales_order_line_id and l.quantity_ordered>l.quantity_cancelled+l.quantity_dispatched) then
    raise exception 'Only an entirely unused issue on eligible cancelled demand, without posted output or protected allocations, can be returned here.';
  end if;
  v_result := public.production_reverse_consumption(p_issue,'Verified wholly unused: ' || btrim(p_reason),gen_random_uuid());
  perform private.write_audit_log(v_company,'production.return_verified_unused','production_order',v_production.id::text,
    jsonb_build_object('issue_id',p_issue,'sales_order_id',p_sales_order,'quantity',p_quantity,'reason',btrim(p_reason),'posting',v_result));
  return private.idempotency_finish(v_company,p_request,v_result);
end;
$$;

revoke all on function public.sales_return_verified_unused_issue(uuid,uuid,numeric,text,boolean,uuid) from public,anon;
grant execute on function public.sales_return_verified_unused_issue(uuid,uuid,numeric,text,boolean,uuid) to authenticated;

revoke all on function public.sales_production_review_queue(integer,integer),
  public.sales_production_reduce_plan(uuid,numeric,text,uuid),
  public.sales_reallocate_released_stock(uuid,uuid,numeric,text,uuid) from public,anon;
grant execute on function public.sales_production_review_queue(integer,integer),
  public.sales_production_reduce_plan(uuid,numeric,text,uuid),
  public.sales_reallocate_released_stock(uuid,uuid,numeric,text,uuid) to authenticated;
