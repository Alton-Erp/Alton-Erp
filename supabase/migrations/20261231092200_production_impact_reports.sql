-- Server-side impact review and immutable shop-floor report revisions.
create or replace function public.sales_production_impact(p_order uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_company uuid := private.require_permission('sales_orders.read');
  v_order public.sales_orders;
  v_has_production boolean := private.has_permission(v_company, 'manufacturing.read');
begin
  select * into strict v_order from public.sales_orders where id = p_order and company_id = v_company;
  return jsonb_build_object(
    'status', v_order.order_status, 'source', v_order.cancellation_source, 'reason', v_order.cancel_reason,
    'revisions', (select coalesce(jsonb_agg(jsonb_build_object('revision', r.revision,
      'approved_at', r.approved_at, 'approved_by', r.approved_by, 'reason', r.reason, 'changes', r.changes) order by r.revision desc), '[]')
      from private.multi_po_revisions r join private.multi_po_orders m on m.id = r.po_id where m.sales_order_id = p_order),
    'cases', (select coalesce(jsonb_agg(jsonb_build_object('id', i.id, 'line_id', i.sales_order_line_id, 'source', i.source,
      'created_at', i.created_at, 'reviewed_at', i.reviewed_at, 'resolution', i.resolution,
      'details', case when v_has_production then i.details else i.details - 'released_allocations' end) order by i.created_at desc), '[]')
      from private.sales_cancellation_impacts i where i.company_id = v_company and i.sales_order_id = p_order),
    'production', case when v_has_production then (
      select coalesce(jsonb_agg(private.production_batch_impact(v_company, o.id, 'RELEASE_CANCEL') ||
        jsonb_build_object('other_active_allocations', (select count(*) from private.production_sales_allocations a
          join public.sales_order_lines l on l.id = a.sales_order_line_id
          where a.production_order_id = o.id and a.quantity > a.released and l.sales_order_id <> p_order),
          'protected_demand', case when exists (select 1 from private.production_sales_allocations a where a.production_order_id=o.id) then
            (select coalesce(sum(a.quantity - a.released),0) from private.production_sales_allocations a where a.production_order_id=o.id)
            else coalesce((select greatest(l.quantity_ordered-l.quantity_cancelled-l.quantity_dispatched-private.so_line_open_reserved(l.id),0)
              from public.sales_order_lines l where l.id=o.sales_order_line_id),0) end,
          'bom_id', o.bom_id, 'active_bom_id', (private.production_v2_active_bom(v_company, o.finished_product_id)).id,
          'issues', (select coalesce(jsonb_agg(jsonb_build_object('id', ic.id, 'sku', p.sku, 'quantity', ic.actual_quantity, 'unit', ic.unit) order by ic.created_at), '[]')
            from public.production_material_consumption ic join public.products p on p.id=ic.component_product_id
            where ic.production_order_id=o.id and ic.status='POSTED'),
          'orders', (select coalesce(jsonb_agg(jsonb_build_object('line_id', l.id, 'allocated', a.quantity, 'released', a.released)), '[]')
            from private.production_sales_allocations a join public.sales_order_lines l on l.id = a.sales_order_line_id
            where a.production_order_id = o.id and l.sales_order_id = p_order))
        order by o.created_at), '[]')
      from public.production_orders o where o.company_id = v_company and (o.sales_order_id = p_order or exists (
        select 1 from private.production_sales_allocations a join public.sales_order_lines l on l.id = a.sales_order_line_id
        where a.production_order_id = o.id and l.sales_order_id = p_order
      ))) end,
    'outsourcing', case when private.has_permission(v_company, 'outsourcing.read') then (
      select coalesce(jsonb_agg(jsonb_build_object('id', o.id, 'status', o.status, 'product_id', o.product_id, 'number', o.outsourcing_order_number,
        'supplier', o.supplier_name, 'due', o.expected_return_date, 'unit', o.unit, 'open_quantity', greatest(o.ordered_quantity-o.received_quantity,0))), '[]')
      from public.outsourcing_orders o where o.company_id = v_company and o.status not in ('CANCELLED', 'COMPLETED')
        and o.product_id in (select l.product_id from public.sales_order_lines l where l.sales_order_id = p_order)
    ) end,
    'lines', (select coalesce(jsonb_agg(jsonb_build_object('id', l.id, 'sku', l.sku_snapshot,
      'unit', l.unit, 'ordered', l.quantity_ordered, 'cancelled', l.quantity_cancelled, 'dispatched', l.quantity_dispatched,
    'production', private.so_v2_line_production_open(l.id),
      'cancellable', greatest(l.quantity_ordered - l.quantity_cancelled -
        greatest(l.quantity_dispatched + private.so_line_planned(l.id), private.so_line_invoiced(l.id)),0),
      'finished_reserved', private.so_line_open_reserved(l.id),
      'materials_reserved', case when v_has_production then (
        select coalesce(jsonb_agg(to_jsonb(m)), '[]') from (
          select r.product_id, p.base_unit as unit, sum(r.quantity - r.released_quantity - r.fulfilled_quantity) as quantity
          from public.stock_reservations r join public.products p on p.id = r.product_id where r.company_id = v_company and r.reference_type = 'SALES_ORDER_MATERIAL'
            and r.reference_id = l.id and r.reservation_status in ('ACTIVE','PARTIALLY_FULFILLED') group by r.product_id, p.base_unit
        ) m
      ) end) order by l.line_no), '[]') from public.sales_order_lines l where l.sales_order_id = p_order));
end;
$$;

create or replace function public.sales_production_impact_review(p_case uuid, p_resolution text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_company uuid := private.require_permission('production_exception.approve');
  v_case private.sales_cancellation_impacts;
begin
  perform private.require_permission('sales_orders.read');
  if length(btrim(coalesce(p_resolution,''))) not between 3 and 1000 then raise exception 'Enter a resolution, 3 to 1,000 characters.'; end if;
  update private.sales_cancellation_impacts set resolution = btrim(p_resolution), reviewed_at = now(), reviewed_by = auth.uid()
  where company_id = v_company and id = p_case and reviewed_at is null returning * into v_case;
  if not found then raise exception 'This case has already been reviewed or is unavailable.'; end if;
  perform private.write_audit_log(v_company, 'sales_order.cancellation_review', 'sales_order', v_case.sales_order_id::text,
    jsonb_build_object('case_id', p_case, 'resolution', v_case.resolution));
end;
$$;

create or replace function public.sales_production_reallocate(p_order uuid, p_target_line uuid, p_quantity numeric, p_request uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_company uuid := private.require_permission('production_plan.create');
  v_target public.sales_order_lines;
  v_sales public.sales_orders;
  v_order public.production_orders;
  v_free numeric;
  v_prior jsonb;
begin
  perform private.require_permission('production_order.update');
  perform private.require_permission('sales_orders.read');
  if p_request is null then raise exception 'Request identity is required.'; end if;
  v_prior := private.idempotency_begin(v_company, p_request, 'sales_production_reallocate');
  if v_prior is not null then return v_prior; end if;
  select s.* into strict v_sales from public.sales_orders s join public.sales_order_lines l on l.sales_order_id = s.id
  where s.company_id = v_company and l.id = p_target_line for update of s;
  select * into strict v_target from public.sales_order_lines where id = p_target_line and sales_order_id = v_sales.id for update;
  select * into strict v_order from public.production_orders where company_id = v_company and id = p_order for update;
  perform private.multi_po_active_warehouse(v_company,v_sales.warehouse_id);
  if private.multi_po_demand_on_hold(v_target.id) or v_sales.order_status in ('DRAFT','PENDING_CONFIRMATION','FULFILLED','CANCELLED','ON_HOLD')
    or v_sales.expiry_date < private.so_expiry_today() or v_order.status in ('CANCELLED','COMPLETED','ON_HOLD')
    or v_target.product_id <> v_order.finished_product_id or v_target.unit <> v_order.unit
    or v_sales.warehouse_id is distinct from v_order.source_warehouse_id
    or v_sales.warehouse_id is distinct from v_order.destination_warehouse_id
    or (private.production_v2_active_bom(v_company, v_target.product_id)).id is distinct from v_order.bom_id then
    raise exception 'The production batch and destination sales line are not eligible and compatible.';
  end if;
  if v_order.sales_order_line_id is not null and not exists (
    select 1 from private.production_sales_allocations where production_order_id = p_order
  ) and exists (
    select 1 from public.sales_order_lines l join public.sales_orders s on s.id = l.sales_order_id
    where l.id = v_order.sales_order_line_id and s.order_status <> 'CANCELLED'
      and l.quantity_ordered > l.quantity_cancelled + l.quantity_dispatched
  ) then raise exception 'The original sales line still has active demand.'; end if;

  select v_order.planned_quantity - v_order.completed_quantity - coalesce(sum(quantity - released - credited),0) into v_free
  from private.production_sales_allocations where production_order_id = p_order;
  if p_quantity is null or p_quantity <= 0 or p_quantity <> round(p_quantity,3)
    or (private.is_whole_unit(v_target.unit) and p_quantity <> trunc(p_quantity))
    or p_quantity > least(v_free, private.so_v2_to_produce(v_target)) then
    raise exception 'The requested allocation exceeds available batch quantity or uncovered demand.';
  end if;
  insert into private.production_sales_allocations(company_id, production_order_id, sales_order_line_id, quantity, created_by)
  values (v_company, p_order, p_target_line, p_quantity, auth.uid())
  on conflict (production_order_id, sales_order_line_id) do update set quantity = private.production_sales_allocations.quantity + excluded.quantity;
  perform private.so_v2_reserve_line(v_company, v_sales, p_target_line);
  perform private.write_audit_log(v_company, 'production.reallocate', 'production_order', p_order::text,
    jsonb_build_object('sales_order_id', v_sales.id, 'line_id', p_target_line, 'quantity', p_quantity));
  return private.idempotency_finish(v_company, p_request, jsonb_build_object('allocated', p_quantity));
end;
$$;

create or replace function public.production_set_reporting_classes(p_items jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_company uuid := private.require_permission('products.update');
  v_item jsonb;
  v_product uuid;
  v_old jsonb;
begin
  perform private.require_permission('manufacturing.read');
  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) not between 1 and 500 then
    raise exception 'Choose between 1 and 500 products.';
  end if;
  for v_item in select value from jsonb_array_elements(p_items) order by value ->> 'product_id' loop
    v_product := (v_item ->> 'product_id')::uuid;
    perform 1 from public.products where id = v_product and company_id = v_company for update;
    if not found then raise exception 'Product is unavailable.'; end if;
    if length(coalesce(v_item ->> 'collection','')) > 150 then raise exception 'Collection is limited to 150 characters.'; end if;
    select to_jsonb(c) into v_old from private.production_report_classes c where company_id = v_company and product_id = v_product;
    insert into private.production_report_classes(company_id, product_id, category, collection, updated_by)
    values (v_company, v_product, v_item ->> 'category', nullif(btrim(v_item ->> 'collection'),''), auth.uid())
    on conflict (company_id, product_id) do update set category = excluded.category, collection = excluded.collection,
      updated_at = now(), updated_by = auth.uid();
    perform private.write_audit_log(v_company, 'product.reporting_class', 'product', v_product::text,
      jsonb_build_object('previous', v_old, 'next', v_item));
  end loop;
end;
$$;

create or replace function private.production_sales_workspace_data(v_company uuid,p_ids uuid[])
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if cardinality(coalesce(p_ids, '{}')) not between 1 and 500 or exists (
    select 1 from unnest(p_ids) x where not exists (select 1 from public.sales_orders where id=x and company_id=v_company)
  ) then raise exception 'Choose up to 500 sales orders in your company.'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object(
    'line_id', l.id, 'sales_order_id', s.id, 'po', coalesce(s.customer_po_number,s.sales_order_number),
    'product_id', p.id, 'sku', p.sku, 'product_name', p.product_name, 'ean', p.ean, 'unit', l.unit,
    'collection', c.collection, 'category', coalesce(c.category,'UNCLASSIFIED'),
    'open', greatest(l.quantity_ordered - l.quantity_cancelled - l.quantity_dispatched,0),
    'accepted', coalesce((source.row #>> '{source,accepted}')::numeric, l.quantity_ordered),
    'outstanding', coalesce((source.row->>'outstanding_quantity')::numeric,(source.row #>> '{source,outstanding}')::numeric),
    'ready', least(private.so_line_open_reserved(l.id), greatest(l.quantity_ordered - l.quantity_cancelled - l.quantity_dispatched,0)),
    'net', case when s.order_status in ('DRAFT','PENDING_CONFIRMATION','CANCELLED','FULFILLED','ON_HOLD')
      or s.expiry_date < private.so_expiry_today() then 0 else private.so_v2_to_produce(l) end,
    'cancelled', l.quantity_cancelled, 'dispatched', l.quantity_dispatched,
    'review_required', coalesce(ml.demand_on_hold,false), 'revision', m.revision, 'destination', source.row #>> '{source,destination}'
  ) order by s.customer_po_number, l.line_no), '[]')
  from public.sales_order_lines l join public.sales_orders s on s.id = l.sales_order_id
  join public.products p on p.id = l.product_id
  left join private.production_report_classes c on c.product_id = p.id and c.company_id = v_company
  left join private.multi_po_orders m on m.sales_order_id = s.id
  left join private.multi_po_lines ml on ml.po_id = m.id and ml.sales_order_line_id = l.id
  left join private.multi_po_revisions r on r.po_id = m.id and r.revision = m.revision
  left join lateral (select x as row from jsonb_array_elements(r.source_snapshot -> 'rows') x where x ->> 'source_key' = ml.source_key) source on true
  where l.company_id = v_company and l.sales_order_id = any(p_ids));
end;
$$;

create or replace function public.production_sales_workspace_metadata(p_ids uuid[])
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_company uuid := private.require_permission('sales_orders.read');
begin
  perform private.require_permission('manufacturing.read');
  return private.production_sales_workspace_data(v_company,p_ids);
end;
$$;

create or replace function private.refresh_production_report(v_company uuid,v_ids uuid[],p_basis text)
returns private.production_report_revisions language plpgsql security definer set search_path = '' as $$
declare
  v_key text := md5(v_ids::text || ':' || p_basis);
  v_rows jsonb;
  v_previous private.production_report_revisions;
  v_changes jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended(v_company::text || ':' || v_key,0));
  v_rows := private.production_sales_workspace_data(v_company,v_ids);
  select * into v_previous from private.production_report_revisions
  where company_id=v_company and selection_key=v_key order by revision desc limit 1;
  if v_previous.snapshot -> 'rows' is not distinct from v_rows then return v_previous; end if;
  select coalesce(jsonb_agg(jsonb_build_object(
    'line_id',coalesce(n.x,o.x)->>'line_id','po',coalesce(n.x,o.x)->>'po','sku',coalesce(n.x,o.x)->>'sku',
    'previous',o.x->p_basis,'updated',n.x->p_basis,
    'previous_cancelled',o.x->'cancelled','updated_cancelled',n.x->'cancelled',
    'previous_reserved',o.x->'ready','updated_reserved',n.x->'ready',
    'previous_production',o.x->'production','updated_production',n.x->'production'
  )), '[]') into v_changes
  from jsonb_array_elements(v_rows) n(x) full join jsonb_array_elements(coalesce(v_previous.snapshot->'rows','[]')) o(x)
    on n.x->>'line_id'=o.x->>'line_id' where n.x is distinct from o.x;
  insert into private.production_report_revisions(company_id,selection_key,revision,snapshot,created_by)
  values(v_company,v_key,coalesce(v_previous.revision,0)+1,
    jsonb_build_object('basis',p_basis,'orders',v_ids,'rows',v_rows,'changes',v_changes), auth.uid())
  returning * into v_previous;
  perform private.write_audit_log(v_company,'production.report_revision','production_report',v_previous.id::text,
    jsonb_build_object('revision',v_previous.revision,'basis',p_basis,'order_ids',v_ids));
  return v_previous;
end;
$$;

create or replace function private.refresh_reports_after_po_revision()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_po private.multi_po_orders; v_selection record;
begin
  select * into strict v_po from private.multi_po_orders where id=new.po_id;
  for v_selection in select distinct on (r.selection_key) r.snapshot from private.production_report_revisions r
    where r.company_id=v_po.company_id and (r.snapshot->'orders') ? v_po.sales_order_id::text
    order by r.selection_key,r.revision desc
  loop
    perform private.refresh_production_report(v_po.company_id,
      array(select x::uuid from jsonb_array_elements_text(v_selection.snapshot->'orders') x order by x::uuid),
      v_selection.snapshot->>'basis');
  end loop;
  return new;
end;
$$;
drop trigger if exists refresh_reports_after_po_revision on private.multi_po_revisions;
create trigger refresh_reports_after_po_revision after insert on private.multi_po_revisions
for each row execute function private.refresh_reports_after_po_revision();

create or replace function public.production_report_revision(p_ids uuid[],p_basis text,p_save boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_company uuid := private.require_permission('customer_po_reports.export');
  v_key text;
  v_ids uuid[];
  v_rows jsonb;
  v_previous private.production_report_revisions;
begin
  perform private.require_permission('sales_orders.read');
  perform private.require_permission('manufacturing.read');
  if p_basis is null or p_basis not in ('outstanding','open','net','accepted','ready','cancelled') then
    raise exception 'Choose a supported report quantity basis.';
  end if;
  select array_agg(distinct x order by x) into v_ids from unnest(p_ids) x;
  v_key := md5(v_ids::text || ':' || p_basis);
  if p_save then
    v_previous := private.refresh_production_report(v_company,v_ids,p_basis);
    v_rows := v_previous.snapshot->'rows';
  else
    v_rows := private.production_sales_workspace_data(v_company,v_ids);
    select * into v_previous from private.production_report_revisions
    where company_id=v_company and selection_key=v_key order by revision desc limit 1;
  end if;
  return jsonb_build_object('current',v_rows,'basis',p_basis,'stale',v_previous.snapshot->'rows' is distinct from v_rows,
    'latest_id',v_previous.id,'history',(
      select coalesce(jsonb_agg(jsonb_build_object('id',x.id,'revision',x.revision,'created_at',x.created_at,'created_by',x.created_by)
        order by x.revision desc),'[]') from private.production_report_revisions x where x.company_id=v_company and x.selection_key=v_key));
end;
$$;

revoke all on function private.production_sales_workspace_data(uuid,uuid[]),
  private.refresh_production_report(uuid,uuid[],text), private.refresh_reports_after_po_revision() from public,anon,authenticated;

create or replace function public.production_report_snapshot(p_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_company uuid := private.require_permission('customer_po_reports.export');
begin
  perform private.require_permission('manufacturing.read');
  perform private.require_permission('sales_orders.read');
  return (select r.snapshot || jsonb_build_object('id',r.id,'revision',r.revision,'created_at',r.created_at,'created_by',r.created_by)
    from private.production_report_revisions r where r.company_id = v_company and r.id = p_id);
end;
$$;

revoke all on function public.sales_production_impact(uuid), public.sales_production_impact_review(uuid,text),
  public.sales_production_reallocate(uuid,uuid,numeric,uuid), public.production_set_reporting_classes(jsonb),
  public.production_sales_workspace_metadata(uuid[]), public.production_report_revision(uuid[],text,boolean),
  public.production_report_snapshot(uuid) from public,anon;
grant execute on function public.sales_production_impact(uuid), public.sales_production_impact_review(uuid,text),
  public.sales_production_reallocate(uuid,uuid,numeric,uuid), public.production_set_reporting_classes(jsonb),
  public.production_sales_workspace_metadata(uuid[]), public.production_report_revision(uuid[],text,boolean),
  public.production_report_snapshot(uuid) to authenticated;
