-- =============================================================================
-- Sales order fulfilment dashboard (one or several orders): read-only data for the dashboard, the consolidated
-- (merged) planning view and its exports.
--
--   public.sales_order_fulfilment_data(p_so_ids uuid[]) returns jsonb
--
--   * Read only (STABLE): never reserves, allocates, creates or changes anything.
--   * Same company only; requires sales_orders.read. Every other module's records are returned only with that
--     module's read permission, otherwise the section is null ("restricted" on screen, never shown as zero):
--       stock by warehouse / location ............ inventory.read
--       production orders, BOMs .................. manufacturing.read
--       open purchase orders (incoming) .......... purchases.read (or purchase_order.read)
--       invoices ................................. invoices.read
--   * Confirmed figures come from the existing records and helpers (the same ones the order page uses):
--     dispatched / cancelled quantities on the lines, this order's open reservations (so_line_open_reserved), pick lists
--     (so_line_planned), production orders linked to the line, material reserved for the line, posted invoices
--     (so_line_posted_invoiced), the active BOM (production_v2_active_bom), storage stock (on hand - reserved, storage
--     locations only, as private.storage_stock) and the open purchase quantity (purchase_order_line_list).
--   * Competing demand (read only): unreserved outstanding quantity of open orders OUTSIDE the selection for the same
--     products, so free-stock estimates are read with the demand that may compete for that stock. Nothing is reserved.
--   * Customer PO expiry date (20261231091700) is returned with the order header (information only).
--   * Estimates (free stock, unlinked production, what can be made from free components, shortages) are calculated
--     from these figures by the dashboard (src/features/sales/fulfilment/fulfilment-model.ts), once for all selected
--     orders, so the same stock is never counted for two orders.
--
-- Rollback: supabase/rollback/20261231091800_so_fulfilment_dashboard_down.sql
-- =============================================================================

create index if not exists production_orders_sales_order_idx on public.production_orders (sales_order_id);

create or replace function public.sales_order_fulfilment_data(p_so_ids uuid[])
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company  uuid := private.require_permission('sales_orders.read');
  v_ids      uuid[];
  v_inv      boolean;
  v_mfg      boolean;
  v_pur      boolean;
  v_bill     boolean;
  v_lines    uuid[];
  v_products uuid[];
begin
  select coalesce(array_agg(distinct x), '{}') into v_ids from unnest(coalesce(p_so_ids, '{}'::uuid[])) x where x is not null;
  if cardinality(v_ids) = 0 then
    raise exception 'Choose at least one sales order.' using errcode = 'P0001';
  end if;
  if cardinality(v_ids) > 100 then
    raise exception 'Choose at most 100 sales orders at a time.' using errcode = 'P0001';
  end if;
  if (select count(*) from public.sales_orders where id = any(v_ids) and company_id = v_company) <> cardinality(v_ids) then
    raise exception 'Sales order not found in your company.' using errcode = 'P0001';
  end if;
  v_inv := private.has_permission(v_company, 'inventory.read');
  v_mfg := private.has_permission(v_company, 'manufacturing.read');
  v_pur := private.has_permission(v_company, 'purchases.read') or private.has_permission(v_company, 'purchase_order.read');
  v_bill := private.has_permission(v_company, 'invoices.read');

  select coalesce(array_agg(l.id), '{}') into v_lines from public.sales_order_lines l where l.sales_order_id = any(v_ids);

  -- Every product involved: the ordered products and, through the active BOMs, their components at every level.
  with recursive tree(product_id, depth, path) as (
    select distinct l.product_id, 0, array[l.product_id] from public.sales_order_lines l where l.id = any(v_lines)
    union all
    select bi.component_product_id, t.depth + 1, t.path || bi.component_product_id
    from tree t
    cross join lateral private.production_v2_active_bom(v_company, t.product_id) b
    join public.bom_items bi on bi.bom_id = b.id
    where t.depth < 8 and not bi.component_product_id = any(t.path)
  )
  select coalesce(array_agg(distinct product_id), '{}') into v_products from tree;

  return jsonb_build_object(
    'as_of', now(),
    'today', (now() at time zone 'Asia/Kolkata')::date,
    'access', jsonb_build_object('inventory', v_inv, 'manufacturing', v_mfg, 'purchase', v_pur, 'invoices', v_bill),

    'orders', (select coalesce(jsonb_agg(jsonb_build_object(
        'id', so.id, 'sales_order_number', so.sales_order_number, 'source', so.source,
        'customer_id', so.customer_id, 'customer_name', so.customer_name_snapshot, 'customer_code', c.customer_code,
        'customer_po_number', so.customer_po_number, 'customer_purchase_order_id', so.customer_purchase_order_id,
        'customer_po_reference', cpo.po_reference, 'customer_po_date', cpo.po_date, 'customer_po_required_date', cpo.required_delivery_date,
        'order_date', so.order_date, 'requested_delivery_date', so.requested_delivery_date, 'expiry_date', so.expiry_date,
        'customer_po_expiry_date', so.customer_po_expiry_date,
        'cancellation_source', so.cancellation_source, 'cancel_reason', so.cancel_reason, 'cancelled_at', so.cancelled_at,
        'cancelled_by_name', (select full_name from public.profiles where id = so.cancelled_by),
        'expiry_review_reason', so.expiry_review_reason, 'expiry_last_error', so.expiry_last_error,
        'order_status', so.order_status, 'status', private.so_v2_status(so.id), 'priority', so.priority,
        'warehouse_id', so.warehouse_id, 'warehouse_code', w.warehouse_code, 'warehouse_name', w.warehouse_name,
        'material_warehouse_id', private.so_v2_material_warehouse(so),
        'owner_name', (select full_name from public.profiles where id = so.created_by),
        'created_at', so.created_at, 'updated_at', so.updated_at, 'currency', so.currency,
        'gross_total', so.gross_total, 'discount_total', so.discount_total, 'taxable_total', so.taxable_total,
        'freight_amount', so.freight_amount, 'other_charges_amount', so.other_charges_amount,
        'gst_total', so.cgst_total + so.sgst_total + so.igst_total, 'grand_total', so.grand_total
      ) order by so.order_date, so.sales_order_number), '[]'::jsonb)
      from public.sales_orders so
      left join public.customers c on c.id = so.customer_id
      left join public.warehouses w on w.id = so.warehouse_id
      left join public.customer_purchase_orders cpo on cpo.id = so.customer_purchase_order_id
      where so.id = any(v_ids)),

    'lines', (select coalesce(jsonb_agg(jsonb_build_object(
        'id', l.id, 'sales_order_id', l.sales_order_id, 'line_no', l.line_no, 'product_id', l.product_id,
        'sku', l.sku_snapshot, 'product_name', l.product_name_snapshot, 'description', l.description, 'unit', l.unit,
        'ordered', l.quantity_ordered, 'cancelled', l.quantity_cancelled, 'dispatched', l.quantity_dispatched,
        'delivered', l.quantity_delivered, 'returned', l.quantity_returned,
        'unit_price', l.unit_price_snapshot, 'discount_percent', l.discount_percent, 'discount_amount', l.discount_amount,
        'taxable_value', l.taxable_value, 'gst_rate', l.gst_rate, 'gst_amount', l.gst_amount, 'line_total', l.line_total, 'currency', l.currency,
        'requested_delivery_date', l.requested_delivery_date,
        'reserved', private.so_line_open_reserved(l.id),
        'on_pick_list', private.so_line_planned(l.id),
        'picked', f.picked, 'packed', f.packed,
        'invoiced_posted', private.so_line_posted_invoiced(l.id),
        'material_reserved', (select coalesce(jsonb_agg(jsonb_build_object('product_id', m.product_id, 'quantity', m.qty)), '[]'::jsonb)
           from (select r.product_id, sum(r.quantity - r.fulfilled_quantity - r.released_quantity) as qty
                 from public.stock_reservations r
                 where r.reference_type = 'SALES_ORDER_MATERIAL' and r.reference_id = l.id and r.reservation_status in ('ACTIVE', 'PARTIALLY_FULFILLED')
                 group by r.product_id) m where m.qty > 0)
      ) order by l.sales_order_id, l.line_no), '[]'::jsonb)
      from public.sales_order_lines l
      cross join lateral (
        select coalesce(sum(fl.quantity_picked), 0) as picked, coalesce(sum(fl.quantity_packed), 0) as packed
        from public.fulfilment_lines fl join public.fulfilments fu on fu.id = fl.fulfilment_id
        where fl.sales_order_line_id = l.id and fu.fulfilment_status in ('PENDING', 'PICKING', 'PICKED', 'PACKING', 'PACKED', 'READY_FOR_DISPATCH')
      ) f
      where l.id = any(v_lines)),

    'products', (select coalesce(jsonb_agg(jsonb_build_object(
        'id', p.id, 'sku', p.sku, 'product_name', p.product_name, 'ean', p.ean, 'barcode', p.barcode,
        'product_type', p.product_type, 'default_source_type', p.default_source_type, 'base_unit', p.base_unit,
        'whole_unit', private.is_whole_unit(p.base_unit), 'is_manufacturable', p.is_manufacturable,
        'product_image_path', p.product_image_path, 'image_url', p.image_url, 'lead_time_days', p.lead_time_days,
        'preferred_supplier_name', (select coalesce(s.display_name, s.legal_name) from public.suppliers s where s.id = p.preferred_supplier_id)
      ) order by p.sku), '[]'::jsonb)
      from public.products p where p.id = any(v_products) and p.company_id = v_company),

    -- Reservations held for these orders' lines (finished goods). Location details with inventory or fulfilment access.
    'reservations', (select coalesce(jsonb_agg(jsonb_build_object(
        'id', r.id, 'reservation_number', r.reservation_number, 'line_id', r.reference_id, 'product_id', r.product_id,
        'warehouse_code', case when v_inv or private.has_permission(v_company, 'fulfilment.read') then w.warehouse_code end,
        'location_code', case when v_inv or private.has_permission(v_company, 'fulfilment.read') then loc.location_code end,
        'quantity', r.quantity, 'fulfilled', r.fulfilled_quantity, 'released', r.released_quantity,
        'remaining', r.quantity - r.fulfilled_quantity - r.released_quantity,
        'status', r.reservation_status, 'reserved_at', r.reserved_at
      ) order by r.reserved_at), '[]'::jsonb)
      from public.stock_reservations r
      left join public.warehouses w on w.id = r.warehouse_id
      left join public.inventory_locations loc on loc.id = r.location_id
      where r.company_id = v_company and r.reference_type = 'SALES_ORDER_LINE' and r.reference_id = any(v_lines)),

    -- Consignments (pick lists / dispatches) with their lines.
    'fulfilments', (select coalesce(jsonb_agg(jsonb_build_object(
        'id', fu.id, 'fulfilment_number', fu.fulfilment_number, 'sales_order_id', fu.sales_order_id, 'status', fu.fulfilment_status,
        'warehouse_code', w.warehouse_code, 'planned_dispatch_date', fu.planned_dispatch_date, 'dispatched_at', fu.actual_dispatch_at,
        'carrier_name', fu.carrier_name, 'transport_mode', fu.transport_mode, 'vehicle_number', fu.vehicle_number, 'lr_number', fu.lr_number,
        'tracking_number', fu.tracking_number, 'eway_bill_number', fu.eway_bill_number, 'delivery_reference', fu.delivery_reference,
        'document_references', fu.document_references, 'cancel_reason', fu.cancel_reason, 'created_at', fu.created_at,
        'lines', (select coalesce(jsonb_agg(jsonb_build_object('line_id', fl.sales_order_line_id, 'product_id', fl.product_id,
            'to_pick', fl.quantity_to_pick, 'picked', fl.quantity_picked, 'packed', fl.quantity_packed, 'dispatched', fl.quantity_dispatched,
            'delivered', fl.quantity_delivered) order by fl.line_no), '[]'::jsonb)
          from public.fulfilment_lines fl where fl.fulfilment_id = fu.id)
      ) order by fu.created_at), '[]'::jsonb)
      from public.fulfilments fu left join public.warehouses w on w.id = fu.warehouse_id
      where fu.sales_order_id = any(v_ids)),

    -- Production orders: linked to these orders, and open orders for any involved product that are linked to no order.
    'production', case when not v_mfg then null else (select coalesce(jsonb_agg(jsonb_build_object(
        'id', o.id, 'production_order_number', o.production_order_number, 'finished_product_id', o.finished_product_id,
        'sku', coalesce(o.product_sku_snapshot, p.sku), 'product_name', coalesce(o.product_name_snapshot, p.product_name), 'unit', o.unit,
        'bom_code', o.bom_code, 'bom_version', o.bom_version, 'status', o.status, 'priority', o.priority,
        'planned_quantity', o.planned_quantity, 'completed_quantity', o.completed_quantity, 'rejected_quantity', o.rejected_quantity,
        'scrap_quantity', o.scrap_quantity, 'planned_start_date', o.planned_start_date, 'actual_start_date', o.actual_start_date,
        'target_completion_date', o.target_completion_date, 'actual_completion_date', o.actual_completion_date,
        'sales_order_id', o.sales_order_id, 'sales_order_line_id', o.sales_order_line_id, 'hold_reason', o.hold_reason
      ) order by o.created_at), '[]'::jsonb)
      from public.production_orders o join public.products p on p.id = o.finished_product_id
      where o.company_id = v_company
        and (o.sales_order_id = any(v_ids) or o.sales_order_line_id = any(v_lines)
             or (o.finished_product_id = any(v_products) and o.sales_order_line_id is null and o.status not in ('COMPLETED', 'CANCELLED')))) end,

    -- Active BOMs of every involved product that has one (multi-level).
    'boms', case when not (v_mfg or private.has_permission(v_company, 'production_bom.read')) then null else (select coalesce(jsonb_agg(jsonb_build_object(
        'id', b.id, 'product_id', x.pid, 'bom_code', b.bom_code, 'version', b.version, 'output_quantity', b.output_quantity, 'output_unit', b.output_unit,
        'items', (select coalesce(jsonb_agg(jsonb_build_object('line_no', bi.line_no, 'component_product_id', bi.component_product_id,
            'quantity_required', bi.quantity_required, 'unit', bi.unit, 'wastage_percentage', bi.wastage_percentage,
            'return_to_stock', coalesce(bi.return_to_stock, false), 'unit_matches', bi.unit = cp.base_unit) order by bi.line_no), '[]'::jsonb)
          from public.bom_items bi join public.products cp on cp.id = bi.component_product_id where bi.bom_id = b.id)
      ) order by x.pid), '[]'::jsonb)
      from unnest(v_products) x(pid)
      cross join lateral private.production_v2_active_bom(v_company, x.pid) b
      where b.id is not null) end,

    -- Storage stock per product and warehouse (as private.storage_stock): available = on hand - reserved.
    'stock', case when not v_inv then null else (select coalesce(jsonb_agg(jsonb_build_object(
        'product_id', s.product_id, 'warehouse_id', s.warehouse_id, 'warehouse_code', s.warehouse_code,
        'on_hand', s.on_hand, 'reserved', s.reserved, 'available', s.on_hand - s.reserved
      ) order by s.product_id, s.warehouse_code), '[]'::jsonb)
      from (select b.product_id, b.warehouse_id, w.warehouse_code, sum(b.on_hand) as on_hand, sum(b.reserved) as reserved
            from public.inventory_balances b
            join public.inventory_locations l on l.id = b.location_id and l.stock_usage = 'STORAGE' and l.status = 'ACTIVE'
            join public.warehouses w on w.id = b.warehouse_id and w.status = 'ACTIVE'
            where b.company_id = v_company and b.product_id = any(v_products)
            group by b.product_id, b.warehouse_id, w.warehouse_code) s) end,

    -- Open purchase orders (approved / sent / partly received): quantity still to be received.
    'incoming', case when not v_pur then null else (select coalesce(jsonb_agg(jsonb_build_object(
        'product_id', ll.product_id, 'purchase_order_id', o.id, 'po_number', o.po_number, 'status', o.status, 'supplier_name', o.supplier_name,
        'warehouse_id', o.warehouse_id, 'expected_delivery_date', o.expected_delivery_date, 'unit', ll.unit,
        'ordered', ll.ordered_quantity, 'accepted', ll.accepted_quantity, 'pending', ll.pending_quantity
      ) order by o.expected_delivery_date nulls last, o.po_number), '[]'::jsonb)
      from public.purchase_order_line_list ll join public.purchase_orders o on o.id = ll.purchase_order_id
      where o.company_id = v_company and o.status in ('APPROVED', 'SENT', 'PARTIALLY_RECEIVED')
        and ll.product_id = any(v_products) and ll.pending_quantity > 0) end,

    -- Invoices with lines for these orders (posted invoiced quantity per line is on the line itself).
    'invoices', case when not v_bill then null else (select coalesce(jsonb_agg(jsonb_build_object(
        'id', i.id, 'invoice_number', coalesce(i.invoice_number, i.proforma_number), 'status', i.status, 'is_proforma', i.is_proforma,
        'invoice_date', i.invoice_date, 'currency', i.currency,
        'lines', (select coalesce(jsonb_agg(jsonb_build_object('line_id', il.sales_order_line_id, 'fulfilment_line_id', il.fulfilment_line_id,
            'quantity', il.quantity, 'taxable_value', il.taxable_value)), '[]'::jsonb)
          from public.sales_invoice_lines il where il.invoice_id = i.id and il.line_type = 'PRODUCT' and il.sales_order_line_id = any(v_lines))
      ) order by i.invoice_date, i.created_at), '[]'::jsonb)
      from public.sales_invoices i
      where i.company_id = v_company and i.status <> 'DISCARDED'
        and exists (select 1 from public.sales_invoice_lines il where il.invoice_id = i.id and il.sales_order_line_id = any(v_lines))) end,

    -- Cancellations and expiry history (order events; the Order Cancellation module and the expiry job write them).
    'events', (select coalesce(jsonb_agg(jsonb_build_object(
        'id', e.id, 'sales_order_id', e.sales_order_id, 'event_type', e.event_type, 'from_status', e.from_status, 'to_status', e.to_status,
        'note', e.note, 'details', e.details, 'created_at', e.created_at,
        'actor_name', case when e.actor_user_id is null then 'System' else (select full_name from public.profiles where id = e.actor_user_id) end
      ) order by e.created_at, e.id), '[]'::jsonb)
      from public.sales_order_events e
      where e.sales_order_id = any(v_ids)
        and (e.event_type in ('CANCELLED', 'EXPIRY_REVIEW')
             or (e.event_type = 'EDITED' and exists (select 1 from jsonb_array_elements(coalesce(e.details -> 'changes', '[]'::jsonb)) ch
                                                     where ch ->> 'field' in ('expiry date', 'removed', 'quantity'))))),

    -- Competing demand: outstanding quantity of OTHER open orders (outside this selection) not covered by their own
    -- reservations, for the involved products (the same figure as the backorder list: ordered - cancelled - dispatched -
    -- open reservations). Read only; shown so that free-stock estimates are read with the demand that may compete for it.
    'competing', (select coalesce(jsonb_agg(jsonb_build_object('product_id', x.product_id, 'unit', x.unit, 'unreserved', x.unreserved,
        'orders', x.orders, 'earliest_order_date', x.earliest) order by x.product_id), '[]'::jsonb)
      from (select l.product_id, l.unit, sum(q.unreserved) as unreserved, count(distinct l.sales_order_id)::int as orders, min(so.order_date) as earliest
            from public.sales_order_lines l
            join public.sales_orders so on so.id = l.sales_order_id
            cross join lateral (select greatest(l.quantity_ordered - l.quantity_cancelled - l.quantity_dispatched - private.so_line_open_reserved(l.id), 0) as unreserved) q
            where so.company_id = v_company and not (so.id = any(v_ids)) and so.order_status not in ('DRAFT', 'CANCELLED', 'FULFILLED')
              and l.product_id = any(v_products) and q.unreserved > 0
            group by l.product_id, l.unit) x),

    'warehouses', (select coalesce(jsonb_agg(jsonb_build_object('id', w.id, 'warehouse_code', w.warehouse_code, 'warehouse_name', w.warehouse_name,
        'is_default', w.is_default) order by w.warehouse_code), '[]'::jsonb)
      from public.warehouses w where w.company_id = v_company and w.status = 'ACTIVE')
  );
end;
$$;
revoke all on function public.sales_order_fulfilment_data(uuid[]) from public, anon;
grant execute on function public.sales_order_fulfilment_data(uuid[]) to authenticated;
comment on function public.sales_order_fulfilment_data(uuid[]) is
  'Read-only fulfilment dashboard data for up to 100 sales orders of the caller''s company; other modules'' sections only with their read permission.';
