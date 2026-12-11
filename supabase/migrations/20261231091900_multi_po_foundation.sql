-- Durable source identity, production allocations and approved report snapshots.
-- Private tables are accessed only through company-scoped RPCs.
create table if not exists private.multi_po_orders (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id),
  customer_id uuid not null,
  po_key text not null check (length(po_key) between 1 and 100),
  sales_order_id uuid unique,
  revision integer not null default 0 check (revision >= 0),
  unique (company_id, customer_id, po_key),
  foreign key (customer_id, company_id) references public.customers(id, company_id),
  foreign key (sales_order_id, company_id) references public.sales_orders(id, company_id)
);

create table if not exists private.multi_po_lines (
  po_id uuid not null references private.multi_po_orders(id),
  source_key text not null,
  sales_order_line_id uuid not null unique references public.sales_order_lines(id),
  demand_on_hold boolean not null default false,
  primary key (po_id, source_key)
);

alter table private.multi_po_orders alter column sales_order_id drop not null;
alter table private.multi_po_lines add column if not exists demand_on_hold boolean not null default false;

create table if not exists private.multi_po_revisions (
  po_id uuid not null references private.multi_po_orders(id),
  revision integer not null check (revision > 0),
  fingerprint text not null,
  source_snapshot jsonb not null,
  changes jsonb not null,
  reason text,
  approved_by uuid,
  approved_at timestamptz not null default now(),
  primary key (po_id, revision)
);

create table if not exists private.multi_po_profiles (
  company_id uuid not null references public.companies(id),
  customer_id uuid not null,
  profile jsonb not null,
  updated_by uuid,
  updated_at timestamptz not null default now(),
  primary key (company_id, customer_id),
  foreign key (customer_id, company_id) references public.customers(id, company_id)
);

create table if not exists private.production_sales_allocations (
  company_id uuid not null references public.companies(id),
  production_order_id uuid not null,
  sales_order_line_id uuid not null,
  quantity numeric(14,3) not null check (quantity > 0),
  released numeric(14,3) not null default 0 check (released >= 0 and released <= quantity),
  credited numeric(14,3) not null default 0 check (credited >= 0 and credited + released <= quantity),
  created_by uuid,
  created_at timestamptz not null default now(),
  primary key (production_order_id, sales_order_line_id),
  foreign key (production_order_id, company_id) references public.production_orders(id, company_id),
  foreign key (sales_order_line_id, company_id) references public.sales_order_lines(id, company_id)
);
alter table private.production_sales_allocations add column if not exists completed_released numeric(14,3)
  not null default 0 check (completed_released>=0 and completed_released<=released);
create index if not exists production_sales_allocations_line_idx
  on private.production_sales_allocations (company_id, sales_order_line_id);

create table if not exists private.sales_cancellation_impacts (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id),
  sales_order_id uuid not null,
  sales_order_line_id uuid,
  source text not null,
  details jsonb not null,
  created_at timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by uuid,
  resolution text,
  foreign key (sales_order_id, company_id) references public.sales_orders(id, company_id),
  foreign key (sales_order_line_id, company_id) references public.sales_order_lines(id, company_id)
);
create index if not exists sales_cancellation_impacts_order_idx
  on private.sales_cancellation_impacts (company_id, sales_order_id, created_at desc);

create table if not exists private.production_report_classes (
  company_id uuid not null references public.companies(id),
  product_id uuid not null,
  category text not null check (category in ('MANUFACTURING', 'ASSEMBLING', 'OUTSOURCING', 'TRADING', 'UNCLASSIFIED')),
  collection text,
  updated_by uuid,
  updated_at timestamptz not null default now(),
  primary key (company_id, product_id),
  foreign key (product_id, company_id) references public.products(id, company_id)
);

create table if not exists private.production_report_revisions (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id),
  selection_key text not null,
  revision integer not null check (revision > 0),
  snapshot jsonb not null,
  created_by uuid,
  created_at timestamptz not null default now(),
  unique (company_id, selection_key, revision)
);

alter table private.multi_po_orders enable row level security;
alter table private.multi_po_lines enable row level security;
alter table private.multi_po_revisions enable row level security;
alter table private.multi_po_profiles enable row level security;
alter table private.production_sales_allocations enable row level security;
alter table private.sales_cancellation_impacts enable row level security;
alter table private.production_report_classes enable row level security;
alter table private.production_report_revisions enable row level security;
revoke all on private.multi_po_orders, private.multi_po_lines, private.multi_po_revisions,
  private.multi_po_profiles, private.production_sales_allocations, private.sales_cancellation_impacts,
  private.production_report_classes, private.production_report_revisions from public, anon, authenticated;


-- A short-lived, single-use authorization of one exact revision operation.
create table if not exists private.multi_po_cancellation_approvals (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id),
  reviewer_id uuid not null,
  import_session uuid not null,
  scope jsonb not null,
  expires_at timestamptz not null default (clock_timestamp() + interval '15 minutes')
);
alter table private.multi_po_cancellation_approvals enable row level security;
revoke all on private.multi_po_cancellation_approvals from public,anon,authenticated;
create index if not exists multi_po_cancellation_approvals_expiry_idx
  on private.multi_po_cancellation_approvals(expires_at);
