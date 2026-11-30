-- =============================================================================
-- BOM list: bulk Approve & Activate
--
-- "Activate Selected" now approves and activates draft and pending BOMs too (20261231091200 activated INACTIVE versions only):
--   DRAFT            → APPROVED   through the existing public.production_bom_activate (submit + approve)
--   PENDING_APPROVAL → APPROVED   through the existing public.production_bom_activate (approve)
--   INACTIVE         → APPROVED   reactivation, as in 20261231091200
--   APPROVED         → skipped (already active)
--   REJECTED, ARCHIVED → blocked with the reason
-- The existing approval path is reused, not bypassed: private.validate_bom (output product, components, quantities, units, cycle),
-- the submit / approve permissions and the segregation-of-duties policy (private.assert_not_self_approval), the one-approved-version-
-- per-product rule (an older version starting on or after it is archived as superseded; an earlier one is closed the day before;
-- a newer overlapping one is a conflict), submitted_by / submitted_at / approved_by / approved_at, the audit entries
-- production.bom_submitted / production.bom_approved, and the status triggers (products.has_bom, BOM cost snapshot and Product Master
-- cost refresh). No stock moves; existing production orders keep their BOM version and material snapshot.
--
-- The preview runs the same checks without changing anything and says, per BOM, what will happen (approve a draft, approve a pending
-- BOM, reactivate, skip) or why it is blocked. The apply re-checks everything under row locks and is all or nothing: if any selected
-- BOM is blocked, nothing changes and each blocked BOM is named with its reason. Several versions of one product cannot be activated in
-- the same call. Permission: production_bom.approve (plus, for drafts, the existing submit rule: production_bom.update, or
-- production_bom.create for one's own draft). Deactivation (APPROVED → INACTIVE) is unchanged.
--
-- Redefines private.bom_bulk_status_lines, private.bom_bulk_status_summary, public.bom_bulk_status_preview and
-- public.bom_bulk_status_apply (from 20261231091200; same signatures). No table or column changes.
-- Rollback: supabase/rollback/20261231091300_bom_bulk_approve_activate_down.sql (restores the 20261231091200 functions).
-- =============================================================================

create or replace function private.bom_bulk_status_lines(p_company uuid, p_ids uuid[], p_target text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_out        jsonb := '[]'::jsonb;
  r            record;
  v_bom        public.boms;
  v_action     text;
  v_reason     text;
  v_transition text;
  v_note       text;
  v_other      record;
begin
  for r in
    select x.id, b.id as bom_id, b.bom_code, b.version, b.status, b.finished_product_id, b.effective_from, b.effective_to, b.created_by, b.submitted_by,
      p.sku, p.product_name
    from (select distinct unnest(p_ids) as id) x
    left join public.boms b on b.id = x.id and b.company_id = p_company
    left join public.products p on p.id = b.finished_product_id
    order by b.bom_code nulls last, b.version, x.id
  loop
    v_action := 'BLOCKED';
    v_reason := null;
    v_transition := null;
    v_note := null;
    if r.bom_id is null then
      v_reason := 'BOM not found in your company.';
    elsif p_target = 'INACTIVE' then
      -- Deactivation: unchanged from 20261231091200.
      if r.status = 'INACTIVE' then v_action := 'SKIP'; v_reason := 'Already inactive.';
      elsif r.status = 'APPROVED' then v_action := 'UPDATE'; v_transition := 'DEACTIVATE';
      elsif r.status = 'ARCHIVED' then v_reason := 'Archived: it is already out of use and kept for history.';
      else v_reason := format('Not active (%s): only active BOMs can be deactivated.', lower(replace(r.status, '_', ' ')));
      end if;
    elsif r.status = 'APPROVED' then
      v_action := 'SKIP'; v_reason := 'Already active.';
    elsif r.status = 'ARCHIVED' then
      v_reason := 'Archived BOMs cannot be activated. Create a new version from it instead.';
    elsif r.status = 'REJECTED' then
      v_reason := 'Rejected: review the rejection on its BOM page, change it and submit it again.';
    else
      select * into v_bom from public.boms where id = r.bom_id;
      v_transition := case r.status when 'DRAFT' then 'APPROVE_DRAFT' when 'PENDING_APPROVAL' then 'APPROVE_PENDING' else 'REACTIVATE' end;
      v_action := 'UPDATE';
      -- Submitting a draft: the existing rule of production_bom_action (SUBMIT).
      if r.status = 'DRAFT' and not (private.has_permission(p_company, 'production_bom.update')
          or (private.has_permission(p_company, 'production_bom.create') and r.created_by = auth.uid())) then
        v_action := 'BLOCKED';
        v_reason := 'You may not submit this draft (requires production_bom.update, or production_bom.create for your own draft).';
      end if;
      -- Segregation of duties (company policy), as production_bom_action (APPROVE) applies it.
      if v_action = 'UPDATE' and r.status in ('DRAFT', 'PENDING_APPROVAL') then
        begin
          perform private.assert_not_self_approval(p_company, r.created_by, case when r.status = 'DRAFT' then auth.uid() else r.submitted_by end);
        exception when others then
          v_action := 'BLOCKED';
          v_reason := sqlerrm;
        end;
      end if;
      -- BOM validation: output product, components, quantities, units, circular references.
      if v_action = 'UPDATE' then
        begin
          perform private.validate_bom(v_bom);
        exception when others then
          v_action := 'BLOCKED';
          v_reason := sqlerrm;
        end;
      end if;
      -- One approved version per product.
      if v_action = 'UPDATE' and r.status = 'INACTIVE' then
        -- Reactivation never closes or archives another version (20261231091200).
        select o.version, o.effective_from into v_other from public.boms o
        where o.company_id = p_company and o.finished_product_id = r.finished_product_id and o.status = 'APPROVED' and o.id <> r.bom_id
          and o.effective_from <= coalesce(r.effective_to, 'infinity'::date) and coalesce(o.effective_to, 'infinity'::date) >= r.effective_from
        order by o.version desc limit 1;
        if found then
          v_action := 'BLOCKED';
          v_reason := format('Version %s of this product is active for an overlapping period (from %s). Deactivate it first: only one version can be active at a time.',
            v_other.version, to_char(v_other.effective_from, 'DD Mon YYYY'));
        end if;
      elsif v_action = 'UPDATE' then
        -- Approval (production_bom_activate): an older approved version starting on or after this one is archived as superseded and an
        -- earlier one is closed the day before; a NEWER approved version starting on or after this one is a conflict.
        select o.version, o.effective_from into v_other from public.boms o
        where o.company_id = p_company and o.finished_product_id = r.finished_product_id and o.status = 'APPROVED' and o.id <> r.bom_id
          and o.version > r.version and o.effective_from >= r.effective_from
          and o.effective_from <= coalesce(r.effective_to, 'infinity'::date)
        order by o.version limit 1;
        if found then
          v_action := 'BLOCKED';
          v_reason := format('Newer version %s of this product is active from %s and overlaps this one: approving it would conflict.',
            v_other.version, to_char(v_other.effective_from, 'DD Mon YYYY'));
        else
          select string_agg('v' || o.version, ', ' order by o.version) into v_note from public.boms o
          where o.company_id = p_company and o.finished_product_id = r.finished_product_id and o.status = 'APPROVED' and o.id <> r.bom_id
            and o.effective_from <= coalesce(r.effective_to, 'infinity'::date) and coalesce(o.effective_to, 'infinity'::date) >= r.effective_from;
          if v_note is not null then v_note := 'Replaces the active ' || v_note || ' of this product (kept as superseded history).'; end if;
        end if;
      end if;
      -- Several versions of one product in the same call.
      if v_action = 'UPDATE' then
        select o.version into v_other from public.boms o
        where o.id = any(p_ids) and o.company_id = p_company and o.finished_product_id = r.finished_product_id and o.id <> r.bom_id
          and o.status in ('DRAFT', 'PENDING_APPROVAL', 'INACTIVE')
        order by o.version limit 1;
        if found then
          v_action := 'BLOCKED';
          v_reason := format('Version %s of the same product is also selected: activate one version of a product at a time.', v_other.version);
          v_note := null;
        end if;
      end if;
      if v_action = 'BLOCKED' then v_transition := null; end if;
    end if;
    v_out := v_out || jsonb_build_array(jsonb_build_object('bom_id', coalesce(r.bom_id, r.id), 'bom_code', r.bom_code, 'version', r.version,
      'sku', r.sku, 'product_name', r.product_name, 'status', r.status, 'action', v_action, 'transition', v_transition, 'reason', v_reason, 'note', v_note));
  end loop;
  return v_out;
end;
$$;
revoke all on function private.bom_bulk_status_lines(uuid, uuid[], text) from public, anon, authenticated;

create or replace function private.bom_bulk_status_summary(p_lines jsonb)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_build_object(
    'selected', count(*),
    'update', count(*) filter (where l ->> 'action' = 'UPDATE'),
    'skip', count(*) filter (where l ->> 'action' = 'SKIP'),
    'blocked', count(*) filter (where l ->> 'action' = 'BLOCKED'),
    'approve_draft', count(*) filter (where l ->> 'transition' = 'APPROVE_DRAFT'),
    'approve_pending', count(*) filter (where l ->> 'transition' = 'APPROVE_PENDING'),
    'reactivate', count(*) filter (where l ->> 'transition' = 'REACTIVATE'),
    'deactivate', count(*) filter (where l ->> 'transition' = 'DEACTIVATE'))
  from jsonb_array_elements(coalesce(p_lines, '[]'::jsonb)) l;
$$;
revoke all on function private.bom_bulk_status_summary(jsonb) from public, anon, authenticated;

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
  v_res     jsonb;
  v_batch   uuid := gen_random_uuid();
  v_verb    text := case p_target when 'APPROVED' then 'activated' else 'deactivated' end;
begin
  perform private.bom_bulk_status_check(p_bom_ids, p_target);
  -- Activating (approving) needs production_bom.approve; deactivating needs production_bom.update.
  v_company := private.require_permission(case p_target when 'APPROVED' then 'production_bom.approve' else 'production_bom.update' end);
  v_prev := private.idempotency_begin(v_company, p_idempotency_key, 'bom_bulk_status');
  if v_prev is not null then return v_prev; end if;
  if v_note is not null and length(v_note) > 500 then
    raise exception 'The note is limited to 500 characters.' using errcode = 'P0001';
  end if;
  -- Lock every version of the products concerned (the version rules look at them), in a fixed order.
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
    if l ->> 'transition' in ('APPROVE_DRAFT', 'APPROVE_PENDING') then
      -- The existing single-BOM activation: submit (drafts) and approve, with all its checks, metadata, audit and version handling.
      begin
        v_res := public.production_bom_activate((l ->> 'bom_id')::uuid, coalesce(v_note, 'Approved and activated in bulk from the BOM list.'));
      exception when others then
        raise exception 'Nothing was changed: % v% could not be approved: %', l ->> 'bom_code', l ->> 'version', sqlerrm
          using errcode = case when sqlstate = '42501' then '42501' else 'P0001' end;
      end;
      perform private.write_audit_log(v_company, 'production.bom_bulk_approved', 'bom', l ->> 'bom_id',
        jsonb_build_object('bom_code', l ->> 'bom_code', 'version', (l ->> 'version')::int, 'previous_status', l ->> 'status', 'new_status', 'APPROVED',
          'superseded_versions', v_res -> 'superseded_versions', 'closed_versions', v_res -> 'closed_versions', 'note', v_note, 'bulk_batch_id', v_batch));
    else
      update public.boms set status = p_target where id = (l ->> 'bom_id')::uuid and company_id = v_company;
      perform private.write_audit_log(v_company, case p_target when 'APPROVED' then 'production.bom_reactivated' else 'production.bom_deactivated' end,
        'bom', l ->> 'bom_id', jsonb_build_object('bom_code', l ->> 'bom_code', 'version', (l ->> 'version')::int, 'previous_status', l ->> 'status',
          'new_status', p_target, 'note', v_note, 'bulk_batch_id', v_batch));
    end if;
  end loop;
  perform private.write_audit_log(v_company, 'production.bom_bulk_status', 'bom', v_batch::text,
    jsonb_build_object('target', p_target, 'updated', (v_sum ->> 'update')::int, 'skipped', (v_sum ->> 'skip')::int, 'note', v_note,
      'approved_drafts', (v_sum ->> 'approve_draft')::int, 'approved_pending', (v_sum ->> 'approve_pending')::int, 'reactivated', (v_sum ->> 'reactivate')::int));
  -- The BOMs of the batch: the per-BOM audit entries carry bulk_batch_id (a list of ids would exceed the audit metadata size limit).
  return private.idempotency_finish(v_company, p_idempotency_key, jsonb_build_object('target', p_target, 'batch_id', v_batch,
    'updated', (v_sum ->> 'update')::int, 'skipped', (v_sum ->> 'skip')::int, 'summary', v_sum, 'lines', v_lines));
end;
$$;

do $$
declare
  f text;
begin
  foreach f in array array['public.bom_bulk_status_preview(uuid[], text)', 'public.bom_bulk_status_apply(uuid[], text, text, uuid)'] loop
    execute format('revoke all on function %s from public, anon, service_role', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end;
$$;
