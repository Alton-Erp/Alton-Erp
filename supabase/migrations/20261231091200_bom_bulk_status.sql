-- =============================================================================
-- BOM list: bulk Activate / Deactivate
--
-- New BOM status INACTIVE: an approved BOM version taken out of use without archiving it (archiving stays permanent). An inactive
-- version is never used for new production orders (they take only an APPROVED, currently effective version:
-- private.production_v2_active_bom, production_save_order), is immutable like an approved one, and can be reactivated or archived.
-- Existing production orders keep their BOM version and material snapshot; nothing here touches orders, stock, the ledger or lot
-- costs. The existing status triggers keep doing their work: products.has_bom follows the active versions, and the product cost
-- profile is refreshed (BOM_DEACTIVATED / BOM_ACTIVATED events, as for archiving / approval).
--
--   public.bom_bulk_status_preview(ids, target)   per BOM: UPDATE / SKIP (already in the status) / BLOCKED with the reason;
--                                                  changes nothing
--   public.bom_bulk_status_apply(ids, target, note, key)
--                                                  one transaction: locks the BOMs of the products concerned, re-checks every BOM,
--                                                  and if any is BLOCKED changes nothing and names each one with its reason;
--                                                  otherwise updates them, writes an audit entry per BOM (previous and new status,
--                                                  user, time, note) and one for the batch. A retry with the same key returns the
--                                                  first result.
--   public.bom_status_counts()                     BOM versions per status (row-level security applies)
--
-- Rules
--   Deactivate (target INACTIVE, permission production_bom.update): APPROVED → INACTIVE; INACTIVE is skipped; archived, draft,
--     pending and rejected versions are not active and are refused (blocked).
--   Activate (target APPROVED, permission production_bom.approve — as approving a BOM): INACTIVE → APPROVED only, after the
--     existing BOM validation (private.validate_bom: active output product and components, units, no cycle) and the existing
--     one-active-version-per-product rule (no other approved version of the product, and no other selected version, may overlap
--     its effective period). APPROVED is skipped. Archived versions are never activated; drafts / pending / rejected versions go
--     through the existing review and approval on their BOM page.
--   Company: every BOM must belong to the caller's company (otherwise blocked as not found; nothing of another company is read
--   or changed). At most 2000 BOMs per call.
--
-- Rollback: supabase/rollback/20261231091200_bom_bulk_status_down.sql (refused while INACTIVE BOMs exist).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. The status
-- -----------------------------------------------------------------------------
do $$
declare
  c text;
begin
  for c in
    select conname from pg_constraint
    where conrelid = 'public.boms'::regclass and contype = 'c' and pg_get_constraintdef(oid) ilike '%status%PENDING_APPROVAL%'
  loop
    execute format('alter table public.boms drop constraint %I', c);
  end loop;
end;
$$;
alter table public.boms add constraint boms_status_check
  check (status in ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'ARCHIVED', 'INACTIVE'));
comment on column public.boms.status is
  'DRAFT, PENDING_APPROVAL, APPROVED (active), REJECTED, INACTIVE (deactivated: not used for new production, can be reactivated), ARCHIVED (permanent).';

-- -----------------------------------------------------------------------------
-- 2. What a bulk status change would do, per BOM
-- -----------------------------------------------------------------------------
create or replace function private.bom_bulk_status_lines(p_company uuid, p_ids uuid[], p_target text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_out    jsonb := '[]'::jsonb;
  r        record;
  v_bom    public.boms;
  v_action text;
  v_reason text;
  v_other  record;
begin
  for r in
    select x.id, b.id as bom_id, b.bom_code, b.version, b.status, b.finished_product_id, b.effective_from, b.effective_to, p.sku, p.product_name
    from (select distinct unnest(p_ids) as id) x
    left join public.boms b on b.id = x.id and b.company_id = p_company
    left join public.products p on p.id = b.finished_product_id
    order by b.bom_code nulls last, b.version, x.id
  loop
    v_action := 'BLOCKED';
    v_reason := null;
    if r.bom_id is null then
      v_reason := 'BOM not found in your company.';
    elsif p_target = 'INACTIVE' then
      if r.status = 'INACTIVE' then v_action := 'SKIP'; v_reason := 'Already inactive.';
      elsif r.status = 'APPROVED' then v_action := 'UPDATE';
      elsif r.status = 'ARCHIVED' then v_reason := 'Archived: it is already out of use and kept for history.';
      else v_reason := format('Not active (%s): only active BOMs can be deactivated.', lower(replace(r.status, '_', ' ')));
      end if;
    else
      if r.status = 'APPROVED' then v_action := 'SKIP'; v_reason := 'Already active.';
      elsif r.status = 'ARCHIVED' then v_reason := 'Archived BOMs cannot be activated. Create a new version from it instead.';
      elsif r.status <> 'INACTIVE' then
        v_reason := format('Not approved yet (%s): activate it from its BOM page, where it is reviewed and approved.', lower(replace(r.status, '_', ' ')));
      else
        select * into v_bom from public.boms where id = r.bom_id;
        begin
          perform private.validate_bom(v_bom);
          v_action := 'UPDATE';
        exception when others then
          v_reason := sqlerrm;
        end;
        if v_action = 'UPDATE' then
          select o.version, o.effective_from into v_other from public.boms o
          where o.company_id = p_company and o.finished_product_id = r.finished_product_id and o.status = 'APPROVED' and o.id <> r.bom_id
            and o.effective_from <= coalesce(r.effective_to, 'infinity'::date) and coalesce(o.effective_to, 'infinity'::date) >= r.effective_from
          order by o.version desc limit 1;
          if found then
            v_action := 'BLOCKED';
            v_reason := format('Version %s of this product is active for an overlapping period (from %s). Deactivate it first: only one version can be active at a time.',
              v_other.version, to_char(v_other.effective_from, 'DD Mon YYYY'));
          end if;
        end if;
        if v_action = 'UPDATE' then
          select o.version into v_other from public.boms o
          where o.id = any(p_ids) and o.company_id = p_company and o.finished_product_id = r.finished_product_id and o.status = 'INACTIVE'
            and o.id <> r.bom_id
            and o.effective_from <= coalesce(r.effective_to, 'infinity'::date) and coalesce(o.effective_to, 'infinity'::date) >= r.effective_from
          order by o.version limit 1;
          if found then
            v_action := 'BLOCKED';
            v_reason := format('Version %s of the same product is also selected for an overlapping period: activate one version at a time.', v_other.version);
          end if;
        end if;
      end if;
    end if;
    v_out := v_out || jsonb_build_array(jsonb_build_object('bom_id', coalesce(r.bom_id, r.id), 'bom_code', r.bom_code, 'version', r.version,
      'sku', r.sku, 'product_name', r.product_name, 'status', r.status, 'action', v_action, 'reason', v_reason));
  end loop;
  return v_out;
end;
$$;
revoke all on function private.bom_bulk_status_lines(uuid, uuid[], text) from public, anon, authenticated;

-- Shared input checks (the public functions check the permission themselves).
create or replace function private.bom_bulk_status_check(p_ids uuid[], p_target text)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_target is null or p_target not in ('APPROVED', 'INACTIVE') then
    raise exception 'Choose Activate or Deactivate.' using errcode = 'P0001';
  end if;
  if p_ids is null or cardinality(p_ids) = 0 then
    raise exception 'Select at least one BOM.' using errcode = 'P0001';
  end if;
  if cardinality(p_ids) > 2000 then
    raise exception 'At most 2000 BOMs can be changed at once.' using errcode = 'P0001';
  end if;
end;
$$;
revoke all on function private.bom_bulk_status_check(uuid[], text) from public, anon, authenticated;

create or replace function private.bom_bulk_status_summary(p_lines jsonb)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_build_object(
    'update', count(*) filter (where l ->> 'action' = 'UPDATE'),
    'skip', count(*) filter (where l ->> 'action' = 'SKIP'),
    'blocked', count(*) filter (where l ->> 'action' = 'BLOCKED'))
  from jsonb_array_elements(coalesce(p_lines, '[]'::jsonb)) l;
$$;
revoke all on function private.bom_bulk_status_summary(jsonb) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 3. RPCs
-- -----------------------------------------------------------------------------
create or replace function public.bom_bulk_status_preview(p_bom_ids uuid[], p_target text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_company uuid;
  v_lines   jsonb;
begin
  perform private.bom_bulk_status_check(p_bom_ids, p_target);
  v_company := private.require_permission(case p_target when 'APPROVED' then 'production_bom.approve' else 'production_bom.update' end);
  v_lines := private.bom_bulk_status_lines(v_company, p_bom_ids, p_target);
  return jsonb_build_object('target', p_target, 'lines', v_lines, 'summary', private.bom_bulk_status_summary(v_lines));
end;
$$;

create or replace function public.bom_bulk_status_apply(p_bom_ids uuid[], p_target text, p_note text default null, p_idempotency_key uuid default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_company uuid;
  v_prev    jsonb;
  v_note    text := nullif(btrim(coalesce(p_note, '')), '');
  v_lines   jsonb;
  v_sum     jsonb;
  l         jsonb;
  v_batch   uuid := gen_random_uuid();
  v_verb    text := case p_target when 'APPROVED' then 'activated' else 'deactivated' end;
begin
  perform private.bom_bulk_status_check(p_bom_ids, p_target);
  -- Activating needs the approval permission (as approving a BOM); deactivating needs production_bom.update.
  v_company := private.require_permission(case p_target when 'APPROVED' then 'production_bom.approve' else 'production_bom.update' end);
  v_prev := private.idempotency_begin(v_company, p_idempotency_key, 'bom_bulk_status');
  if v_prev is not null then return v_prev; end if;
  if v_note is not null and length(v_note) > 500 then
    raise exception 'The note is limited to 500 characters.' using errcode = 'P0001';
  end if;
  -- Lock every version of the products concerned (the overlap rule looks at them), in a fixed order.
  perform 1 from public.boms
  where company_id = v_company
    and finished_product_id in (select b.finished_product_id from public.boms b where b.id = any(p_bom_ids) and b.company_id = v_company)
  order by id
  for update;
  v_lines := private.bom_bulk_status_lines(v_company, p_bom_ids, p_target);
  v_sum := private.bom_bulk_status_summary(v_lines);
  if (v_sum ->> 'blocked')::int > 0 then
    raise exception 'Nothing was changed: % of the selected BOMs cannot be %. %', v_sum ->> 'blocked', v_verb,
      (select string_agg(coalesce(x ->> 'bom_code' || ' v' || (x ->> 'version'), 'Unknown BOM') || ': ' || (x ->> 'reason'), ' | ')
       from (select x from jsonb_array_elements(v_lines) x where x ->> 'action' = 'BLOCKED' limit 25) s)
      using errcode = 'P0001';
  end if;
  for l in select value from jsonb_array_elements(v_lines) where value ->> 'action' = 'UPDATE' loop
    update public.boms set status = p_target where id = (l ->> 'bom_id')::uuid and company_id = v_company;
    perform private.write_audit_log(v_company, case p_target when 'APPROVED' then 'production.bom_reactivated' else 'production.bom_deactivated' end,
      'bom', l ->> 'bom_id', jsonb_build_object('bom_code', l ->> 'bom_code', 'version', (l ->> 'version')::int, 'previous_status', l ->> 'status',
        'new_status', p_target, 'note', v_note, 'bulk_batch_id', v_batch));
  end loop;
  perform private.write_audit_log(v_company, 'production.bom_bulk_status', 'bom', v_batch::text,
    jsonb_build_object('target', p_target, 'updated', (v_sum ->> 'update')::int, 'skipped', (v_sum ->> 'skip')::int, 'note', v_note,
      'bom_ids', (select jsonb_agg(x ->> 'bom_id') from jsonb_array_elements(v_lines) x where x ->> 'action' = 'UPDATE')));
  return private.idempotency_finish(v_company, p_idempotency_key, jsonb_build_object('target', p_target, 'batch_id', v_batch,
    'updated', (v_sum ->> 'update')::int, 'skipped', (v_sum ->> 'skip')::int, 'lines', v_lines));
end;
$$;

create or replace function public.bom_status_counts()
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select jsonb_build_object('ALL', count(*),
    'APPROVED', count(*) filter (where status = 'APPROVED'), 'INACTIVE', count(*) filter (where status = 'INACTIVE'),
    'DRAFT', count(*) filter (where status = 'DRAFT'), 'PENDING_APPROVAL', count(*) filter (where status = 'PENDING_APPROVAL'),
    'REJECTED', count(*) filter (where status = 'REJECTED'), 'ARCHIVED', count(*) filter (where status = 'ARCHIVED'),
    'NOT_ARCHIVED', count(*) filter (where status <> 'ARCHIVED'))
  from public.boms where company_id = private.current_company_id();
$$;

do $$
declare
  f text;
begin
  foreach f in array array['public.bom_bulk_status_preview(uuid[], text)', 'public.bom_bulk_status_apply(uuid[], text, text, uuid)', 'public.bom_status_counts()'] loop
    execute format('revoke all on function %s from public, anon, service_role', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end;
$$;

-- -----------------------------------------------------------------------------
-- 4. Edit guard (from 20261119090000_department_data_management.sql): INACTIVE is as immutable as APPROVED; it can only be reactivated or archived
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.guard_bom_write()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  -- Department data management (20261119090000): a row registered for deletion in the running
  -- department_data_execute call of this company and transaction may be deleted. Nothing else changes.
  if tg_op = 'DELETE' then
    if private.dept_purge_allows(tg_table_name, (to_jsonb(old) ->> 'company_id')::uuid, to_jsonb(old) ->> 'id') then return old; end if;
  end if;
  if tg_op = 'DELETE' and coalesce(current_setting('app.erp_force_purge', true), '') <> '' then
    if private.erp_force_purge_allows(tg_table_name, (to_jsonb(old) ->> 'company_id')::uuid) then return old; end if;
  end if;
  if tg_op = 'DELETE' then
    raise exception 'BOMs are never deleted; archive them instead.' using errcode = '42501';
  end if;
  new.company_id := old.company_id;
  new.bom_code := old.bom_code;
  new.finished_product_id := old.finished_product_id;
  new.version := old.version;
  new.created_by := old.created_by;
  new.created_at := old.created_at;
  if old.status in ('APPROVED', 'ARCHIVED', 'INACTIVE')  -- INACTIVE (20261231091200): as immutable as an approved version
     and (new.effective_from is distinct from old.effective_from
          or new.output_quantity is distinct from old.output_quantity
          or new.output_unit is distinct from old.output_unit
          or new.notes is distinct from old.notes
          or new.approved_by is distinct from old.approved_by) then
    raise exception 'An approved BOM cannot be changed. Create a new version instead.' using errcode = 'P0001';
  end if;
  if old.status = 'ARCHIVED' and new.status <> 'ARCHIVED' then
    raise exception 'An archived BOM cannot be reactivated. Create a new version instead.' using errcode = 'P0001';
  end if;
  -- 20261231091200: an inactive (deactivated) version can only be reactivated or archived.
  if old.status = 'INACTIVE' and new.status not in ('INACTIVE', 'APPROVED', 'ARCHIVED') then
    raise exception 'An inactive BOM can only be activated again or archived.' using errcode = 'P0001';
  end if;
  return new;
end;
$function$;
