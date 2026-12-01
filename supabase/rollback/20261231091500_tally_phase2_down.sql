-- Destructive to Phase 2 cached data only. Back up or disable the worker before using.
begin;

drop function public.tally_v2_request_recovery();
drop function public.tally_v2_browse(text, date, date, text, integer, text, boolean, text);
drop function public.tally_v2_transfer(uuid, uuid, bigint, jsonb);
drop function private.tally_v2_report_permission(text);

drop function public.tally_browse(text, text, date, date, integer, text, uuid);
alter function private.tally_browse(text, text, date, date, integer, text, uuid) set schema public;
grant execute on function public.tally_browse(text, text, date, date, integer, text, uuid) to authenticated;

drop table private.tally_v2_parts;
drop table private.tally_v2_transfers;
drop table private.tally_v2_requests;
drop table private.tally_v2_records;
drop table private.tally_v2_coverage;
drop table private.tally_v2_scopes;

delete from public.role_permissions rp using public.permissions p
where p.id = rp.permission_id and p.code in (
  'tally_financial.read', 'tally_banking.read', 'tally_tax.read', 'tally_inventory.read', 'tally.export', 'tally_sync.manage'
);
delete from public.permissions where code in (
  'tally_financial.read', 'tally_banking.read', 'tally_tax.read', 'tally_inventory.read', 'tally.export', 'tally_sync.manage'
);

commit;
