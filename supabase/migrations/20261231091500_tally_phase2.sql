-- Independent Phase 2 storage. Phase 1 snapshots and their RPCs remain available.
insert into public.permissions (resource, action, description) values
  ('tally_financial', 'read', 'Read Tally financial reports and voucher data'),
  ('tally_banking', 'read', 'Read Tally bank and cash data'),
  ('tally_tax', 'read', 'Read Tally GST and TDS data'),
  ('tally_inventory', 'read', 'Read Tally inventory and godowns'),
  ('tally', 'export', 'Export complete filtered Tally results'),
  ('tally_sync', 'manage', 'Review Tally sync status and request reconciliation')
on conflict (code) do nothing;

insert into public.role_permissions (role_id, permission_id)
select r.id, p.id from public.roles r cross join public.permissions p
where (r.code = 'SUPER_ADMIN' and p.resource in ('tally', 'tally_financial', 'tally_banking', 'tally_tax', 'tally_inventory', 'tally_sync'))
   or (r.code = 'ACCOUNTS_MANAGER' and p.code in ('tally_financial.read', 'tally_inventory.read'))
on conflict do nothing;

create table private.tally_v2_scopes (
  company_id uuid not null references private.tally_sources (company_id),
  scope text not null,
  revision bigint not null default 0,
  checkpoint bigint not null default 0,
  recovery boolean not null default false,
  qualification jsonb,
  last_audit jsonb,
  updated_at timestamptz,
  primary key (company_id, scope)
);

create table private.tally_v2_coverage (
  company_id uuid not null references private.tally_sources (company_id),
  month date not null check (extract(day from month) = 1),
  reconciled boolean not null,
  totals jsonb not null,
  digest text,
  checked_at timestamptz not null default now(),
  primary key (company_id, month)
);

create table private.tally_v2_records (
  company_id uuid not null references private.tally_sources (company_id),
  scope text not null,
  source_id text not null,
  kind text not null,
  record_date date,
  name text not null,
  category text,
  master_id bigint,
  alter_id bigint,
  details jsonb not null,
  primary key (company_id, scope, source_id)
);
create unique index tally_v2_voucher_master on private.tally_v2_records (company_id, master_id) where scope = 'vouchers';
create index tally_v2_record_browse on private.tally_v2_records (company_id, scope, kind, record_date desc, source_id);

create table private.tally_v2_transfers (
  company_id uuid not null references private.tally_sources (company_id),
  id uuid not null,
  scope text not null,
  manifest jsonb not null,
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  primary key (company_id, id)
);
create table private.tally_v2_parts (
  company_id uuid not null,
  transfer_id uuid not null,
  number integer not null check (number between 1 and 100000),
  rows jsonb not null,
  primary key (company_id, transfer_id, number),
  foreign key (company_id, transfer_id) references private.tally_v2_transfers on delete cascade
);
create table private.tally_v2_requests (
  company_id uuid not null references private.tally_sources (company_id),
  nonce uuid not null,
  received_at timestamptz not null default clock_timestamp(),
  primary key (company_id, nonce)
);
create index tally_v2_request_expiry on private.tally_v2_requests (company_id, received_at);

alter table private.tally_v2_scopes enable row level security;
alter table private.tally_v2_coverage enable row level security;
alter table private.tally_v2_records enable row level security;
alter table private.tally_v2_transfers enable row level security;
alter table private.tally_v2_parts enable row level security;
alter table private.tally_v2_requests enable row level security;
revoke all on private.tally_v2_scopes, private.tally_v2_coverage, private.tally_v2_records,
  private.tally_v2_transfers, private.tally_v2_parts, private.tally_v2_requests
  from public, anon, authenticated, service_role;

create function private.tally_v2_report_permission(report text)
returns text language sql immutable set search_path = '' as $$
  select case report
    when 'cash_flow' then 'tally_banking.read'
    when 'stock_summary' then 'tally_inventory.read'
    else 'tally_financial.read'
  end
$$;

create function public.tally_v2_transfer(p_guid uuid, p_nonce uuid, p_timestamp bigint, p_request jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  company uuid;
  books_start date;
  operation text := p_request ->> 'action';
  scope_name text := p_request ->> 'scope';
  transfer_id uuid := (p_request ->> 'transfer')::uuid;
  manifest jsonb := p_request -> 'manifest';
  batch jsonb := p_request -> 'rows';
  part_no integer := (p_request ->> 'number')::integer;
  transfer private.tally_v2_transfers;
  state private.tally_v2_scopes;
  mode text;
  month_date date;
  month_end date;
  upper_id bigint;
  expected_parts integer;
  row_count integer;
  payload jsonb;
  computed jsonb;
  evidence jsonb;
  allowed_kinds text[];
  revision_delta integer := 1;
  identity_digest text;
begin
  if p_nonce is null or p_timestamp is null or abs(extract(epoch from clock_timestamp()) - p_timestamp) > 300 then
    raise exception 'Expired Tally request' using errcode = '22023';
  end if;
  select s.company_id, s.books_start into company, books_start
  from private.tally_sources s join public.companies c on c.id = s.company_id and c.is_active
  where s.source_guid = p_guid for update of s;
  if not found then raise exception 'Tally source unavailable' using errcode = '42501'; end if;

  delete from private.tally_v2_requests where company_id = company and received_at < clock_timestamp() - interval '11 minutes';
  if (select count(*) from private.tally_v2_requests where company_id = company
        and received_at >= clock_timestamp() - interval '1 minute') >= 240 then
    return jsonb_build_object('status', 'rate_limited');
  end if;
  insert into private.tally_v2_requests (company_id, nonce) values (company, p_nonce) on conflict do nothing;
  if not found then return jsonb_build_object('status', 'replay'); end if;

  -- Hold the admission receipt even when the authenticated transfer is rejected.
  begin
  if scope_name is null or scope_name !~ '^(vouchers|masters|stock|report:(profit_loss|balance_sheet|trial_balance|stock_summary|bills_receivable|bills_payable|sales_register|purchase_register|cash_flow):[0-9]{4}-[0-9]{2}-[0-9]{2}:[0-9]{4}-[0-9]{2}-[0-9]{2})$' then
    raise exception 'Invalid Tally scope' using errcode = '22023';
  end if;
  insert into private.tally_v2_scopes (company_id, scope) values (company, scope_name) on conflict do nothing;
  select * into state from private.tally_v2_scopes s where s.company_id = company and s.scope = scope_name;
  if scope_name = 'vouchers' and operation in ('state', 'audit') then
        select encode(sha256(convert_to(coalesce(string_agg(
          r.source_id || chr(9) || r.master_id::text || chr(9) || r.alter_id::text || chr(9) || r.record_date::text,
          chr(10) order by r.source_id collate "C"), ''), 'UTF8')), 'hex') into identity_digest
        from private.tally_v2_records r where r.company_id = company and r.scope = scope_name;
  end if;
  if operation = 'state' then
    return jsonb_build_object('status', 'ready', 'revision', state.revision::text, 'checkpoint', state.checkpoint::text,
      'recovery', state.recovery, 'identity_digest', identity_digest, 'last_audit', state.last_audit,
      'coverage', case when scope_name = 'vouchers' then (
        select coalesce(jsonb_object_agg(c.month::text, jsonb_build_object('reconciled', c.reconciled,
          'totals', c.totals, 'digest', c.digest)), '{}'::jsonb)
        from private.tally_v2_coverage c where c.company_id = company
      ) end);
  end if;
  if operation = 'audit' and scope_name = 'vouchers' then
    if (p_request ->> 'digest') is null or (p_request ->> 'digest') !~ '^[a-f0-9]{64}$' then
      raise exception 'Invalid Tally identity digest' using errcode = '22023';
    end if;
    if (p_request ->> 'revision')::bigint is distinct from state.revision then
      return jsonb_build_object('status', 'stale');
    end if;
    revision_delta := 0;
    if identity_digest <> (p_request ->> 'digest') then
      update private.tally_v2_coverage set reconciled = false, digest = null where company_id = company and reconciled;
      if found then revision_delta := 1; end if;
    end if;
    update private.tally_v2_scopes set revision = revision + revision_delta,
      last_audit = jsonb_build_object('at', clock_timestamp(), 'matched', identity_digest = (p_request ->> 'digest'))
    where company_id = company and scope = scope_name;
    return jsonb_build_object('status', 'audited');
  end if;
  if operation = 'recovery' and scope_name = 'vouchers' then
    if (p_request ->> 'revision')::bigint is distinct from state.revision then
      return jsonb_build_object('status', 'stale');
    end if;
    update private.tally_v2_scopes set recovery = true, revision = revision + 1, updated_at = now()
    where company_id = company and scope = scope_name;
    update private.tally_v2_coverage set reconciled = false where company_id = company;
    return jsonb_build_object('status', 'recovery');
  end if;
  if transfer_id is null or operation is null or operation not in ('begin', 'part', 'commit') then
    raise exception 'Invalid Tally transfer' using errcode = '22023';
  end if;

  select * into transfer from private.tally_v2_transfers t where t.company_id = company and t.id = transfer_id;
  if transfer.id is not null and transfer.scope <> scope_name then
    raise exception 'Tally transfer scope changed' using errcode = '55000';
  end if;
  if operation = 'begin' then
    if jsonb_typeof(manifest) is distinct from 'object' or (manifest ->> 'revision') !~ '^[0-9]{1,18}$' then
      raise exception 'Invalid Tally manifest' using errcode = '22023';
    end if;
    if transfer.id is not null and transfer.manifest is distinct from manifest then
      raise exception 'Tally manifest changed' using errcode = '55000';
    end if;
    if transfer.completed_at is not null then return jsonb_build_object('status', 'complete'); end if;
    if (manifest ->> 'revision')::bigint is distinct from state.revision then
      return jsonb_build_object('status', 'stale');
    end if;
    delete from private.tally_v2_transfers where company_id = company and created_at < now() - interval '30 days';
    delete from private.tally_v2_transfers t where t.company_id = company and t.scope = scope_name
      and t.completed_at is null and (t.manifest ->> 'revision')::bigint <> state.revision;
    insert into private.tally_v2_transfers (company_id, id, scope, manifest)
      values (company, transfer_id, scope_name, manifest) on conflict do nothing;
    return jsonb_build_object('status', 'staged');
  end if;
  if transfer.id is null then return jsonb_build_object('status', 'missing'); end if;
  if transfer.completed_at is not null then return jsonb_build_object('status', 'complete'); end if;
  manifest := transfer.manifest;
  if (manifest ->> 'revision')::bigint is distinct from state.revision then
    return jsonb_build_object('status', 'stale');
  end if;
  expected_parts := (manifest ->> 'parts')::integer;
  if expected_parts is null or expected_parts not between 0 and 2000 then
    raise exception 'Invalid Tally part count' using errcode = '22023';
  end if;
  if operation = 'part' then
    if part_no is null or part_no not between 1 and expected_parts or jsonb_typeof(batch) is distinct from 'array'
        or jsonb_array_length(batch) not between 1 and 100 or octet_length(batch::text) > 2200000 then
      raise exception 'Invalid Tally part' using errcode = '22023';
    end if;
    if not exists (select 1 from private.tally_v2_parts b where b.company_id = company and b.transfer_id = transfer.id
        and b.number = part_no) and octet_length(batch::text) + coalesce((
          select sum(octet_length(b.rows::text)) from private.tally_v2_parts b
          where b.company_id = company and b.transfer_id = transfer.id), 0) > 134217728 then
      raise exception 'Tally parts exceed transfer storage limit' using errcode = '22023';
    end if;
    insert into private.tally_v2_parts (company_id, transfer_id, number, rows)
      values (company, transfer.id, part_no, batch) on conflict do nothing;
    if not found and not exists (select 1 from private.tally_v2_parts b where b.company_id = company
        and b.transfer_id = transfer.id and b.number = part_no and b.rows = batch) then
      raise exception 'Tally part contents changed' using errcode = '55000';
    end if;
    return jsonb_build_object('status', 'staged');
  end if;

  if (select count(*) from private.tally_v2_parts b where b.company_id = company and b.transfer_id = transfer.id) <> expected_parts then
    raise exception 'Incomplete Tally transfer' using errcode = '22023';
  end if;
  if (select sum(octet_length(b.rows::text)) from private.tally_v2_parts b
    where b.company_id = company and b.transfer_id = transfer.id) > 134217728 then
    raise exception 'Tally transfer exceeds expanded storage limit' using errcode = '22023';
  end if;
  select coalesce(jsonb_agg(a.row), '[]'::jsonb), count(*) into payload, row_count
  from private.tally_v2_parts b cross join lateral jsonb_array_elements(b.rows) as a(row)
  where b.company_id = company and b.transfer_id = transfer.id;
  if row_count is distinct from (manifest ->> 'count')::integer or row_count > 250000
      or (select count(distinct a.row ->> 'source_id') from jsonb_array_elements(payload) a(row)) <> row_count then
    raise exception 'Tally count or identity mismatch' using errcode = '22023';
  end if;
  mode := manifest ->> 'mode';
  allowed_kinds := case scope_name
    when 'vouchers' then array['voucher']
    when 'masters' then array['ledger', 'group', 'voucher_type', 'cost_centre', 'cost_category']
    when 'stock' then array['stock_item', 'stock_group', 'unit', 'godown', 'stock_balance']
    else array['report']
  end;
  if exists (
    select 1 from jsonb_to_recordset(payload) as r(source_id text, kind text, name text, category text,
      record_date date, master_id bigint, alter_id bigint, details jsonb)
    where length(r.source_id) not between 1 and 200 or r.kind is null or not (r.kind = any(allowed_kinds))
      or r.name is null or length(r.name) not between 1 and 512 or length(r.category) > 512
      or jsonb_typeof(r.details) is distinct from 'object'
      or (scope_name = 'vouchers' and (r.record_date is null or r.record_date < books_start
        or coalesce(r.master_id, 0) <= 0 or coalesce(r.alter_id, -1) < 0
        or jsonb_typeof(r.details -> 'ledger_entries') is distinct from 'array'
        or jsonb_typeof(r.details -> 'inventory_entries') is distinct from 'array'))
  ) then raise exception 'Invalid Tally record' using errcode = '22023'; end if;

  if scope_name = 'vouchers' then
    upper_id := (manifest ->> 'upper')::bigint;
    if mode is null or mode not in ('incremental', 'month', 'reconcile') or upper_id is null or upper_id < 0
        or exists (select 1 from jsonb_to_recordset(payload) as r(alter_id bigint) where r.alter_id > upper_id) then
      raise exception 'Invalid Tally watermark' using errcode = '22023';
    end if;
    if mode = 'incremental' and (state.recovery or upper_id < state.checkpoint) then
      update private.tally_v2_scopes set recovery = true, revision = revision + 1, updated_at = now()
      where company_id = company and scope = scope_name;
      update private.tally_v2_coverage set reconciled = false where company_id = company;
      return jsonb_build_object('status', 'recovery');
    end if;
    if mode <> 'reconcile' and exists (
      select 1 from jsonb_to_recordset(payload) as r(source_id text, master_id bigint, alter_id bigint, details jsonb,
        record_date date, category text, name text)
      join private.tally_v2_records old on old.company_id = company and old.scope = scope_name
        and (old.source_id = r.source_id or old.master_id = r.master_id)
      where old.source_id <> r.source_id or old.master_id <> r.master_id
        or (mode = 'month' and old.alter_id > r.alter_id)
        or (old.alter_id = r.alter_id and (old.details, old.record_date, old.name, old.category)
          is distinct from (r.details, r.record_date, r.name, r.category))
    ) then
      update private.tally_v2_scopes set recovery = true, revision = revision + 1, updated_at = now()
      where company_id = company and scope = scope_name;
      update private.tally_v2_coverage set reconciled = false where company_id = company;
      return jsonb_build_object('status', 'recovery');
    end if;

    if mode = 'month' then
      month_date := (manifest ->> 'month')::date;
      month_end := (month_date + interval '1 month')::date;
      if month_date is null or month_date < books_start or extract(day from month_date) <> 1
          or exists (select 1 from jsonb_to_recordset(payload) as r(record_date date)
            where r.record_date < month_date or r.record_date >= month_end) then
        raise exception 'Invalid Tally historical period' using errcode = '22023';
      end if;
    elsif mode = 'reconcile' then
      month_date := books_start;
      month_end := ((manifest ->> 'through')::date + 1);
      if month_end is null or extract(day from month_end) <> 1 or month_end <= books_start
          or exists (select 1 from jsonb_to_recordset(payload) as r(record_date date) where r.record_date >= month_end)
          or (select coalesce(max(r.alter_id), 0) from jsonb_to_recordset(payload) as r(alter_id bigint)) <> upper_id
          or row_count = 0 then
        raise exception 'Invalid Tally reconciliation range' using errcode = '22023';
      end if;
      if exists (select 1 from private.tally_v2_records old where old.company_id = company
        and old.scope = scope_name and old.record_date >= month_end) then
        raise exception 'Tally reconciliation would omit existing dates' using errcode = '22023';
      end if;
    else
      if exists (select 1 from jsonb_to_recordset(payload) as r(alter_id bigint) where r.alter_id < state.checkpoint) then
        raise exception 'Voucher below transfer checkpoint' using errcode = '22023';
      end if;
      if upper_id > state.checkpoint and not exists (
        select 1 from jsonb_to_recordset(payload) as r(alter_id bigint) where r.alter_id = upper_id
      ) then raise exception 'Tally watermark missing from transfer' using errcode = '22023'; end if;
      if upper_id = state.checkpoint and not exists (
        select 1 from jsonb_to_recordset(payload) as r(source_id text, alter_id bigint)
        left join private.tally_v2_records old on old.company_id = company and old.scope = scope_name and old.source_id = r.source_id
        where old.source_id is null or r.alter_id > old.alter_id
      ) then revision_delta := 0; end if;
    end if;

    if mode in ('month', 'reconcile') then
      for month_date in select generate_series(month_date, month_end - 1, interval '1 month')::date loop
        select jsonb_build_object('count', count(*),
            'negative', coalesce(sum(totals.negative), 0), 'positive', coalesce(sum(totals.positive), 0),
            'unpriced', coalesce(sum(totals.unpriced), 0), 'unknown_status', count(*) filter (
              where jsonb_typeof(r.details -> 'cancelled') is distinct from 'boolean'
                 or jsonb_typeof(r.details -> 'optional') is distinct from 'boolean'))
        into computed
        from jsonb_to_recordset(payload) as r(record_date date, details jsonb)
        cross join lateral (
          select sum((entry ->> 'amount')::numeric) filter (where (entry ->> 'amount')::numeric < 0) as negative,
            sum((entry ->> 'amount')::numeric) filter (where (entry ->> 'amount')::numeric > 0) as positive,
            count(*) filter (where entry ->> 'amount' is null) as unpriced
          from jsonb_array_elements(r.details -> 'ledger_entries') entry
          where (r.details ->> 'cancelled')::boolean is false and (r.details ->> 'optional')::boolean is false
        ) totals
        where r.record_date >= month_date and r.record_date < (month_date + interval '1 month')::date;
        evidence := manifest -> 'evidence' -> month_date::text;
        if jsonb_typeof(evidence) = 'object' then
          evidence := jsonb_build_object('count', (evidence ->> 'count')::integer,
            'negative', (evidence ->> 'negative')::numeric, 'positive', (evidence ->> 'positive')::numeric,
            'unpriced', (evidence ->> 'unpriced')::integer, 'unknown_status', (evidence ->> 'unknown_status')::integer);
        end if;
        if mode = 'reconcile' and (evidence is distinct from computed or (computed ->> 'unpriced')::numeric <> 0
            or (computed ->> 'unknown_status')::numeric <> 0) then
          raise exception 'Tally reconciliation evidence mismatch' using errcode = '22023';
        end if;
        insert into private.tally_v2_coverage (company_id, month, reconciled, totals, digest)
        values (company, month_date, coalesce(evidence = computed, false) and not state.recovery
            and (computed ->> 'unpriced')::numeric = 0 and (computed ->> 'unknown_status')::numeric = 0
            and not exists (
              select 1 from private.tally_v2_records prior
              where mode = 'month' and prior.company_id = company and prior.scope = scope_name
                and prior.record_date >= month_date and prior.record_date < (month_date + interval '1 month')::date
                and not exists (select 1 from jsonb_to_recordset(payload) as item(source_id text)
                  where item.source_id = prior.source_id)
            ), computed,
          case when mode = 'month' then manifest ->> 'digest' end)
        on conflict (company_id, month) do update
          set reconciled = excluded.reconciled, totals = excluded.totals, digest = excluded.digest, checked_at = now();
      end loop;
    end if;
    if mode = 'reconcile' then
      delete from private.tally_v2_records where company_id = company and scope = scope_name;
      update private.tally_v2_coverage set reconciled = true where company_id = company and month < month_end;
    else
      -- Any altered voucher can affect its old or new month. A quiet repeat leaves coverage intact.
      update private.tally_v2_coverage c set reconciled = false, digest = null where c.company_id = company and exists (
        select 1 from jsonb_to_recordset(payload) as r(source_id text, record_date date, alter_id bigint)
        left join private.tally_v2_records old on old.company_id = company and old.scope = scope_name and old.source_id = r.source_id
        where (old.source_id is null or r.alter_id > old.alter_id)
          and (c.month = date_trunc('month', r.record_date)::date or c.month = date_trunc('month', old.record_date)::date)
          and (mode <> 'month' or c.month <> (manifest ->> 'month')::date)
      );
    end if;
  else
    if mode is distinct from 'replace' or (scope_name in ('masters', 'stock') and row_count = 0) then
      raise exception 'Invalid Tally replacement' using errcode = '22023';
    end if;
    if split_part(scope_name, ':', 1) = 'report' and (
      (split_part(scope_name, ':', 3))::date > (split_part(scope_name, ':', 4))::date
      or coalesce(manifest -> 'qualification' ->> 'status', '') not in ('verified', 'unavailable')
      or (manifest -> 'qualification' ->> 'status' = 'verified' and (
        manifest -> 'qualification' ->> 'observed_from' is distinct from split_part(scope_name, ':', 3)
        or manifest -> 'qualification' ->> 'observed_to' is distinct from split_part(scope_name, ':', 4)))
      or (manifest -> 'qualification' ->> 'status' = 'unavailable' and row_count <> 0)
    ) then raise exception 'Unverified Tally report period' using errcode = '22023'; end if;
    delete from private.tally_v2_records where company_id = company and scope = scope_name;
  end if;

  insert into private.tally_v2_records as old (company_id, scope, source_id, kind, record_date,
    name, category, master_id, alter_id, details)
  select company, scope_name, r.source_id, r.kind, r.record_date, r.name, r.category, r.master_id, r.alter_id, r.details
  from jsonb_to_recordset(payload) as r(source_id text, kind text, name text, category text, record_date date,
    master_id bigint, alter_id bigint, details jsonb)
  on conflict (company_id, scope, source_id) do update set record_date = excluded.record_date,
    name = excluded.name, category = excluded.category, master_id = excluded.master_id,
    alter_id = excluded.alter_id, details = excluded.details
  where excluded.alter_id > old.alter_id;

  update private.tally_v2_scopes set revision = revision + revision_delta, updated_at = now(),
    checkpoint = case when scope_name = 'vouchers' and mode in ('incremental', 'reconcile') then upper_id else checkpoint end,
    recovery = recovery and mode <> 'reconcile', qualification = manifest -> 'qualification',
    last_audit = case when mode = 'reconcile' then jsonb_build_object('at', clock_timestamp(), 'matched', true) else last_audit end
  where company_id = company and scope = scope_name;
  update private.tally_v2_transfers set completed_at = now() where company_id = company and id = transfer.id;
  delete from private.tally_v2_parts b where b.company_id = company and b.transfer_id = transfer.id;
  return jsonb_build_object('status', 'complete', 'count', row_count);
  exception
    when data_exception or integrity_constraint_violation then
      return jsonb_build_object('status', 'invalid_transfer');
    when object_not_in_prerequisite_state then
      return jsonb_build_object('status', 'transfer_conflict');
  end;
end;
$$;
revoke all on function public.tally_v2_transfer(uuid, uuid, bigint, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.tally_v2_transfer(uuid, uuid, bigint, jsonb) to service_role;

create function public.tally_v2_browse(p_view text, p_from date, p_to date, p_query text default '',
  p_offset integer default 0, p_revision text default null, p_export boolean default false, p_id text default null)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  company uuid := private.current_company_id();
  scope_names text[];
  report text;
  permission text;
  revision text;
  qualification jsonb;
  total integer;
  result jsonb;
  start_date date;
  period_verified boolean;
  published_at timestamptz;
begin
  if not coalesce(private.has_permission(company, 'tally.read'), false) then
    raise exception 'Tally read permission required' using errcode = '42501';
  end if;
  if p_view is null or p_offset is null or p_offset < 0 or p_from is null or p_to is null or p_from > p_to
      or not isfinite(p_from) or not isfinite(p_to) or p_to - p_from > 36600
      or coalesce(length(p_query), 0) > 120 or coalesce(length(p_id), 0) > 200 then
    raise exception 'Invalid Tally filters' using errcode = '22023';
  end if;
  if p_view in ('profit_loss', 'balance_sheet', 'trial_balance', 'stock_summary', 'bills_receivable', 'bills_payable',
      'sales_register', 'purchase_register', 'cash_flow') then
    report := p_view;
    permission := private.tally_v2_report_permission(report);
    scope_names := array[concat_ws(':', 'report', report, p_from::text, p_to::text)];
  elsif p_view in ('day_book', 'sales_purchases', 'bank_cash', 'expenses', 'tax') then
    scope_names := array['vouchers', 'masters'];
    permission := case p_view when 'bank_cash' then 'tally_banking.read' when 'tax' then 'tally_tax.read' else 'tally_financial.read' end;
  elsif p_view in ('stock', 'ledgers', 'dashboard', 'monitor') then
    scope_names := case p_view when 'stock' then array['stock'] when 'ledgers' then array['masters'] else array['vouchers'] end;
    permission := case p_view when 'stock' then 'tally_inventory.read' when 'monitor' then 'tally_sync.manage' else 'tally_financial.read' end;
  else raise exception 'Unknown Tally view' using errcode = '22023';
  end if;
  if not coalesce(private.has_permission(company, permission), false)
      or (p_export is true and not coalesce(private.has_permission(company, 'tally.export'), false)) then
    raise exception 'Tally data permission required' using errcode = '42501';
  end if;

  select s.books_start into start_date from private.tally_sources s where s.company_id = company;
  select coalesce(string_agg(s.scope || '=' || s.revision::text, ',' order by s.scope), ''),
      (array_agg(s.qualification) filter (where s.qualification is not null))[1], max(s.updated_at)
  into revision, qualification, published_at
  from private.tally_v2_scopes s where s.company_id = company and s.scope = any(scope_names);
  if p_revision is not null and p_revision <> revision then
    return jsonb_build_object('changed', true);
  end if;

  if p_view in ('dashboard', 'monitor') then
    select coalesce(jsonb_agg(jsonb_build_object('name', c.month::text, 'category',
      case when c.reconciled then 'Reconciled' else 'Unreconciled' end, 'id', c.month::text,
      'details', jsonb_build_object('vouchers', c.totals -> 'count', 'checked', c.checked_at,
        'negative_control', case when c.reconciled then c.totals ->> 'negative' end,
        'positive_control', case when c.reconciled then c.totals ->> 'positive' end)) order by c.month desc), '[]'::jsonb)
    into result from private.tally_v2_coverage c
    where c.company_id = company and c.month between date_trunc('month', p_from)::date and p_to;
    return jsonb_build_object('rows', result, 'total', jsonb_array_length(result), 'revision', revision,
      'books_start', start_date, 'status', case when length(revision) > 0 then 'available' else 'unavailable' end,
      'financial', case when p_view = 'dashboard' then (
        select jsonb_object_agg(n.report, coalesce(s.qualification ->> 'status' = 'verified', false))
        from unnest(array['profit_loss', 'balance_sheet', 'trial_balance', 'bills_receivable', 'bills_payable', 'cash_flow']) n(report)
        left join private.tally_v2_scopes s on s.company_id = company
          and s.scope = concat_ws(':', 'report', n.report, p_from::text, p_to::text)
        where private.has_permission(company, private.tally_v2_report_permission(n.report))
      ) end,
      'highlights', case when p_view = 'dashboard' then (
        select coalesce(jsonb_agg(jsonb_build_object('name', h.name, 'amount', h.amount)), '[]'::jsonb)
        from (
          select min(r.name) as name, min(coalesce(r.details ->> 'amount', r.details ->> 'main_amount')) as amount
          from private.tally_v2_records r join private.tally_v2_scopes s on s.company_id = r.company_id and s.scope = r.scope
          where r.company_id = company and s.qualification ->> 'status' = 'verified' and r.scope in (
            concat_ws(':', 'report', 'profit_loss', p_from::text, p_to::text),
            concat_ws(':', 'report', 'balance_sheet', p_from::text, p_to::text))
            and lower(r.name) in ('net profit', 'net loss', 'total assets', 'total liabilities')
          group by lower(r.name) having count(*) = 1
        ) h where h.amount is not null
      ) end,
      'scopes', (select coalesce(jsonb_agg(jsonb_build_object('scope', s.scope, 'updated_at', s.updated_at,
        'recovery', s.recovery, 'checkpoint', case when p_view = 'monitor' then s.checkpoint::text end,
        'audit', case when p_view = 'monitor' then s.last_audit end,
        'pending', case when p_view = 'monitor' then (select count(*) from private.tally_v2_transfers t
          where t.company_id = company and t.scope = s.scope and t.completed_at is null
            and (t.manifest ->> 'revision')::bigint = s.revision) end) order by s.updated_at desc nulls last), '[]'::jsonb)
        from (select * from private.tally_v2_scopes ss where ss.company_id = company
          and (p_view = 'monitor' or ss.scope = 'vouchers') order by ss.updated_at desc nulls last limit 36) s));
  end if;

  select not exists (
    select 1 from generate_series(date_trunc('month', p_from), date_trunc('month', p_to), interval '1 month') m
    where not exists (select 1 from private.tally_v2_coverage c where c.company_id = company and c.month = m::date and c.reconciled)
  ) into period_verified;

  with filtered as materialized (
    select r.source_id as id, r.name, r.category, r.record_date,
      case when report in ('bills_receivable', 'bills_payable') and r.details ->> 'due_date' ~ '^\d{4}-\d{2}-\d{2}$' then
        r.details || jsonb_build_object('ageing', case
          when (r.details ->> 'due_date')::date >= p_to then 'Current'
          when p_to - (r.details ->> 'due_date')::date <= 30 then '1–30 days'
          when p_to - (r.details ->> 'due_date')::date <= 60 then '31–60 days'
          when p_to - (r.details ->> 'due_date')::date <= 90 then '61–90 days' else '90+ days' end)
      when r.kind = 'ledger' and not private.has_permission(company, 'tally_tax.read')
        then r.details - array['gstin', 'gstregistrationtype', 'taxtype']
      when r.kind <> 'voucher' then r.details
      when p_id is not null and
         private.has_permission(company, 'tally_financial.read') and private.has_permission(company, 'tally_banking.read')
         and private.has_permission(company, 'tally_inventory.read') and private.has_permission(company, 'tally_tax.read')
        then r.details
      else jsonb_build_object('party', r.details -> 'party', 'cancelled', r.details -> 'cancelled',
        'optional', r.details -> 'optional', 'detail_available', false) || case
          when p_view not in ('bank_cash', 'expenses', 'tax') then '{}'::jsonb
          else jsonb_build_object('signed_movement', case when period_verified and
            (r.details ->> 'cancelled')::boolean is false and (r.details ->> 'optional')::boolean is false then (
              select case when count(e ->> 'amount') = count(*) then sum((e ->> 'amount')::numeric)::text end
              from jsonb_array_elements(r.details -> 'ledger_entries') e
              where exists (select 1 from private.tally_v2_records l where l.company_id = company and l.scope = 'masters'
                and l.kind = 'ledger' and l.name = e ->> 'ledger'
                and l.details ->> 'family' = case p_view when 'expenses' then 'expense' else p_view end)
            ) end)
          end || case
          when p_id is null then '{}'::jsonb
          else jsonb_build_object('ledger_entries', (
            select coalesce(jsonb_agg(
              case when p_view = 'tax' then e else jsonb_build_object('ledger', e -> 'ledger', 'amount', e -> 'amount') end
              order by entry.ordinal), '[]'::jsonb)
            from jsonb_array_elements(r.details -> 'ledger_entries') with ordinality entry(e, ordinal)
            where exists (
              select 1 from private.tally_v2_records l where l.company_id = company and l.scope = 'masters'
                and l.kind = 'ledger' and l.name = e ->> 'ledger' and
                case p_view when 'bank_cash' then l.details ->> 'family' = 'bank_cash'
                  when 'tax' then l.details ->> 'family' = 'tax'
                  else coalesce(l.details ->> 'family', '') not in ('bank_cash', 'tax') end
            )
          )) || case when p_view = 'tax' then jsonb_build_object('tax', r.details -> 'tax') else '{}'::jsonb end
          end
      end as details
    from private.tally_v2_records r
    left join lateral (
      select v.details from private.tally_v2_records v where v.company_id = company and v.scope = 'masters'
        and v.kind = 'voucher_type' and r.kind = 'voucher'
        and (v.details ->> 'guid' = r.details ->> 'voucher_type_id' or lower(v.name) = lower(r.category))
      order by (v.details ->> 'guid' = r.details ->> 'voucher_type_id') desc nulls last, v.source_id limit 1
    ) vt on true
    where r.company_id = company and r.scope = any(scope_names)
      and (p_id is null or r.source_id = p_id)
      and (coalesce(p_query, '') = '' or strpos(lower(concat_ws(' ', r.name, r.category, r.details ->> 'party')), lower(p_query)) > 0)
      and case
        when report is not null then r.kind = 'report' and qualification ->> 'status' = 'verified'
        when p_view = 'stock' then true
        when p_view = 'ledgers' then r.kind in ('ledger', 'group', 'voucher_type', 'cost_centre', 'cost_category')
          and (r.details ->> 'family' is distinct from 'bank_cash' or private.has_permission(company, 'tally_banking.read'))
          and (r.details ->> 'family' is distinct from 'tax' or private.has_permission(company, 'tally_tax.read'))
        else r.kind = 'voucher' and r.record_date between p_from and p_to and case p_view
          when 'sales_purchases' then lower(coalesce(vt.details ->> 'family', r.category)) in ('sales', 'purchase')
          when 'bank_cash' then exists (select 1 from private.tally_v2_records l
            where l.company_id = company and l.scope = 'masters' and l.kind = 'ledger' and l.details ->> 'family' = 'bank_cash'
            and exists (select 1 from jsonb_array_elements(r.details -> 'ledger_entries') e where e ->> 'ledger' = l.name))
          when 'expenses' then exists (select 1 from private.tally_v2_records l
            where l.company_id = company and l.scope = 'masters' and l.kind = 'ledger' and l.details ->> 'family' = 'expense'
            and exists (select 1 from jsonb_array_elements(r.details -> 'ledger_entries') e where e ->> 'ledger' = l.name))
          when 'tax' then coalesce(r.details -> 'tax', '{}'::jsonb) <> '{}'::jsonb or exists (
            select 1 from private.tally_v2_records l where l.company_id = company and l.scope = 'masters'
              and l.kind = 'ledger' and l.details ->> 'family' = 'tax'
              and exists (select 1 from jsonb_array_elements(r.details -> 'ledger_entries') e where e ->> 'ledger' = l.name))
          else true end
        end
  ), page as (
    select * from filtered order by record_date desc nulls last, lower(name), id
    limit case when p_export then 500 else 50 end offset p_offset
  )
  select (select count(*) from filtered), coalesce(jsonb_agg(to_jsonb(page)
      order by record_date desc nulls last, lower(name), id), '[]'::jsonb) into total, result from page;

  return jsonb_build_object('rows', result, 'total', total, 'revision', revision, 'books_start', start_date,
    'status', case when report is not null then coalesce(qualification ->> 'status', 'unavailable')
      when length(revision) = 0 then 'unavailable'
      when 'vouchers' = any(scope_names) then case when period_verified then 'verified' else 'unreconciled' end
      else 'available' end,
    'qualification', qualification, 'published_at', published_at);
end;
$$;
revoke all on function public.tally_v2_browse(text, date, date, text, integer, text, boolean, text)
  from public, anon, authenticated, service_role;
grant execute on function public.tally_v2_browse(text, date, date, text, integer, text, boolean, text) to authenticated;

create function public.tally_v2_request_recovery()
returns void language plpgsql security definer set search_path = '' as $$
declare company uuid := private.current_company_id();
begin
  if not coalesce(private.has_permission(company, 'tally.read'), false)
      or not coalesce(private.has_permission(company, 'tally_sync.manage'), false) then
    raise exception 'Tally sync permission required' using errcode = '42501';
  end if;
  perform 1 from private.tally_sources s where s.company_id = company for update;
  if not found then raise exception 'Tally source unavailable' using errcode = '55000'; end if;
  insert into private.tally_v2_scopes (company_id, scope, recovery, updated_at) values (company, 'vouchers', true, now())
  on conflict (company_id, scope) do update set recovery = true, revision = tally_v2_scopes.revision + 1, updated_at = now();
  update private.tally_v2_coverage set reconciled = false where company_id = company;
end;
$$;
revoke all on function public.tally_v2_request_recovery() from public, anon, authenticated, service_role;
grant execute on function public.tally_v2_request_recovery() to authenticated;

-- Keep the original snapshot interface while enforcing granular access at the legacy RPC.
alter function public.tally_browse(text, text, date, date, integer, text, uuid) set schema private;
revoke all on function private.tally_browse(text, text, date, date, integer, text, uuid) from authenticated;

create function public.tally_browse(
  p_kind text, p_query text default '', p_from date default null, p_to date default null,
  p_offset integer default 0, p_source_id text default null, p_snapshot uuid default null)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  company uuid := private.current_company_id();
  result jsonb;
begin
  if p_kind in ('stock_item', 'stock_group') and not private.has_permission(company, 'tally_inventory.read') then
    raise exception 'Tally inventory permission required' using errcode = '42501';
  end if;
  if p_kind in ('ledger', 'voucher') and not private.has_permission(company, 'tally_financial.read') then
    raise exception 'Tally financial permission required' using errcode = '42501';
  end if;
  result := private.tally_browse(p_kind, p_query, p_from, p_to, p_offset, p_source_id, p_snapshot);
  if not private.has_permission(company, 'tally_inventory.read') then
    result := result #- '{counts,stock_item}' #- '{counts,stock_group}';
  end if;
  if not private.has_permission(company, 'tally_financial.read') then
    result := result #- '{counts,voucher}' #- '{counts,ledger}';
  end if;
  if p_kind = 'ledger' and not (private.has_permission(company, 'tally_banking.read') and private.has_permission(company, 'tally_tax.read')) then
    if jsonb_typeof(result -> 'record') = 'object' then
      result := result #- '{record,details,opening_balance}' #- '{record,details,closing_balance}';
    end if;
    if jsonb_typeof(result -> 'rows') = 'array' then
      result := jsonb_set(result, '{rows}', (
        select coalesce(jsonb_agg(row #- '{details,opening_balance}' #- '{details,closing_balance}' order by sequence), '[]'::jsonb)
        from jsonb_array_elements(result -> 'rows') with ordinality as item(row, sequence)
      ));
    end if;
  end if;
  if p_kind = 'voucher' and p_source_id is not null and jsonb_typeof(result -> 'record') = 'object' and not (
    private.has_permission(company, 'tally_banking.read') and private.has_permission(company, 'tally_tax.read')
      and private.has_permission(company, 'tally_inventory.read')
  ) then
    result := result #- '{record,details,ledger_entries}' #- '{record,details,inventory_entries}';
  end if;
  return result;
end;
$$;
revoke all on function public.tally_browse(text, text, date, date, integer, text, uuid) from public, anon, authenticated, service_role;
grant execute on function public.tally_browse(text, text, date, date, integer, text, uuid) to authenticated;
