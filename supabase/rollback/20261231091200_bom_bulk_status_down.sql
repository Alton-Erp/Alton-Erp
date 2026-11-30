-- Rollback of 20261231091200_bom_bulk_status.
-- Refused while INACTIVE BOMs exist (reactivate or archive them first: the old status rule does not know INACTIVE).
-- Restores private.guard_bom_write exactly as 20261119090000 left it and the original status rule; drops the bulk status RPCs.
-- The audit entries written by bulk status changes are kept (history).

do $$
begin
  if exists (select 1 from public.boms where status = 'INACTIVE') then
    raise exception 'INACTIVE BOMs exist: reactivate or archive them before rolling back 20261231091200.';
  end if;
end;
$$;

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
  if old.status in ('APPROVED', 'ARCHIVED')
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
  return new;
end;
$function$;

drop function if exists public.bom_bulk_status_apply(uuid[], text, text, uuid);
drop function if exists public.bom_bulk_status_preview(uuid[], text);
drop function if exists public.bom_status_counts();
drop function if exists private.bom_bulk_status_summary(jsonb);
drop function if exists private.bom_bulk_status_check(uuid[], text);
drop function if exists private.bom_bulk_status_lines(uuid, uuid[], text);
alter table public.boms drop constraint if exists boms_status_check;
alter table public.boms add constraint boms_status_check check (status in ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'ARCHIVED'));
comment on column public.boms.status is null;
