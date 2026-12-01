# Alton TallyPrime Phase 4.6

Phase 4.5 extracted 5,453 vouchers from 11 months of FY 2025–26, and 2,656 from FY 2026–27. March 2026 failed in the UTF-8 index before the UTF-16 detail reader could run. The candidate namespace repair recognized the first numeric UDF list and rejected the second because its numeric identifier was absent from the old allowlist.

Phase 4.6 accepts only `UDF:_UDF_` followed by one or more ASCII digits, optionally ending in `.LIST`, plus `UDF:USERDESCRIPTION.LIST` and its direct `UDF:USERDESCRIPTION` companion. The connector first tries strict parsing. Only approved, company-scoped localhost voucher collections can use a candidate declaration. The full candidate document must strictly parse, and every repaired element must be within a voucher row. Valid source declarations retain their meaning. Unknown undeclared prefixes, unrelated elements and conflicting bindings block the affected scope. The original response fingerprint and normalized fingerprint are available in structural diagnostics. Phase 4.6 invalidates incompatible detail caches when the scope next opens.

## Source company

Load only **Alton Hi-Tech Sanitary Ware Pvt. Ltd.** before running anything in this guide. Confirm Books beginning from and financial year beginning from in Tally against **1 April 2025**. Unload the older copy before starting and leave it unloaded throughout extraction. The older copy shares the current company GUID. The connector requires a single loaded company with the configured exact name and GUID and validates the two book dates when the Company export returns them. The request uses a name-based Tally company selector. The dates and GUID cannot establish the company provenance of every response when multiple companies are loaded, so the connector stops, even when the extra company has a different GUID. Company verification also runs after the extraction before local reconciliation output or applicable publication.

The commands below use read-only loopback exports and send no data to Supabase. Tokyo project `srpeewjutlyruympdznc` is unchanged.

## March, both financial years and AlterID

Extract **AltonTallyConnector-Phase4.6.zip** and run from its folder on the Tally computer.

```powershell
function Test-AltonHistory([string]$FromDate, [string]$ToDate) {
    py -3.12 -B .\connector.py --phase2 --job validate-history --from $FromDate --to $ToDate --date-variables wide --date-format compact-typed --detail-request-encoding utf-16 --detail-batch-size 12 --detail-response-mib 16
}
Test-AltonHistory '2026-03-01' '2026-03-31'
Test-AltonHistory '2025-04-01' '2026-03-31'
Test-AltonHistory '2026-04-01' '2027-03-31'
py -3.12 -B .\connector.py --phase2 --job diagnose-alter --after 35177
```

Reference counts are March 369, FY 2025–26 5,822, and FY 2026–27 2,656. The prior AlterID probe returned 72 above 35177, with maximum 35279. Compare with current Tally data. Review each month's identity match, dates and uniqueness, the cross-month duplicate check, and the final company verification. For a failed index, rerun the requested month or a narrower date window with `--diagnostic-dir .\tally-diagnostics`. Inspect the template, requested dates, parser error, structural QNames and fingerprint. Keep any internal voucher identifiers private. Detail failures can narrow to identity or day and hold the incomplete scope. The recommended Alton response limit is 16 MiB and the absolute limit is 64 MiB.

## Independent financial reconciliation for both years

Create or choose a directory with restricted Windows access. First capture both years locally, which records observations for review. Then run the comparison against values independently collected from Tally. Use new output names on repeat runs.

```powershell
$private = Join-Path $env:LOCALAPPDATA 'AltonTallyReview'
New-Item -ItemType Directory -Path $private -Force | Out-Null
py -3.12 -B .\connector.py --phase2 --job reconcile-local --vouchers-only --from 2025-04-01 --to 2026-03-31 --detail-response-mib 16 --local-output (Join-Path $private 'FY2025-26-extracted.json')
py -3.12 -B .\connector.py --phase2 --job reconcile-local --vouchers-only --from 2026-04-01 --to 2027-03-31 --detail-response-mib 16 --local-output (Join-Path $private 'FY2026-27-extracted.json')
# Create the two independent UI controls files before comparison.
py -3.12 -B .\connector.py --phase2 --job reconcile-local --vouchers-only --from 2025-04-01 --to 2026-03-31 --detail-response-mib 16 --ui-controls (Join-Path $private 'FY2025-26-ui-controls.json') --local-output (Join-Path $private 'FY2025-26-compared.json')
py -3.12 -B .\connector.py --phase2 --job reconcile-local --vouchers-only --from 2026-04-01 --to 2027-03-31 --detail-response-mib 16 --ui-controls (Join-Path $private 'FY2026-27-ui-controls.json') --local-output (Join-Path $private 'FY2026-27-compared.json')
```

1. In Tally, open Day Book for each full month and use the same voucher visibility that the connector observes. Count regular, cancelled and optional vouchers by exact voucher type. Include all in the population count. Exclude cancelled and optional vouchers from posted debit and credit totals. Export an independent voucher identity list from the Tally UI with GUID, MasterID and date where available. Compare the source month and ID lists to identify duplicates across months and missing or unexpected identities. If the independent export cannot provide these identifiers, record identity reconciliation as pending.
2. Use the Sales and Purchase Registers to record billed sales and purchases independently. Use the relevant Receipt, Payment and Journal voucher views, GST or other tax voucher/register views, and the Tally voucher postings to obtain counts and signed postings per type, including custom tax and journal types. Debit and credit comparisons use the source's canonical ledger amount signs. Verify the UI debit/credit sign mapping against known postings before entering signed controls. Balanced debit and credit posting totals represent ledger movements. Use the separate report controls to compare report-specific net sales and purchases.
3. Review Tally voucher details and relevant ledger, stock and batch reports for allocation counts and signed amounts. Enter controls for top-level ledger and inventory lines and the applicable allocation families, including bill, batch, godown, accounting, cost and tax allocations. Families remain separate so parent and child amounts are never combined into a single posting total. Allocation counts include returned lines on cancelled and optional vouchers when those lines exist. Compare stock quantities by unit and warehouse in the Tally UI or through the independent Stock Summary controls. Preserve the same filters when exporting the UI controls.
4. In each private controls file, `voucher_months` holds the existing monthly signed posting evidence keyed by the first ISO date of each month. The optional `voucher_audit` is keyed by the same dates. Each month contains `identities` as an array of objects with `guid`, integer `master_id` and ISO `date`, `by_voucher_type` keyed by exact voucher type with the existing posting evidence fields plus integer `cancelled` and `optional`, and `allocation_controls` keyed by family with `count`, signed decimal strings `negative` and `positive`, and `unpriced`. Allocation family keys include `ledger_entries`, `inventory_entries`, and child families such as `inventory_entries.batch_allocations`. Derive each expected value independently. The comparison output records missing or unexpected identities and mismatched voucher or allocation groups. Treat any missing independent checks as pending.

Keep all reconciliation evidence, observations and outputs on the Tally computer. If using the optional private cache, its entries expire at next use after 24 hours. To clear sooner, close connector instances and remove the private detail cache and its SQLite sidecars only. A successfully parsed voucher population does not establish independent reconciliation.

## Qualify all nine financial reports locally

```powershell
py -3.12 -B .\connector.py --phase2 --job diagnose-reports --from 2026-10-01 --to 2026-10-31 --compare-from 2026-11-01 --compare-to 2026-11-30
py -3.12 -B .\connector.py --phase2 --job reconcile-local --from 2026-11-01 --to 2026-11-30 --detail-response-mib 16 --local-output (Join-Path $private 'November-reports-extracted.json')
# Prepare November-report-controls.json from independently observed Tally UI controls and the reviewed response fingerprints.
py -3.12 -B .\connector.py --phase2 --job reconcile-local --from 2026-11-01 --to 2026-11-30 --detail-response-mib 16 --ui-controls (Join-Path $private 'November-report-controls.json') --local-output (Join-Path $private 'November-reports-compared.json')
```

Open each report in Tally and capture the year and exact date window shown in the UI. Use both selected dates for Profit and Loss, Trial Balance, Sales Register, Purchase Register and Cash Flow. Use a verified as-of date for Balance Sheet, Bills Receivable, Bills Payable and Stock Summary. Record amounts under the same units, valuation, visibility and filters. Compare the exact measures and report rows in `PHASE4-REFERENCE.md`. Use the observed XML fingerprint to bind the UI review to that response. Month-only DSPPERIOD labels do not establish a year or report period. Confirm all nine candidates and an empty `unqualified_reports` list. Reports remain unavailable for transfer until qualified and explicitly authorized.

The two pending Tally migrations remain unchanged and unapplied. This release is for local validation.
