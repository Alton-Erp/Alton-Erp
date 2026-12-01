# TallyPrime Phase 2

Use the [Phase 3 connector compatibility guide](TALLY_PHASE3.md) for current live diagnostics, packaging and report attestation.

## Audit and migration

Phase 1 used a staged snapshot, company-scoped reads, a dedicated upload token and four data collections. The audit found no checkpoints, historical coverage evidence, native report period proof, granular permissions, or Windows queue. The existing Phase 1 tests passed before extension. Acefone, GRN actual cost and Support Live unit failures reproduced before Phase 2 changes.

`20261231091400_tally_readonly.sql` remains unchanged and unapplied. The additive `20261231091500_tally_phase2.sql` requires Phase 1. It adds private scopes, coverage, records, transfers, parts and replay receipts. It reuses the Phase 1 Alton company mapping and RBAC. It wraps the old browse RPC with granular access checks while preserving the original snapshot and sync function. The Phase 2 frontend has an **Original snapshot** action.

## Source and synchronization

- The connector issues `Export` collection and native-report requests to `http://127.0.0.1:9000`. It verifies the configured company GUID and name and uploads over HTTPS to project `srpeewjutlyruympdznc` in Tokyo. Tally company records and existing ERP operational tables have no write path from this integration. [Tally XML report and collection reference](https://help.tallysolutions.com/sample-xml/)
- The voucher scope spans both financial years and grows with the calendar. A lightweight GUID, MasterID, AlterID and voucher-date index captures the upper bound. The connector fetches full detail for AlterIDs at or above the committed boundary, includes ties, and repeats the index check before publishing. A changed index aborts that attempt. The database compare-and-swaps the scope revision, rejects conflicting equal-identity versions and replaces each voucher's child arrays in the same transaction that publishes the voucher and checkpoint.
- Monthly history uses explicit literal TDL date filters and a wide company period. It records observed counts and top-level signed posting totals. An unaudited month is visible as unreconciled. Repeating the historical command skips unchanged or already reconciled months, and the SQLite queue retains pending work across runs.
- The daily reconciliation job compares stable live identities with the published ERP voucher identity digest. It performs a full replacement only with fresh, independent evidence for every month through the selected company window. A full publish removes absent GUIDs and can safely lower a reset checkpoint. If the source can no longer produce a previously seen maximum or has conflicting voucher identities, the scope enters recovery; the last published records remain readable. A restore can also preserve the high watermark. The daily comparison or an operator-requested full reconciliation covers that case.
- Cancelled and optional vouchers retain their flags and remain visible in the voucher register and Day Book. Reconciliation sums use canonical top-level ledger lines from regular vouchers. Nested accounting, bill, cost centre and batch allocations are separate details. Signed amounts are kept as decimal text and compared with exact decimal arithmetic.
- Masters retain groups, ledgers, voucher types, cost centres, cost categories, stock groups, stock items, units and godowns. Exported stock location balance and allocation fields are retained when Tally exposes them. The bank and expense selections use the ledger's account-group ancestry. Sales and purchase classification follows the voucher type's parent when that parent is present. GST and TDS use available voucher and allocation fields.
- Native reports have dedicated parsers. A report with no independent period markers, a mismatched period, or an unrecognized row shape remains unavailable. An operator can attest exact response bytes by SHA-256 after checking the real Tally period. The ERP builds Day Book from synchronized vouchers. Historical voucher totals and native report figures have separate verification.

## Local checks

```powershell
node --test tests/db/tally-readonly-check.mjs tests/db/tally-phase2-check.mjs tests/unit/tally-ingest.test.ts tests/unit/tally-ingest-v2.test.ts
python -B -m unittest discover -s scripts/tally -p 'test*.py'
npm run typecheck:edge
npm run build
```

## Live diagnostics on the Tally computer

Use these commands from the repository root with the Alton company open. They use the loopback Tally endpoint and require no cloud credential. The historical comparison prints results for wide date variables, narrow date variables, no date variables, and the original variable-based filter. The month runs print row counts and reconciliation status. Obtain posting controls independently in Tally.

```powershell
python -B scripts/tally/connector.py --phase2 --job health
python -B scripts/tally/connector.py --phase2 --job diagnose-alter
python -B scripts/tally/connector.py --phase2 --job diagnose-alter --after 35177
python -B scripts/tally/connector.py --phase2 --job diagnose-history --from 2025-04-01 --to 2026-03-31
python -B scripts/tally/connector.py --phase2 --job diagnose-history --from 2026-10-01 --to 2026-10-31
python -B scripts/tally/connector.py --phase2 --job diagnose-history --from 2026-11-01 --to 2026-11-30
python -B scripts/tally/connector.py --phase2 --job diagnose-history --from 2026-11-30 --to 2026-11-30
python -B scripts/tally/connector.py --phase2 --job diagnose-reports --from 2025-04-01 --to 2026-03-31
python -B scripts/tally/connector.py --phase2 --job diagnose-reports --from 2026-11-01 --to 2026-11-30
```

Compare the October, November and 30 November runs with the previously observed 306, 135 and 2 vouchers using the same dataset and visibility settings. For FY 2025–26, first confirm the broad index contains voucher dates in that year. Compare the true monthly counts with Tally's native UI or a separately obtained controlled export. An empty result for the earlier FY is unresolved whenever the native view contains transactions. If the diagnostics isolate the issue to Tally's date variables, rerun the historical detail checks with `--date-variables period` or `--date-variables none`. Install with the validated equivalent `-DateVariables` value. Each mode retains the explicit TDL date predicate. Reconcile the counts and signed ledger-line totals with an independent reference before considering a month complete.

Store evidence in the protected connector directory as `evidence.json`. Each key is the first day of a month. For example, an independently confirmed empty month uses:

```json
{
  "2027-03-01": {
    "count": 0,
    "negative": "0",
    "positive": "0",
    "unpriced": 0,
    "unknown_status": 0
  }
}
```

The count includes cancelled and optional vouchers if visible. Positive and negative controls include only regular vouchers and only their top-level ledger lines. Use the diagnostic figures to find discrepancies, and use the independent comparison source as evidence. Fill in each month from the books start through the configured fiscal end for a destructive full reconciliation. Nonzero unknown status or unpriced amounts prevent qualification.

`reports.json` may contain `periods` as pairs of ISO dates and `attestations` keyed by the exact report scope. The schedule already tries each closed FY and the active FY through the current India date. An attestation entry such as `report:trial_balance:2026-11-01:2026-11-30` contains `sha256` of the exact XML response, `observed_period` with those two ISO dates, and `ui_totals_reconciled: true` after the independent Tally review. Recheck an attestation when the response changes. Configure the requested date range on the operator screen before comparing results.

## Approved Windows installation and operation

After database and Edge Function approval, deploy only to the Tokyo project. Verify the complete pending migration list before applying the two Tally migrations. The Edge Function is `tally-ingest-v2` and uses `verify_jwt = false` because the connector sends a dedicated token. Generate a 32-byte high-entropy token outside the repository and store its lowercase SHA-256 hex digest in the Edge Function secret `TALLY_CONNECTOR_HASHES`. The hash is over the 64 lowercase hexadecimal ASCII characters supplied by the connector. More than one accepted digest may be installed for rotation, separated by commas. After the new connector credential works, remove the old digest to revoke it. Keep the legacy token unset unless the separate Phase 1 connector is explicitly in use.

Install from the repository root as the Windows account that will run the task. The account needs Windows batch-logon rights and a Python executable it can run. The task starts at boot and wakes once a minute. It uses the protected state directory for credentials, scheduling, retries and logs. TallyPrime must have the company open for extraction. The default intervals are five minutes for voucher changes, fifteen minutes for masters and stock, thirty minutes for native reports, and daily for deletion reconciliation. The task and the connector both prevent overlapping instances. The Windows account and machine protect the connector token through DPAPI; directory ACLs protect the pending accounting payloads, configuration and logs.

```powershell
$taskUser = Get-Credential -UserName ([Security.Principal.WindowsIdentity]::GetCurrent().Name)
& .\scripts\tally\install.ps1 -PythonPath (Get-Command python.exe).Source -TaskCredential $taskUser
$state = Join-Path $env:ProgramData 'AltonTallyConnector'
$connector = Join-Path $state 'connector.py'
python -B $connector --phase2 --job health --state-dir $state
python -B $connector --phase2 --job historical --state-dir $state --from 2025-04-01 --to 2026-03-31
python -B $connector --phase2 --job vouchers --state-dir $state
python -B $connector --phase2 --job masters --state-dir $state
python -B $connector --phase2 --job stock --state-dir $state
python -B $connector --phase2 --job reports --state-dir $state
python -B $connector --phase2 --job reconcile --state-dir $state
```

Use **Synchronization monitor** for applied coverage, checkpoints, pending parts and recovery requests. Task Scheduler history and the protected `connector.log` show host failures and the offline retry schedule. A queued transfer keeps the same ID and sequence across retries. A stale transfer is rebuilt against the new scope revision. The first disconnected run for a scope may need to wait for a confirmed checkpoint if the host has never cached one. The schedule and file log make each attempt observable.

## Security and rollback

Tally readers need `tally.read` plus their area permission. The initial Accounts Manager grants cover financial and inventory reads. Super Admin has banking, tax, export and sync management. The browser uses the existing ERP session. The database grants ingestion only to the Edge runtime service role. RLS and explicit revocation protect all Phase 2 tables. The dedicated HTTPS ingress checks the allow-listed token hash before a privileged RPC, rejects old timestamps and repeated nonces, limits requests to 240 per company per rolling minute at database admission, and bounds payload size and structure. The connector stores its dedicated token only.

To pause Phase 2, disable the scheduled task and remove its accepted hash from the Tokyo Edge Function. The ERP can continue to display the original published snapshot. To remove the local task and DPAPI credential while retaining company logs and queued work:

```powershell
& .\scripts\tally\uninstall.ps1
```

For an approved database rollback, first pause the connector, back up the Phase 2 cache and restore the Phase 1 frontend. Then review and apply `supabase/rollback/20261231091500_tally_phase2_down.sql` to remove only Phase 2 storage and grants, restoring the Phase 1 browse RPC. This deletes Phase 2 cached data and checkpoints. It leaves the original snapshot and Tally company files intact.

Production acceptance still requires reconciling FY 2025–26, confirming real report XML row shapes and periods, checking the installed task and DPAPI under the Windows account with Tally running, and running an approved test transfer to the Tokyo project.

## File inventory

**Created**

- `docs/TALLY_PHASE2.md`
- `scripts/tally/phase2.py`
- `scripts/tally/phase2_extract.py`
- `scripts/tally/reports.py`
- `scripts/tally/install.ps1`
- `scripts/tally/uninstall.ps1`
- `scripts/tally/test_phase2.py`
- `src/pages/accounts/tally-workspace.tsx`
- `supabase/functions/tally-ingest-v2/handler.ts`
- `supabase/functions/tally-ingest-v2/index.ts`
- `supabase/migrations/20261231091500_tally_phase2.sql`
- `supabase/rollback/20261231091500_tally_phase2_down.sql`
- `tests/db/tally-phase2-check.mjs`
- `tests/unit/tally-ingest-v2.test.ts`

**Modified**

- `docs/TALLY_INTEGRATION.md`
- `scripts/tally/connector.py`
- `src/auth/permissions.ts`
- `src/pages/accounts/tally-page.tsx`
- `src/types/database.ts`
- `supabase/config.toml`
- `supabase/functions/tally-ingest/handler.ts`
