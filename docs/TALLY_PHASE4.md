# Alton TallyPrime Phase 4

The [Phase 4.2 operator guide](TALLY_PHASE42.md) covers the confirmed UDF compatibility case and supersedes the earlier literal-only historical diagnostic.

This package extends the existing Python connector. All Tally calls remain read-only XML exports to `127.0.0.1:9000`. The existing ingestion target is Supabase Tokyo project `srpeewjutlyruympdznc`. Both pending migrations are unchanged.

## 1. Identify the March namespace first

Use the separate **AltonTallyNamespaceProbe-Phase4.zip** on the Tally host before looking for a repair. Open the Alton company and select FY 2025–26 using the Gateway period selector.

```powershell
Expand-Archive -LiteralPath .\AltonTallyNamespaceProbe-Phase4.zip -DestinationPath .\phase4-namespace
Push-Location .\phase4-namespace
py -3.12 -B .\namespace_probe.py --from 2026-03-01 --to 2026-03-31 --bisect
py -3.12 -B .\namespace_probe.py --from 2026-03-01 --to 2026-03-31 --bisect --detail
Pop-Location
```

Return the smallest failed date range, the template name, `parser_code`, and the `namespace_failure` object. It contains the unbound element or attribute QName, its prefix, and declaration names in scope or encountered before the failure. It omits namespace URIs, attributes' values and body contents. If the full month fails but both child ranges parse, report that outcome too. The Phase 4 parser rejects unbound prefixes until the exact prefix and a trustworthy declaration are available. Existing valid namespaced data remains in the parsed XML tree.

## 2. Validate historical partitions and incremental visibility

Work from the extracted **AltonTallyConnector-Phase4.zip**.

```powershell
py -3.12 -B .\connector.py --phase2 --job validate-history --date-variables none --from 2025-04-01 --to 2026-03-31 --diagnostic-dir .\tally-diagnostics
py -3.12 -B .\connector.py --phase2 --job validate-history --date-variables none --from 2025-04-01 --to 2026-03-31 --evidence 'C:\PrivateTally\evidence.json'
py -3.12 -B .\connector.py --phase2 --job diagnose-alter --after 35177
```

Use the proven date-variable strategy if it differs from `none`. Historical validation requests each month independently, checks dates and identifiers, compares each detail set with its initial index, rechecks that index, and tests GUID and MasterID uniqueness across the months. It reports signed-total reconciliation only when the independent controls match. A parsed month by itself does not establish ERP coverage.

After separate production approval, a historical backfill can queue sound partitions while holding any failed month. A duplicate GUID or MasterID across visible monthly indices blocks the backfill. The full deletion reconciliation still requires all partitions and all independent controls.

The monthly `evidence.json` uses the first ISO date of each month as its key. Each value has `count` as an integer, signed decimal strings `negative` and `positive`, and integer `unpriced` and `unknown_status`. Only canonical regular voucher ledger lines contribute to the two amounts. Validate the count including optional and cancelled vouchers with the same Tally settings on both sides. Unexplained empty months and unmatched or incomplete controls do not qualify.

After the namespace issue is resolved, verify all 12 FY 2025–26 partitions with independent controls. For the production incremental job, set the Gateway scope so both financial years are visible, then run the AlterID check again. The worker uses the no-date-variable PowerShell-compatible header request and lower-bound filter. It checks full details against the selected identifiers and takes a second unfiltered read before queuing data. It requires visible voucher counts to match independent closed-calendar-month counts supplied in `evidence.json` or existing reconciled ERP coverage, plus a current-month voucher or independent evidence of an empty current month. Narrow scope or changed controls hold the checkpoint. A supported change to an older month's count requires a new independent count. Diagnostic counts and observed AlterIDs are not built into sync logic.

## 3. Review report structure and periods

```powershell
py -3.12 -B .\connector.py --phase2 --job diagnose-reports --from 2026-10-01 --to 2026-10-31 --compare-from 2026-11-01 --compare-to 2026-11-30 --diagnostic-dir .\tally-diagnostics
```

Sales Register, Purchase Register and Cash Flow recognize adjacent `DSPPERIOD` and `DSPACCINFO` groups. The structure probe emits date-like period text only. The parser keeps `dsp_debit`, `dsp_credit`, and `dsp_closing` as raw signed columns until the operator verifies each meaning for that report. Multiple period groups are supported. Orphans, duplicate labels and repeated amount fields are rejected. Neither a row label nor a changed response hash establishes the whole report's period. [Tally Sales Register](https://help.tallysolutions.com/how-to-work-with-sales-register-in-tallyprime/) · [Tally Cash Flow](https://help.tallysolutions.com/cash-flow-and-projection-report-tally/)

Use both selected dates when reconciling Profit and Loss, Trial Balance, registers and Cash Flow. For Balance Sheet, outstanding bills, and the closing values extracted from Stock Summary, record the independently displayed as-of date. Use the same report scale, presentation, voucher visibility, and stock valuation basis on both sides. [Tally Balance Sheet](https://help.tallysolutions.com/tally-prime/accounting-financial-reports/balance-sheet-tally/)

## 4. Compare amounts privately

Use an existing protected directory or create one in the operator's Windows profile. The command writes a new private JSON file. It prints a count-only summary and never reads connector credentials or contacts Supabase.

```powershell
$review = Join-Path $env:LOCALAPPDATA 'AltonTallyReview'
New-Item -ItemType Directory -Force -Path $review | Out-Null
py -3.12 -B .\connector.py --phase2 --job reconcile-local --date-variables none --from 2026-11-01 --to 2026-11-30 --local-output (Join-Path $review 'November-extracted.json')
```

The private file contains report rows indexed from one, exact response fingerprints, and voucher counts and signed posting controls by month and type. Inspect the Sales, Purchase, Credit Note and Debit Note voucher types separately in Tally. The signed ledger controls are accounting checks. Use independently selected native report rows and UI totals for reported sales and purchases.

Create `November-ui-controls.json` privately with `voucher_months` in the evidence format above and `reports` keyed by the report slug. Each report entry needs the reviewed fingerprint under `sha256`, `observed_period` with two ISO dates or `observed_as_of` with one ISO date, and a `controls` array. Each control selects a metric, an extracted field, explicit one-based row numbers or `"all"`, and the independently observed `expected` amount as a signed decimal string. Choose rows that avoid counting a subtotal and its component rows together.

| Report slug | Required independent metrics |
| --- | --- |
| `profit_loss` | `net_profit_or_loss` |
| `balance_sheet` | `assets`, `liabilities` |
| `trial_balance` | `debit`, `credit` |
| `stock_summary` | `stock_quantity` for each unit, `stock_valuation` |
| `bills_receivable`, `bills_payable` | `receivables`, `payables`, respectively |
| `sales_register`, `purchase_register` | `sales_total`, `purchase_total`, respectively |
| `cash_flow` | `cash_inflow`, `cash_outflow`, `cash_net` from independently confirmed columns |

For stock quantity use field `quantity` and include the exact `unit` shown by Tally. Select only rows in that unit. Use field `value` for closing stock valuation. For the three grouped reports also include a `column_meanings` object for the three raw DSP fields and whole-column signed controls named `column_dsp_debit`, `column_dsp_credit`, and `column_dsp_closing`. If Tally independently confirms a column is blank for every row, use `"empty": true` and `"expected": null` for its control. To compare a UI total displayed with reversed sign, set `"multiplier": -1` on the appropriate financial metric, while keeping the raw column controls unadjusted. `"exclude_blank": true` is explicit when the source leaves some selected rows blank. Missing values remain missing.

```powershell
py -3.12 -B .\connector.py --phase2 --job reconcile-local --date-variables none --from 2026-11-01 --to 2026-11-30 --ui-controls (Join-Path $review 'November-ui-controls.json') --local-output (Join-Path $review 'November-compared.json')
```

The second capture creates attestation candidates only when the reviewed fingerprint, date basis, signed columns and independent controls all match. A different response requires a new review. A failed run still writes its results locally when the source can be opened. Keep private reconciliation files local. Share only the structure diagnostics and the pass or fail summary.

## 5. Explicit report transfer authorization

After production approval, an operator may copy selected attestation candidates to the connector's protected `reports.json` under `attestations`. To authorize transferring specific native reports, add their slugs to `authorized_report_transfers`. The default is an empty list. This also governs the report retry queue. Unrecognized or unreconciled report values stay unavailable. The ERP marks verified as-of balances with their ending date.

The full ZIP contains runtime source, installer, uninstaller, the namespace probe and this guide. Run diagnostics before installation. Installation, any Supabase migration, publication, and any transfer require separate operational approval.
