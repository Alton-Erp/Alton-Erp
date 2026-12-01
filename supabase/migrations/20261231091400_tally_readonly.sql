insert into public.permissions (resource, action, description)
values ('tally', 'read', 'View the read-only TallyPrime snapshot')
on conflict (code) do nothing;

insert into public.role_permissions (role_id, permission_id)
select r.id, p.id from public.roles r
join public.permissions p on p.code = 'tally.read'
where r.code in ('SUPER_ADMIN', 'ACCOUNTS_MANAGER')
on conflict do nothing;

create table if not exists private.tally_sources (
  company_id uuid primary key references public.companies (id),
  source_guid uuid not null unique,
  books_start date not null,
  published_run uuid
);

insert into private.tally_sources (company_id, source_guid, books_start)
select id, '7e591c08-ef40-4a21-bff2-3b1a20b26ad8', date '2025-04-01'
from public.companies where company_code = 'ALTON'
on conflict (company_id) do nothing;

create table if not exists private.tally_runs (
  id uuid primary key,
  company_id uuid not null references private.tally_sources (company_id),
  coverage_end date not null,
  started_at timestamptz not null default clock_timestamp(),
  finished_at timestamptz,
  status text not null default 'running' check (status in ('running', 'complete', 'failed')),
  counts jsonb
);

create index if not exists tally_runs_company_latest on private.tally_runs (company_id, started_at desc);

create table if not exists private.tally_batches (
  run_id uuid not null references private.tally_runs (id) on delete cascade,
  batch_no integer not null check (batch_no between 1 and 100000),
  digest text not null,
  primary key (run_id, batch_no)
);

create table if not exists private.tally_records (
  run_id uuid not null references private.tally_runs (id) on delete cascade,
  kind text not null check (kind in ('ledger', 'voucher', 'stock_item', 'stock_group')),
  source_id text not null check (length(source_id) between 1 and 128),
  name text not null check (length(name) between 1 and 512),
  category text check (length(category) <= 512),
  voucher_date date,
  details jsonb not null check (jsonb_typeof(details) = 'object'),
  primary key (run_id, kind, source_id),
  check ((kind = 'voucher') = (voucher_date is not null))
);

create index if not exists tally_records_browse on private.tally_records
  (run_id, kind, voucher_date desc nulls last, lower(name), source_id);

alter table private.tally_sources enable row level security;
alter table private.tally_runs enable row level security;
alter table private.tally_batches enable row level security;
alter table private.tally_records enable row level security;
revoke all on private.tally_sources, private.tally_runs, private.tally_batches, private.tally_records
  from public, anon, authenticated, service_role;

create or replace function public.tally_sync(p_action text, p_guid uuid, p_run uuid, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  source private.tally_sources;
  run private.tally_runs;
  v_batch_no integer;
  batch_digest text;
  old_digest text;
  expected_batches integer;
  actual_counts jsonb;
  coverage date;
begin
  select s.* into source from private.tally_sources s
  join public.companies c on c.id = s.company_id and c.is_active
  where s.source_guid = p_guid for update of s;
  if not found then
    raise exception 'Tally source unavailable' using errcode = '42501';
  end if;
  select * into run from private.tally_runs where id = p_run and company_id = source.company_id;

  if p_action = 'begin' then
    coverage := (p_payload ->> 'coverage_end')::date;
    if coverage is null or coverage < date '2027-03-31'
        or coverage > current_date + 370 or extract(month from coverage) <> 3 or extract(day from coverage) <> 31 then
      raise exception 'Invalid Tally coverage' using errcode = '22023';
    end if;
    if run.id is not null then
      if run.status = 'running' and run.coverage_end = coverage then
        return jsonb_build_object('status', run.status);
      end if;
      raise exception 'Tally run already exists' using errcode = '55000';
    end if;
    update private.tally_runs set status = 'failed', finished_at = clock_timestamp()
    where company_id = source.company_id and status = 'running' and started_at < now() - interval '2 hours';
    if exists (select 1 from private.tally_runs where company_id = source.company_id and status = 'running') then
      raise exception 'Tally sync already running' using errcode = '55000';
    end if;
    delete from private.tally_records r using private.tally_runs old_run
    where r.run_id = old_run.id and old_run.company_id = source.company_id and old_run.id is distinct from source.published_run;
    delete from private.tally_batches b using private.tally_runs old_run
    where b.run_id = old_run.id and old_run.company_id = source.company_id and old_run.id is distinct from source.published_run;
    delete from private.tally_runs
    where company_id = source.company_id and id is distinct from source.published_run and started_at < now() - interval '30 days';
    insert into private.tally_runs (id, company_id, coverage_end) values (p_run, source.company_id, coverage);
    return jsonb_build_object('status', 'running');
  end if;

  if p_action = 'finish' and run.status = 'complete' then
    return jsonb_build_object('status', 'complete', 'counts', run.counts);
  end if;
  if p_action = 'fail' and run.status = 'failed' then
    return jsonb_build_object('status', 'failed');
  end if;
  if run.status is distinct from 'running' or run.started_at < now() - interval '2 hours' then
    raise exception 'Tally run is unavailable' using errcode = '55000';
  end if;

  if p_action = 'batch' then
    v_batch_no := (p_payload ->> 'number')::integer;
    if jsonb_typeof(p_payload -> 'rows') is distinct from 'array' then
      raise exception 'Invalid Tally batch' using errcode = '22023';
    end if;
    if jsonb_array_length(p_payload -> 'rows') not between 1 and 100 then
      raise exception 'Invalid Tally batch size' using errcode = '22023';
    end if;
    batch_digest := encode(sha256(convert_to((p_payload -> 'rows')::text, 'UTF8')), 'hex');
    select b.digest into old_digest from private.tally_batches b where b.run_id = p_run and b.batch_no = v_batch_no;
    if found then
      if old_digest <> batch_digest then
        raise exception 'Tally batch contents changed' using errcode = '55000';
      end if;
      return jsonb_build_object('status', 'running');
    end if;
    if exists (
      select 1 from jsonb_to_recordset(p_payload -> 'rows') as r(voucher_date date)
      where r.voucher_date not between source.books_start and run.coverage_end
    ) then
      raise exception 'Voucher outside Tally coverage' using errcode = '22023';
    end if;
    insert into private.tally_batches values (p_run, v_batch_no, batch_digest);
    insert into private.tally_records (run_id, kind, source_id, name, category, voucher_date, details)
    select p_run, r.kind, r.source_id, r.name, r.category, r.voucher_date, r.details
    from jsonb_to_recordset(p_payload -> 'rows') as r(kind text, source_id text, name text, category text, voucher_date date, details jsonb);
    return jsonb_build_object('status', 'running');
  end if;

  if p_action = 'finish' then
    expected_batches := (p_payload ->> 'batches')::integer;
    if expected_batches is null or expected_batches < 1
        or (select count(*) from private.tally_batches b where b.run_id = p_run) <> expected_batches
        or (select max(b.batch_no) from private.tally_batches b where b.run_id = p_run) <> expected_batches then
      raise exception 'Tally batches incomplete' using errcode = '22023';
    end if;
    select jsonb_build_object(
      'ledger', count(*) filter (where kind = 'ledger'),
      'voucher', count(*) filter (where kind = 'voucher'),
      'stock_item', count(*) filter (where kind = 'stock_item'),
      'stock_group', count(*) filter (where kind = 'stock_group')
    ) into actual_counts from private.tally_records where run_id = p_run;
    if actual_counts is distinct from p_payload -> 'counts' or exists (
      select 1 from jsonb_each_text(actual_counts) as item where item.value::integer = 0
    ) then
      raise exception 'Tally collection counts incomplete' using errcode = '22023';
    end if;
    update private.tally_runs set status = 'complete', finished_at = clock_timestamp(), counts = actual_counts where id = p_run;
    update private.tally_sources set published_run = p_run where company_id = source.company_id;
    delete from private.tally_records where run_id = source.published_run;
    delete from private.tally_batches where run_id = p_run or run_id = source.published_run;
    return jsonb_build_object('status', 'complete', 'counts', actual_counts);
  end if;

  if p_action = 'fail' then
    update private.tally_runs set status = 'failed', finished_at = clock_timestamp() where id = p_run;
    delete from private.tally_records where run_id = p_run;
    delete from private.tally_batches where run_id = p_run;
    return jsonb_build_object('status', 'failed');
  end if;

  raise exception 'Invalid Tally action' using errcode = '22023';
end;
$$;

revoke all on function public.tally_sync(text, uuid, uuid, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.tally_sync(text, uuid, uuid, jsonb) to service_role;

create or replace function public.tally_browse(
  p_kind text, p_query text default '', p_from date default null, p_to date default null,
  p_offset integer default 0, p_source_id text default null, p_snapshot uuid default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  company uuid := private.current_company_id();
  source private.tally_sources;
  published private.tally_runs;
  latest private.tally_runs;
  result jsonb;
  total integer;
begin
  if not coalesce(private.has_permission(company, 'tally.read'), false) then
    raise exception 'Tally read permission required' using errcode = '42501';
  end if;
  if p_kind is null or p_kind not in ('ledger', 'voucher', 'stock_item', 'stock_group')
      or coalesce(length(p_query), 0) > 120 or p_offset is null or p_offset < 0
      or (p_from > p_to) then
    raise exception 'Invalid Tally filters' using errcode = '22023';
  end if;
  select * into source from private.tally_sources where company_id = company;
  select * into published from private.tally_runs where id = source.published_run;
  select * into latest from private.tally_runs where company_id = company order by started_at desc limit 1;

  if p_snapshot is not null and p_snapshot is distinct from published.id then
    return jsonb_build_object('changed', true);
  end if;

  if p_source_id is not null then
    select to_jsonb(r) - 'run_id' into result from private.tally_records r
    where r.run_id = published.id and r.kind = p_kind and r.source_id = p_source_id;
    return jsonb_build_object('record', result);
  end if;

  with filtered as materialized (
    select r.kind, r.source_id, r.name, r.category, r.voucher_date,
      case when r.kind = 'voucher' then jsonb_build_object(
        'party', r.details -> 'party', 'cancelled', r.details -> 'cancelled', 'optional', r.details -> 'optional'
      ) else r.details end as details
    from private.tally_records r
    where r.run_id = published.id and r.kind = p_kind
      and (p_from is null or r.voucher_date >= p_from) and (p_to is null or r.voucher_date <= p_to)
      and (coalesce(p_query, '') = '' or strpos(lower(concat_ws(' ', r.name, r.category, r.details ->> 'party')), lower(p_query)) > 0)
  ), page as (
    select * from filtered order by voucher_date desc nulls last, lower(name), source_id limit 50 offset p_offset
  )
  select (select count(*) from filtered),
    coalesce(jsonb_agg(to_jsonb(page) order by voucher_date desc nulls last, lower(name), source_id), '[]'::jsonb)
  into total, result from page;

  return jsonb_build_object(
    'snapshot', published.id, 'published_at', published.finished_at, 'counts', published.counts,
    'books_start', source.books_start, 'coverage_end', published.coverage_end,
    'latest_started_at', latest.started_at,
    'latest_status', case when latest.status = 'running' and latest.started_at < now() - interval '2 hours' then 'expired' else latest.status end,
    'total', total, 'rows', result
  );
end;
$$;

revoke all on function public.tally_browse(text, text, date, date, integer, text, uuid) from public, anon, authenticated, service_role;
grant execute on function public.tally_browse(text, text, date, date, integer, text, uuid) to authenticated;
