-- Rollback of 20261231091800_so_fulfilment_dashboard.sql (read-only function and one index; no data is affected).
drop function if exists public.sales_order_fulfilment_data(uuid[]);
drop index if exists public.production_orders_sales_order_idx;
