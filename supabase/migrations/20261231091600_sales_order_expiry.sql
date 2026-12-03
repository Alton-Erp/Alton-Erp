-- =============================================================================
-- Sales order expiry date and automatic cancellation of expired orders
--
--   * public.sales_orders.expiry_date (optional DATE): the order stays valid throughout that day (Asia/Kolkata) and
--     its outstanding quantity is cancelled automatically from midnight of the next day. No expiry date = never
--     expires; existing orders are unchanged (the column is null for them).
--   * Expiry date set / changed through the existing order save (public.sales_order_v2_save, header key
--     "expiry_date"): not before the order date (also a table check); every change is recorded in the order history
--     and the audit log (EDITED event); changing it clears an "expired – requires review" flag.
--   * private.so_expiry_process(): run every 15 minutes by pg_cron (job alton-sales-order-expiry), independent of
--     the ERP frontend. Per expired order with an outstanding quantity, in its own sub-transaction with the order
--     row locked (SKIP LOCKED: an order being dispatched or cancelled right now is retried on the next run) and the
--     eligibility checked again after the lock:
--       - picking / packing in progress, or invoiced (draft, pending approval or issued) beyond the dispatched
--         quantity  -> not cancelled; flagged "Expired – requires review" (once), owner and sales team notified;
--       - otherwise   -> cancelled through the existing cancellation logic (the body of public.sales_order_cancel,
--         now private.so_cancel_apply, shared by the manual and the automatic path): only the undispatched
--         quantity is cancelled, open pick lists cancelled, this order's reservations and material reservations
--         released (no stock movement), dispatches / invoices / accounting untouched, linked production orders
--         left open (named in the notification). Source AUTO_EXPIRY, actor System (no user), reason
--         "Sales Order Expired – Automatically Cancelled by System", per-line quantities in the CANCELLED event and
--         audit log;
--       - a failure rolls back that order only, is recorded (expiry_last_error + audit) and is retried next run.
--     Reminders 7, 3 and 1 days before expiry (in-app notifications, de-duplicated per order, expiry date and step).
--     Idempotent: cancelled / fulfilled orders are never selected; repeated runs create nothing twice.
--   * No new dispatch against an expired order (backend triggers on the dispatched quantity and on new
--     consignments) until the expiry date is extended or the order is cancelled.
--   * There is no cancellation approval workflow in the ERP (the approval engine covers document creation only), so
--     the automatic cancellation needs none; a cancelled order is never reopened by changing the expiry date.
--
-- Rollback: supabase/rollback/20261231091600_sales_order_expiry_down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Columns, check and index (nullable: existing orders never expire)
-- -----------------------------------------------------------------------------
alter table public.sales_orders add column if not exists expiry_date date;
alter table public.sales_orders add column if not exists cancellation_source text;
alter table public.sales_orders add column if not exists expiry_review_reason text;
alter table public.sales_orders add column if not exists expiry_review_at timestamptz;
alter table public.sales_orders add column if not exists expiry_last_error text;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'sales_orders_expiry_check') then
    alter table public.sales_orders add constraint sales_orders_expiry_check check (
      (expiry_date is null or expiry_date >= order_date)
      and (cancellation_source is null or cancellation_source in ('MANUAL', 'AUTO_EXPIRY'))
      and (expiry_review_reason is null or length(expiry_review_reason) <= 1000)
      and (expiry_last_error is null or length(expiry_last_error) <= 1000));
  end if;
end;
$$;
comment on column public.sales_orders.expiry_date is 'Optional. Valid throughout this day (Asia/Kolkata); the outstanding quantity is cancelled automatically from the next day.';
comment on column public.sales_orders.cancellation_source is 'MANUAL or AUTO_EXPIRY (set when the order is cancelled).';
comment on column public.sales_orders.expiry_review_reason is 'Why an expired order was not cancelled automatically (picking / packing in progress, invoiced but not dispatched).';
create index if not exists sales_orders_expiry_due_idx on public.sales_orders (expiry_date)
  where expiry_date is not null and order_status not in ('CANCELLED', 'FULFILLED');

-- The list view lists so.* and is rebuilt so it shows the new columns. Its definition is unchanged (same text as
-- 20261106090000), so re-applying the earlier migrations keeps producing the same column list.
drop view if exists public.sales_order_list;
create view public.sales_order_list
with (security_invoker = true) as
select so.*,
  c.customer_code,
  w.warehouse_code,
  (select count(*) from public.sales_order_lines l where l.sales_order_id = so.id)::int as line_count,
  (select jsonb_agg(u order by u ->> 'unit') from (
     select jsonb_build_object('unit', l.unit, 'ordered', sum(l.quantity_ordered), 'cancelled', sum(l.quantity_cancelled),
       'dispatched', sum(l.quantity_dispatched), 'delivered', sum(l.quantity_delivered), 'returned', sum(l.quantity_returned),
       'remaining', sum(l.quantity_ordered - l.quantity_cancelled - l.quantity_dispatched),
       'reserved', sum(private.so_line_open_reserved(l.id))) as u
     from public.sales_order_lines l where l.sales_order_id = so.id group by l.unit) x) as unit_totals,
  (select count(*) from public.fulfilments f where f.sales_order_id = so.id and f.fulfilment_status <> 'CANCELLED')::int as fulfilment_count,
  (select max(f.actual_dispatch_at) from public.fulfilments f where f.sales_order_id = so.id) as last_dispatch_at,
  exists (select 1 from public.fulfilments f where f.sales_order_id = so.id and (f.fulfilment_status = 'DELIVERY_EXCEPTION'
    or exists (select 1 from public.fulfilment_lines fl where fl.fulfilment_id = f.id and (fl.pick_exception is not null or fl.quantity_damaged > 0))
    or (f.fulfilment_status in ('DISPATCHED', 'IN_TRANSIT', 'PARTIALLY_DELIVERED') and f.expected_delivery_date < private.so_today()))) as has_exception
from public.sales_orders so
left join public.customers c on c.id = so.customer_id
left join public.warehouses w on w.id = so.warehouse_id;
revoke all on public.sales_order_list from anon, authenticated;
grant select on public.sales_order_list to authenticated;

-- -----------------------------------------------------------------------------
-- 2. Shared cancellation logic (manual and automatic)
-- -----------------------------------------------------------------------------
-- The previous body of public.sales_order_cancel, unchanged except: the cancellation source is stored, an
-- expiry review flag is cleared, and an automatic cancellation adds its details (lines, expiry) to the event.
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

  for v_res in
    select r.* from public.stock_reservations r
    join public.sales_order_lines l on l.id = r.reference_id and l.sales_order_id = v_so.id
    where r.company_id = p_company and r.reference_type = 'SALES_ORDER_LINE' and r.reservation_status in ('ACTIVE', 'PARTIALLY_FULFILLED')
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
revoke all on function private.so_cancel_apply(uuid, uuid, text, text, jsonb) from public, anon, authenticated;

-- Manual cancellation: same permission, idempotency, checks and result as before.
create or replace function public.sales_order_cancel(p_so_id uuid, p_reason text, p_idempotency_key uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company  uuid := private.require_permission('sales_orders.cancel');
  v_previous jsonb;
begin
  v_previous := private.idempotency_begin(v_company, p_idempotency_key, 'sales_order_cancel');
  if v_previous is not null then return v_previous; end if;
  return private.idempotency_finish(v_company, p_idempotency_key, private.so_cancel_apply(v_company, p_so_id, p_reason, 'MANUAL'));
end;
$$;

-- -----------------------------------------------------------------------------
-- 3. Expiry date in the order save
-- -----------------------------------------------------------------------------
create or replace function public.sales_order_v2_save(p_so_id uuid, p_header jsonb, p_lines jsonb, p_idempotency_key uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company  uuid := private.require_any_permission(array['sales_orders.create', 'sales_orders.update']);
  v_h        jsonb := coalesce(p_header, '{}'::jsonb);
  v_prev     jsonb;
  v_so       public.sales_orders;
  v_old      public.sales_orders;
  v_customer public.customers;
  v_entry    jsonb;
  v_line     public.sales_order_lines;
  v_product  public.products;
  v_qty      numeric;
  v_price    numeric;
  v_pct      numeric;
  v_amt      numeric;
  v_gst      numeric;
  v_no       int := 0;
  v_created  jsonb;
  v_draft    boolean := coalesce((v_h ->> 'draft')::boolean, false);
  v_kept     uuid[] := '{}';
  v_changes  jsonb := '[]'::jsonb;
  v_reason   text := nullif(btrim(coalesce(v_h ->> 'correction_reason', '')), '');
  v_min      numeric;
  v_res      public.stock_reservations;
  v_plan     jsonb;
  v_summary  jsonb;
  v_result   jsonb;
  v_fr       numeric;
  v_oc       numeric;
  v_cr       numeric;
  v_expiry   date;
begin
  if p_so_id is null then
    v_prev := private.idempotency_begin(v_company, p_idempotency_key, 'sales_order_v2_save');
    if v_prev is not null then return v_prev; end if;
  elsif p_idempotency_key is not null then
    v_prev := private.idempotency_begin(v_company, p_idempotency_key, 'sales_order_v2_save');
    if v_prev is not null then return v_prev; end if;
  end if;
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) = 0 or jsonb_array_length(p_lines) > 500 then
    raise exception 'Add between 1 and 500 products.' using errcode = 'P0001';
  end if;
  v_fr := coalesce(private.so_v2_num(v_h, 'freight_amount', 'Freight'), 0);
  v_oc := coalesce(private.so_v2_num(v_h, 'other_charges_amount', 'Other charges'), 0);
  v_cr := coalesce(private.so_v2_num(v_h, 'charges_gst_rate', 'GST rate on charges'), 18);
  if v_fr < 0 or v_oc < 0 or v_fr <> round(v_fr, 2) or v_oc <> round(v_oc, 2) then
    raise exception 'Freight and other charges must be zero or more (up to 2 decimals).' using errcode = 'P0001';
  end if;
  if v_cr < 0 or v_cr > 100 then
    raise exception 'The GST rate on charges must be between 0 and 100.' using errcode = 'P0001';
  end if;
  -- Optional expiry date (blank = no expiry).
  v_expiry := case when v_h ? 'expiry_date' then private.so_header_date(v_h, 'expiry_date') end;

  -- Validate and default every line first (price and GST from the Product Master when blank).
  for v_entry in select value from jsonb_array_elements(p_lines) loop
    v_no := v_no + 1;
    select * into v_product from public.products where id = nullif(v_entry ->> 'product_id', '')::uuid and company_id = v_company and archived_at is null;
    if not found or v_product.status <> 'ACTIVE' then
      raise exception 'Line %: choose an active product (add it to the Product Master first).', v_no using errcode = 'P0001';
    end if;
    v_qty := private.so_v2_num(v_entry, 'quantity', format('Line %s quantity', v_no));
    v_price := private.so_v2_num(v_entry, 'unit_price', format('Line %s price', v_no));
    v_pct := private.so_v2_num(v_entry, 'discount_percent', format('Line %s discount %%', v_no));
    v_amt := private.so_v2_num(v_entry, 'discount_amount', format('Line %s discount amount', v_no));
    v_gst := private.so_v2_num(v_entry, 'gst_rate', format('Line %s GST rate', v_no));
    if v_qty is null or v_qty <= 0 or v_qty <> round(v_qty, 3) then
      raise exception 'Line % (%): quantity must be greater than zero (up to 3 decimals).', v_no, v_product.sku using errcode = 'P0001';
    end if;
    if private.is_whole_unit(v_product.base_unit) and v_qty <> trunc(v_qty) then
      raise exception 'Line % (%): % is counted in whole pieces.', v_no, v_product.sku, v_product.base_unit using errcode = 'P0001';
    end if;
    if coalesce(v_price, v_product.selling_price, 0) < 0 or coalesce(v_price, 0) <> round(coalesce(v_price, 0), 4) then
      raise exception 'Line % (%): the selling price must be zero or more (up to 4 decimals).', v_no, v_product.sku using errcode = 'P0001';
    end if;
    if v_pct is not null and (v_pct < 0 or v_pct > 100) then
      raise exception 'Line % (%): discount must be between 0 and 100 %%.', v_no, v_product.sku using errcode = 'P0001';
    end if;
    if v_amt is not null and (v_amt < 0 or v_amt > round(v_qty * coalesce(v_price, v_product.selling_price, 0), 2)) then
      raise exception 'Line % (%): the discount amount must be between 0 and the line value.', v_no, v_product.sku using errcode = 'P0001';
    end if;
    if coalesce(v_gst, v_product.gst_rate, 0) < 0 or coalesce(v_gst, v_product.gst_rate, 0) > 100 then
      raise exception 'Line % (%): GST rate must be between 0 and 100.', v_no, v_product.sku using errcode = 'P0001';
    end if;
    if length(coalesce(v_entry ->> 'description', '')) > 500 then
      raise exception 'Line %: the description is limited to 500 characters.', v_no using errcode = 'P0001';
    end if;
  end loop;

  if p_so_id is null then
    -- Creation reuses the Phase 7 manual order (customer, dates, duplicate customer PO checks, numbering).
    v_created := public.sales_order_create_manual(
      v_h || jsonb_build_object('customer_po_number', nullif(btrim(coalesce(v_h ->> 'customer_po_number', '')), '')),
      (select jsonb_agg(jsonb_build_object('product_id', e ->> 'product_id', 'quantity', e ->> 'quantity',
         'unit_price', coalesce(nullif(e ->> 'unit_price', ''), (select selling_price::text from public.products where id = (e ->> 'product_id')::uuid)),
         'notes', null)) from jsonb_array_elements(p_lines) e),
      not v_draft, gen_random_uuid());
    select * into v_so from public.sales_orders where id = (v_created ->> 'sales_order_id')::uuid for update;
    v_no := 0;
    for v_entry in select value from jsonb_array_elements(p_lines) loop
      v_no := v_no + 1;
      update public.sales_order_lines l set
        description = nullif(btrim(coalesce(v_entry ->> 'description', '')), ''),
        discount_percent = private.so_v2_num(v_entry, 'discount_percent', 'Discount'),
        discount_amount = case when private.so_v2_num(v_entry, 'discount_percent', 'Discount') is null then coalesce(private.so_v2_num(v_entry, 'discount_amount', 'Discount'), 0) else 0 end,
        gst_rate = coalesce(private.so_v2_num(v_entry, 'gst_rate', 'GST'), p.gst_rate)
      from public.products p
      where l.sales_order_id = v_so.id and l.line_no = v_no and p.id = l.product_id;
    end loop;
  else
    select * into v_so from public.sales_orders where id = p_so_id and company_id = v_company for update;
    if not found then
      raise exception 'Sales order not found in your company.' using errcode = 'P0001';
    end if;
    if not private.has_permission(v_company, 'sales_orders.update') then
      raise exception 'You are not allowed to edit sales orders (requires sales_orders.update).' using errcode = '42501';
    end if;
    if v_so.order_status in ('CANCELLED', 'FULFILLED') then
      raise exception 'A % sales order cannot be edited.%', lower(v_so.order_status),
        case when v_so.order_status = 'FULFILLED' then ' Reverse a dispatch first if it was wrong.' else '' end using errcode = 'P0001';
    end if;
    if exists (select 1 from public.sales_order_lines where sales_order_id = v_so.id and quantity_dispatched > 0) and v_reason is null then
      raise exception 'Part of this order has been dispatched: enter the reason for the correction.' using errcode = 'P0001';
    end if;
    v_old := v_so;

    -- Customer change: only before anything was dispatched, and not for an order made from a customer PO.
    if nullif(v_h ->> 'customer_id', '')::uuid is distinct from v_so.customer_id and nullif(v_h ->> 'customer_id', '') is not null then
      if v_so.source <> 'MANUAL' then
        raise exception 'The customer of an order created from a customer PO cannot be changed.' using errcode = 'P0001';
      end if;
      if exists (select 1 from public.sales_order_lines where sales_order_id = v_so.id and quantity_dispatched > 0)
         or exists (select 1 from public.fulfilments where sales_order_id = v_so.id and fulfilment_status <> 'CANCELLED') then
        raise exception 'The customer cannot be changed after goods were picked or dispatched.' using errcode = 'P0001';
      end if;
      select * into v_customer from public.customers where id = (v_h ->> 'customer_id')::uuid and company_id = v_company;
      if not found or v_customer.status <> 'ACTIVE' then
        raise exception 'Choose an active customer.' using errcode = 'P0001';
      end if;
      update public.sales_orders set customer_id = v_customer.id, customer_key = private.po_customer_key(v_customer.id, null),
        customer_name_snapshot = v_customer.customer_name where id = v_so.id;
    end if;
    if v_h ? 'requested_delivery_date' and private.so_header_date(v_h, 'requested_delivery_date') < v_so.order_date then
      raise exception 'The expected delivery date cannot be before the order date.' using errcode = 'P0001';
    end if;
    if v_h ? 'warehouse_id' then
      perform private.so_check_warehouse(v_company, nullif(v_h ->> 'warehouse_id', '')::uuid);
    end if;
    update public.sales_orders set
      requested_delivery_date = case when v_h ? 'requested_delivery_date' then private.so_header_date(v_h, 'requested_delivery_date') else requested_delivery_date end,
      shipping_address_snapshot = case when v_h ? 'shipping_address' then private.so_header_value(v_h, 'shipping_address', 1000) else shipping_address_snapshot end,
      billing_address_snapshot = case when v_h ? 'billing_address' then private.so_header_value(v_h, 'billing_address', 1000) else billing_address_snapshot end,
      customer_reference = case when v_h ? 'customer_reference' then private.so_header_value(v_h, 'customer_reference', 100) else customer_reference end,
      internal_notes = case when v_h ? 'internal_notes' then private.so_header_value(v_h, 'internal_notes', 2000) else internal_notes end,
      warehouse_id = case when v_h ? 'warehouse_id' then nullif(v_h ->> 'warehouse_id', '')::uuid else warehouse_id end
    where id = v_so.id;

    -- Lines
    v_no := 0;
    for v_entry in select value from jsonb_array_elements(p_lines) loop
      v_no := v_no + 1;
      v_qty := private.so_v2_num(v_entry, 'quantity', 'Quantity');
      select * into v_product from public.products where id = (v_entry ->> 'product_id')::uuid;
      if nullif(v_entry ->> 'line_id', '') is not null then
        select * into v_line from public.sales_order_lines where id = (v_entry ->> 'line_id')::uuid and sales_order_id = v_so.id for update;
        if not found then
          raise exception 'Line %: it does not belong to this order.', v_no using errcode = 'P0001';
        end if;
        v_kept := v_kept || v_line.id;
        if v_line.product_id <> v_product.id then
          if v_line.quantity_dispatched > 0 or private.so_line_planned(v_line.id) > 0 then
            raise exception 'Line % (%): the product cannot be changed after it was picked or dispatched; add a new line instead.', v_line.line_no, v_line.sku_snapshot
              using errcode = 'P0001';
          end if;
          if private.so_v2_line_production_open(v_line.id) > 0 then
            raise exception 'Line % (%): cancel its open production order before changing the product.', v_line.line_no, v_line.sku_snapshot using errcode = 'P0001';
          end if;
          for v_res in select * from public.stock_reservations where reference_id = v_line.id and reference_type in ('SALES_ORDER_LINE', 'SALES_ORDER_MATERIAL')
                         and reservation_status in ('ACTIVE', 'PARTIALLY_FULFILLED') for update loop
            perform private.release_reservation_remaining(v_res, 'RELEASED');
          end loop;
          v_changes := v_changes || jsonb_build_object('line_no', v_line.line_no, 'field', 'product', 'old', v_line.sku_snapshot, 'new', v_product.sku);
          update public.sales_order_lines set product_id = v_product.id, sku_snapshot = v_product.sku, product_name_snapshot = v_product.product_name,
            unit = v_product.base_unit where id = v_line.id;
        end if;
        v_min := v_line.quantity_dispatched + private.so_line_planned(v_line.id);
        if v_qty < v_min then
          raise exception 'Line % (%): the quantity cannot go below % (already dispatched or on an open pick list).', v_line.line_no, v_line.sku_snapshot, v_min
            using errcode = 'P0001';
        end if;
        if v_qty <> v_line.quantity_ordered - v_line.quantity_cancelled then
          v_changes := v_changes || jsonb_build_object('line_no', v_line.line_no, 'field', 'quantity', 'old', v_line.quantity_ordered - v_line.quantity_cancelled, 'new', v_qty);
        end if;
        if coalesce(private.so_v2_num(v_entry, 'unit_price', 'Price'), v_line.unit_price_snapshot) is distinct from v_line.unit_price_snapshot then
          v_changes := v_changes || jsonb_build_object('line_no', v_line.line_no, 'field', 'price', 'old', v_line.unit_price_snapshot, 'new', private.so_v2_num(v_entry, 'unit_price', 'Price'));
        end if;
        if private.so_v2_num(v_entry, 'discount_percent', 'Discount') is distinct from v_line.discount_percent then
          v_changes := v_changes || jsonb_build_object('line_no', v_line.line_no, 'field', 'discount %', 'old', v_line.discount_percent, 'new', private.so_v2_num(v_entry, 'discount_percent', 'Discount'));
        end if;
        update public.sales_order_lines set
          quantity_ordered = v_qty + quantity_cancelled,
          unit_price_snapshot = coalesce(private.so_v2_num(v_entry, 'unit_price', 'Price'), unit_price_snapshot),
          description = nullif(btrim(coalesce(v_entry ->> 'description', '')), ''),
          discount_percent = private.so_v2_num(v_entry, 'discount_percent', 'Discount'),
          discount_amount = case when private.so_v2_num(v_entry, 'discount_percent', 'Discount') is null then coalesce(private.so_v2_num(v_entry, 'discount_amount', 'Discount'), 0) else 0 end,
          gst_rate = coalesce(private.so_v2_num(v_entry, 'gst_rate', 'GST'), gst_rate, v_product.gst_rate),
          requested_delivery_date = case when v_h ? 'requested_delivery_date' then private.so_header_date(v_h, 'requested_delivery_date') else requested_delivery_date end
        where id = v_line.id;
      else
        insert into public.sales_order_lines (company_id, sales_order_id, line_no, product_id, sku_snapshot, product_name_snapshot, quantity_ordered, unit,
          unit_price_snapshot, currency, requested_delivery_date, description, discount_percent, discount_amount, gst_rate)
        values (v_company, v_so.id, (select coalesce(max(line_no), 0) + 1 from public.sales_order_lines where sales_order_id = v_so.id), v_product.id,
          v_product.sku, v_product.product_name, v_qty, v_product.base_unit, coalesce(private.so_v2_num(v_entry, 'unit_price', 'Price'), v_product.selling_price),
          v_so.currency, v_so.requested_delivery_date, nullif(btrim(coalesce(v_entry ->> 'description', '')), ''),
          private.so_v2_num(v_entry, 'discount_percent', 'Discount'),
          case when private.so_v2_num(v_entry, 'discount_percent', 'Discount') is null then coalesce(private.so_v2_num(v_entry, 'discount_amount', 'Discount'), 0) else 0 end,
          coalesce(private.so_v2_num(v_entry, 'gst_rate', 'GST'), v_product.gst_rate))
        returning * into v_line;
        v_kept := v_kept || v_line.id;
        v_changes := v_changes || jsonb_build_object('line_no', v_line.line_no, 'field', 'added', 'old', null, 'new', v_product.sku || ' x ' || v_qty);
      end if;
    end loop;

    -- Lines left out: their remaining quantity is cancelled (history is kept).
    for v_line in select * from public.sales_order_lines where sales_order_id = v_so.id and not (id = any(v_kept))
                    and quantity_ordered - quantity_cancelled - quantity_dispatched > 0 for update loop
      if private.so_line_planned(v_line.id) > 0 then
        raise exception 'Line % (%) is on an open pick list and cannot be removed.', v_line.line_no, v_line.sku_snapshot using errcode = 'P0001';
      end if;
      for v_res in select * from public.stock_reservations where reference_id = v_line.id and reference_type in ('SALES_ORDER_LINE', 'SALES_ORDER_MATERIAL')
                     and reservation_status in ('ACTIVE', 'PARTIALLY_FULFILLED') for update loop
        perform private.release_reservation_remaining(v_res, 'RELEASED');
      end loop;
      update public.sales_order_lines set quantity_cancelled = quantity_ordered - quantity_dispatched where id = v_line.id;
      v_changes := v_changes || jsonb_build_object('line_no', v_line.line_no, 'field', 'removed', 'old', v_line.sku_snapshot, 'new', null);
    end loop;
  end if;

  if v_expiry is not null and v_expiry < v_so.order_date then
    raise exception 'The expiry date cannot be before the order date.' using errcode = 'P0001';
  end if;
  update public.sales_orders set
    customer_gstin_snapshot = coalesce(nullif(upper(btrim(coalesce(v_h ->> 'customer_gstin', ''))), ''),
                                       case when p_so_id is null or v_h ? 'customer_id' then (select gstin from public.customers where id = customer_id) end, customer_gstin_snapshot),
    payment_terms = case when v_h ? 'payment_terms' or p_so_id is null then private.so_header_value(v_h, 'payment_terms', 200) else payment_terms end,
    delivery_instructions = case when v_h ? 'delivery_instructions' or p_so_id is null then private.so_header_value(v_h, 'delivery_instructions', 1000) else delivery_instructions end,
    freight_amount = case when v_h ? 'freight_amount' or p_so_id is null then v_fr else freight_amount end,
    other_charges_amount = case when v_h ? 'other_charges_amount' or p_so_id is null then v_oc else other_charges_amount end,
    charges_gst_rate = case when v_h ? 'charges_gst_rate' or p_so_id is null then v_cr else charges_gst_rate end,
    expiry_date = case when v_h ? 'expiry_date' then v_expiry else expiry_date end,
    expiry_review_reason = case when v_h ? 'expiry_date' and v_expiry is distinct from expiry_date then null else expiry_review_reason end,
    expiry_review_at = case when v_h ? 'expiry_date' and v_expiry is distinct from expiry_date then null else expiry_review_at end
  where id = v_so.id;
  perform private.so_v2_price(v_so.id);

  if p_so_id is not null then
    select * into v_so from public.sales_orders where id = v_so.id;
    if v_old.customer_id is distinct from v_so.customer_id then
      v_changes := v_changes || jsonb_build_object('field', 'customer', 'old', v_old.customer_name_snapshot, 'new', v_so.customer_name_snapshot);
    end if;
    if v_old.requested_delivery_date is distinct from v_so.requested_delivery_date then
      v_changes := v_changes || jsonb_build_object('field', 'expected delivery date', 'old', v_old.requested_delivery_date, 'new', v_so.requested_delivery_date);
    end if;
    if v_old.expiry_date is distinct from v_so.expiry_date then
      v_changes := v_changes || jsonb_build_object('field', 'expiry date', 'old', v_old.expiry_date, 'new', v_so.expiry_date);
    end if;
    if v_old.grand_total is distinct from v_so.grand_total then
      v_changes := v_changes || jsonb_build_object('field', 'grand total', 'old', v_old.grand_total, 'new', v_so.grand_total);
    end if;
    perform private.log_so_event(v_company, v_so.id, null, null, null, 'EDITED', v_old.order_status, v_so.order_status, v_reason,
      jsonb_build_object('changes', v_changes));
    if v_so.order_status in ('DRAFT', 'PENDING_CONFIRMATION') and not v_draft then
      perform private.so_confirm(v_so.id, null);
    end if;
  end if;

  v_plan := private.so_v2_reserve(v_company, v_so.id);
  v_summary := private.so_v2_summary(v_so.id);
  v_result := v_summary || jsonb_build_object('reservations', v_plan, 'warnings', private.so_v2_warnings(v_summary), 'changes', v_changes);
  if p_idempotency_key is not null then
    return private.idempotency_finish(v_company, p_idempotency_key, v_result);
  end if;
  return v_result;
end;
$$;

-- -----------------------------------------------------------------------------
-- 4. Expiry rules
-- -----------------------------------------------------------------------------
-- Today in India (the expiry date is a calendar day in Asia/Kolkata).
create or replace function private.so_expiry_today(p_now timestamptz default now())
returns date
language sql
stable
set search_path = ''
as $$
  select (p_now at time zone 'Asia/Kolkata')::date;
$$;
revoke all on function private.so_expiry_today(timestamptz) from public, anon, authenticated;

-- Why an expired order must not be cancelled automatically (empty = it can be).
create or replace function private.so_expiry_blockers(p_so uuid)
returns text[]
language sql
stable
security definer
set search_path = ''
as $$
  select array_remove(array[
    (select 'Picking / packing in progress (' || string_agg(f.fulfilment_number, ', ' order by f.fulfilment_number)
       || '): finish the dispatch or cancel the pick list, then cancel or extend the order.'
     from public.fulfilments f
     where f.sales_order_id = p_so and f.fulfilment_status in ('PENDING', 'PICKING', 'PICKED', 'PACKING', 'PACKED', 'READY_FOR_DISPATCH')
     having count(*) > 0),
    (select 'Invoiced but not dispatched (' || string_agg(x.sku || ': ' || trim_scale(x.invoiced - x.dispatched), ', ' order by x.line_no)
       || '): invoices, GST and accounting are never reversed automatically; review the order.'
     from (select l.line_no, l.sku_snapshot as sku, l.quantity_dispatched as dispatched,
             (select coalesce(sum(il.quantity), 0) from public.sales_invoice_lines il join public.sales_invoices i on i.id = il.invoice_id
              where il.sales_order_line_id = l.id and il.line_type = 'PRODUCT' and i.status in ('DRAFT', 'PENDING_APPROVAL', 'ISSUED')) as invoiced
           from public.sales_order_lines l where l.sales_order_id = p_so) x
     where x.invoiced > x.dispatched
     having count(*) > 0)
  ], null);
$$;
revoke all on function private.so_expiry_blockers(uuid) from public, anon, authenticated;

-- Outstanding (ordered - cancelled - dispatched) quantity of an order.
create or replace function private.so_outstanding(p_so uuid)
returns numeric
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(sum(greatest(quantity_ordered - quantity_cancelled - quantity_dispatched, 0)), 0) from public.sales_order_lines where sales_order_id = p_so;
$$;
revoke all on function private.so_outstanding(uuid) from public, anon, authenticated;

-- In-app notification to the order's creator and the users who can edit sales orders (no email / SMS / WhatsApp).
create or replace function private.so_expiry_notify(p_so public.sales_orders, p_type text, p_title text, p_message text, p_severity text, p_step text)
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_dedup text := format('so-expiry:%s:%s:%s', p_so.id, coalesce(p_so.expiry_date::text, '-'), p_step);
  v_link  text := '/sales/orders/' || p_so.id;
  v_n     int := 0;
begin
  if p_so.created_by is not null and private.notify(p_so.company_id, p_so.created_by, p_type, p_title, p_message, p_severity, 'SALES_ORDER', p_so.id::text, v_link, v_dedup) then
    v_n := 1;
  end if;
  return v_n + private.notify_permission(p_so.company_id, 'sales_orders.update', p_type, p_title, p_message, p_severity, 'SALES_ORDER', p_so.id::text, v_link, v_dedup, p_so.created_by);
end;
$$;
revoke all on function private.so_expiry_notify(public.sales_orders, text, text, text, text, text) from public, anon, authenticated;

-- Scheduler runs (kept 30 days), for the Order Cancellation screen.
create table if not exists private.so_expiry_runs (
  id          bigint generated always as identity primary key,
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  reminders   int not null default 0,
  cancelled   int not null default 0,
  review      int not null default 0,
  failed      int not null default 0,
  skipped     int not null default 0
);
create index if not exists so_expiry_runs_started_idx on private.so_expiry_runs (started_at desc);
revoke all on table private.so_expiry_runs from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 5. The scheduled process
-- -----------------------------------------------------------------------------
create or replace function private.so_expiry_process(p_now timestamptz default now(), p_limit int default 500)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_today     date := private.so_expiry_today(p_now);
  v_run       bigint;
  r           record;
  v_so        public.sales_orders;
  v_id        uuid;
  v_company   uuid;
  v_step      text;
  v_blockers  text[];
  v_reason    text;
  v_lines     jsonb;
  v_line_n    int;
  v_mat       numeric;
  v_res       jsonb;
  v_prod      text;
  v_err       text;
  v_reminders int := 0;
  v_cancelled int := 0;
  v_review    int := 0;
  v_failed    int := 0;
  v_skipped   int := 0;
  c_reason    constant text := 'Sales Order Expired – Automatically Cancelled by System';
begin
  insert into private.so_expiry_runs (started_at) values (p_now) returning id into v_run;
  delete from private.so_expiry_runs where started_at < p_now - interval '30 days';

  -- Reminders: 7, 3 and 1 day(s) before expiry (each step once per order and expiry date).
  for v_so in
    select so.* from public.sales_orders so
    where so.expiry_date between v_today and v_today + 7 and so.order_status not in ('CANCELLED', 'FULFILLED')
      and private.so_outstanding(so.id) > 0
  loop
    v_step := case when v_so.expiry_date - v_today <= 1 then 'D1' when v_so.expiry_date - v_today <= 3 then 'D3' else 'D7' end;
    v_reminders := v_reminders + private.so_expiry_notify(v_so, 'SALES_ORDER_EXPIRING',
      format('%s expires %s', v_so.sales_order_number,
        case v_so.expiry_date - v_today when 0 then 'today' when 1 then 'tomorrow' else 'in ' || (v_so.expiry_date - v_today) || ' days' end),
      format('Sales order %s (%s) is valid until %s. Its outstanding quantity will be cancelled automatically after that day unless the expiry date is extended.',
        v_so.sales_order_number, v_so.customer_name_snapshot, to_char(v_so.expiry_date, 'DD Mon YYYY')),
      case when v_step = 'D1' then 'HIGH' else 'MEDIUM' end, v_step);
  end loop;

  -- Expired orders (expiry date before today in India).
  for v_id in
    select so.id from public.sales_orders so
    where so.expiry_date < v_today and so.order_status not in ('CANCELLED', 'FULFILLED')
      and private.so_outstanding(so.id) > 0
    order by so.expiry_date, so.created_at
    limit greatest(coalesce(p_limit, 500), 1)
  loop
    begin
      -- Locked by a dispatch / invoice / manual cancellation in progress: retried on the next run.
      select * into v_so from public.sales_orders where id = v_id for update skip locked;
      if not found then
        v_skipped := v_skipped + 1;
        continue;
      end if;
      -- Final eligibility, after the lock.
      if v_so.expiry_date is null or v_so.expiry_date >= v_today or v_so.order_status in ('CANCELLED', 'FULFILLED') or private.so_outstanding(v_so.id) <= 0 then
        continue;
      end if;
      v_blockers := private.so_expiry_blockers(v_so.id);
      if cardinality(v_blockers) > 0 then
        v_reason := left(array_to_string(v_blockers, ' '), 1000);
        if v_so.expiry_review_reason is distinct from v_reason then
          update public.sales_orders set expiry_review_reason = v_reason, expiry_review_at = coalesce(expiry_review_at, p_now), expiry_last_error = null where id = v_so.id;
          perform private.log_so_event(v_so.company_id, v_so.id, null, null, null, 'EXPIRY_REVIEW', v_so.order_status, v_so.order_status, v_reason,
            jsonb_build_object('source', 'AUTO_EXPIRY', 'actor', 'SYSTEM', 'expiry_date', v_so.expiry_date, 'executed_at', p_now, 'result', 'REQUIRES_REVIEW',
              'outstanding_quantity', private.so_outstanding(v_so.id)));
          perform private.so_expiry_notify(v_so, 'SALES_ORDER_EXPIRY_REVIEW', format('%s expired: review needed', v_so.sales_order_number),
            format('Sales order %s (%s) expired on %s but was not cancelled automatically. %s', v_so.sales_order_number, v_so.customer_name_snapshot,
              to_char(v_so.expiry_date, 'DD Mon YYYY'), v_reason), 'HIGH', 'REVIEW');
        end if;
        v_review := v_review + 1;
      else
        select count(*), jsonb_agg(x order by (x ->> 'line_no')::int) filter (where (x ->> 'line_no')::int <= 40) into v_line_n, v_lines
        from (select jsonb_build_object('line_no', l.line_no, 'sku', l.sku_snapshot, 'unit', l.unit, 'ordered', l.quantity_ordered,
                'dispatched', l.quantity_dispatched, 'previously_cancelled', l.quantity_cancelled,
                'cancelled_now', greatest(l.quantity_ordered - l.quantity_cancelled - l.quantity_dispatched, 0),
                'reserved_released', private.so_line_open_reserved(l.id)) as x
              from public.sales_order_lines l where l.sales_order_id = v_so.id) y;
        v_mat := private.so_v2_release_materials(v_so.id);
        v_res := private.so_cancel_apply(v_so.company_id, v_so.id, c_reason, 'AUTO_EXPIRY', jsonb_build_object(
          'actor', 'SYSTEM', 'expiry_date', v_so.expiry_date, 'executed_at', p_now, 'result', 'SUCCESS', 'customer_name', v_so.customer_name_snapshot,
          'order_date', v_so.order_date, 'line_count', v_line_n, 'lines', coalesce(v_lines, '[]'::jsonb), 'materials_released', v_mat,
          'cancelled_quantity', private.so_outstanding(v_so.id)));
        select string_agg(production_order_number, ', ' order by production_order_number) into v_prod
        from public.production_orders where sales_order_id = v_so.id and status not in ('COMPLETED', 'CANCELLED');
        perform private.so_expiry_notify(v_so, 'SALES_ORDER_AUTO_CANCELLED', format('%s cancelled: expired', v_so.sales_order_number),
          format('Sales order %s (%s) expired on %s. Its outstanding quantity was cancelled automatically and its reservations released; dispatched quantities, invoices and accounting are unchanged.%s',
            v_so.sales_order_number, v_so.customer_name_snapshot, to_char(v_so.expiry_date, 'DD Mon YYYY'),
            case when v_prod is null then '' else format(' Production order(s) %s are still open: cancel them if they are no longer needed.', v_prod) end),
          'MEDIUM', 'CANCELLED');
        v_cancelled := v_cancelled + 1;
      end if;
    exception when others then
      -- Everything this order did in the sub-transaction is rolled back; recorded and retried on the next run.
      get stacked diagnostics v_err = message_text;
      select company_id into v_company from public.sales_orders where id = v_id;
      update public.sales_orders set expiry_last_error = left(v_err, 1000) where id = v_id;
      perform private.write_audit_log(v_company, 'sales_order.expiry_cancel_failed', 'sales_order', v_id::text,
        jsonb_build_object('source', 'AUTO_EXPIRY', 'actor', 'SYSTEM', 'executed_at', p_now, 'result', 'FAILED', 'error', left(v_err, 1000)));
      v_failed := v_failed + 1;
    end;
  end loop;

  update private.so_expiry_runs set finished_at = clock_timestamp(), reminders = v_reminders, cancelled = v_cancelled, review = v_review,
    failed = v_failed, skipped = v_skipped where id = v_run;
  return jsonb_build_object('today', v_today, 'reminders', v_reminders, 'cancelled', v_cancelled, 'review', v_review, 'failed', v_failed, 'skipped', v_skipped);
end;
$$;
revoke all on function private.so_expiry_process(timestamptz, int) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 6. No dispatch against an expired order (backend; every dispatch path)
-- -----------------------------------------------------------------------------
create or replace function private.so_expiry_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_so public.sales_orders;
begin
  if tg_table_name = 'sales_order_lines' then
    if new.quantity_dispatched <= old.quantity_dispatched then
      return new;
    end if;
  end if;
  select * into v_so from public.sales_orders where id = new.sales_order_id;
  if v_so.expiry_date is not null and v_so.expiry_date < private.so_expiry_today() and v_so.order_status not in ('CANCELLED', 'FULFILLED') then
    raise exception 'Sales order % expired on %: nothing more can be picked or dispatched. Extend the expiry date first; otherwise the outstanding quantity is cancelled automatically.',
      v_so.sales_order_number, to_char(v_so.expiry_date, 'DD Mon YYYY') using errcode = 'P0001';
  end if;
  return new;
end;
$$;
revoke all on function private.so_expiry_guard() from public, anon, authenticated;
drop trigger if exists sales_order_lines_expiry_guard on public.sales_order_lines;
create trigger sales_order_lines_expiry_guard before update of quantity_dispatched on public.sales_order_lines
  for each row execute function private.so_expiry_guard();
drop trigger if exists fulfilments_expiry_guard on public.fulfilments;
create trigger fulfilments_expiry_guard before insert on public.fulfilments
  for each row execute function private.so_expiry_guard();

-- -----------------------------------------------------------------------------
-- 7. Order Cancellation screen: expired orders and the scheduler
-- -----------------------------------------------------------------------------
create or replace function public.sales_order_expiry_overview()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid := private.require_permission('sales_orders.read');
  v_today   date := private.so_expiry_today();
  v_job     jsonb;
begin
  if to_regclass('cron.job') is not null then
    execute $q$select jsonb_build_object('schedule', schedule, 'active', active) from cron.job where jobname = 'alton-sales-order-expiry' limit 1$q$ into v_job;
  end if;
  return jsonb_build_object(
    'today', v_today,
    'scheduler', jsonb_build_object('available', to_regclass('cron.job') is not null, 'scheduled', v_job is not null, 'job', v_job,
      'last_run', (select jsonb_build_object('started_at', started_at, 'finished_at', finished_at, 'cancelled', cancelled, 'review', review, 'failed', failed)
                   from private.so_expiry_runs order by started_at desc limit 1)),
    'orders', coalesce((select jsonb_agg(jsonb_build_object('id', so.id, 'sales_order_number', so.sales_order_number, 'customer_name', so.customer_name_snapshot,
        'order_date', so.order_date, 'expiry_date', so.expiry_date, 'order_status', so.order_status, 'cancelled_at', so.cancelled_at,
        'review_reason', so.expiry_review_reason, 'last_error', so.expiry_last_error,
        'kind', case when so.cancellation_source = 'AUTO_EXPIRY' then 'AUTO_CANCELLED' when so.expiry_review_reason is not null then 'REVIEW' else 'PENDING' end,
        'outstanding', private.so_outstanding(so.id),
        'cancelled_quantity', (select coalesce(sum(quantity_cancelled), 0) from public.sales_order_lines where sales_order_id = so.id))
      order by so.expiry_date desc, so.sales_order_number)
      from (select * from public.sales_orders so
            where so.company_id = v_company and so.expiry_date < v_today
              and ((so.order_status not in ('CANCELLED', 'FULFILLED') and private.so_outstanding(so.id) > 0)
                   or (so.cancellation_source = 'AUTO_EXPIRY' and so.cancelled_at > now() - interval '90 days'))
            order by so.expiry_date desc limit 300) so), '[]'::jsonb));
end;
$$;
revoke all on function public.sales_order_expiry_overview() from public, anon;
grant execute on function public.sales_order_expiry_overview() to authenticated;

-- -----------------------------------------------------------------------------
-- 8. Schedule: every 15 minutes (pg_cron; skipped where pg_cron is not installed, e.g. local test databases)
-- -----------------------------------------------------------------------------
do $$
begin
  if to_regclass('cron.job') is not null then
    if exists (select 1 from cron.job where jobname = 'alton-sales-order-expiry') then
      perform cron.unschedule('alton-sales-order-expiry');
    end if;
    perform cron.schedule('alton-sales-order-expiry', '*/15 * * * *', 'select private.so_expiry_process()');
  end if;
end;
$$;
