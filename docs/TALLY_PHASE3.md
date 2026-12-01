# Alton TallyPrime connector Phase 3

For the current namespace probe, historical validation, and independently verified report controls, use the [Phase 4 operator guide](TALLY_PHASE4.md). The Phase 4 transfer gate supersedes the Phase 3 attestation format.

This read-only compatibility package retains the Phase 1 and Phase 2 integration. It requests data only from the local TallyPrime HTTP endpoint at `http://127.0.0.1:9000`. The diagnostic jobs use no Supabase credentials and perform no uploads. The synchronization job continues to target the Tokyo project `srpeewjutlyruympdznc`.

## Operator commands

Open the Alton company in TallyPrime. Work from the extracted package directory or run `Set-Location scripts/tally` from the repository root. Use the host's Python 3.12 installation.

```powershell
py -3.12 -B .\connector.py --phase2 --job health
py -3.12 -B .\connector.py --phase2 --job diagnose-alter --diagnostic-dir .\tally-diagnostics
py -3.12 -B .\connector.py --phase2 --job diagnose-alter --after 35177
py -3.12 -B .\connector.py --phase2 --job diagnose-history --from 2026-10-01 --to 2026-10-31
py -3.12 -B .\connector.py --phase2 --job diagnose-history --from 2026-11-01 --to 2026-11-30
py -3.12 -B .\connector.py --phase2 --job diagnose-history --from 2026-11-30 --to 2026-11-30
py -3.12 -B .\connector.py --phase2 --job diagnose-history --from 2025-04-01 --to 2026-03-31 --diagnostic-dir .\tally-diagnostics
py -3.12 -B .\connector.py --phase2 --job diagnose-reports --from 2026-10-01 --to 2026-10-31 --compare-from 2026-11-01 --compare-to 2026-11-30 --diagnostic-dir .\tally-diagnostics
```

`diagnose-alter` uses the supplied PowerShell request structure. The header selects `Export` and `Collection`, the collection is `Voucher`, and its fields are `GUID,MasterID,AlterID,Date,VoucherTypeName,VoucherNumber,IsCancelled,IsOptional`. The filtered probe uses singular `FILTER` with `ERPAlterFilter` and a single exclusive lower bound. The request carries UTF-8 XML without date variables or a byte-order mark. The second unfiltered read checks for concurrent changes, and the comparison verifies the complete set of filtered identifiers. The cutoff defaults to the observed maximum.

Historical probes independently compare the unfiltered voucher collection, explicit literal dates without variables, typed compact dates, typed display dates, untyped display dates and the original variable predicate. Literal dates always use padded English `DD-Mmm-YYYY`. If monthly headers match the Tally UI, rerun with `--month-details` to verify the complete detail request. Use `--date-variables none` or `--date-variables period --date-format display-typed` on the second run when the probes indicate that combination works. Date variables and the explicit TDL predicate are distinct controls. [Tally XML request examples](https://help.tallysolutions.com/sample-xml/)

## Historical visibility check in Tally

1. Record the current Gateway period. Run the historical probe once in that period.
2. From Gateway of Tally, press **Alt+F2 (Period)** and select **1 April 2025 to 31 March 2026**. Use the period selector only. Leave company settings and voucher data alone.
3. Confirm FY 2025–26 vouchers are visible in the Tally UI. Run the same historical command again. Compare the `visible_months` histogram, the no-variable literal probe, typed-variable probes and any structured parse failures.
4. Restore the original Gateway period. If only the older Gateway period exposes historical vouchers, run historical extraction on that period only after approved setup. Confirm scope across both years before running an incremental or deletion reconciliation job.
5. Treat zero exported rows alongside visible Tally vouchers as unresolved coverage. Compare counts and signed totals privately in Tally before creating independently confirmed monthly evidence. The connector will not advance coverage for unexplained empty months.

Changing the Gateway period leaves the company books start and financial year configuration in place. [Tally guidance on changing the current period](https://help.tallysolutions.com/moving-to-the-next-financial-year-india-change-current-period/)

## Report acceptance

The report structure probe prints element names and frequencies, parent–child pairs, period field names, amount field names and parser row counts. It masks unclassified element names and emits neither values nor attributes. Each report has two structure observations when comparison dates are provided, followed by indicators showing whether its explicit period matched each request. Different structures or response hashes alone do not establish correct dates.

For each requested report, open that report in Tally, select the matching dates, and record the period and totals privately. Repeat for the second period and use the same detailed or condensed presentation, scale, voucher visibility and other report settings. To isolate a request-format difference, rerun with `--date-format display-typed`. Filters such as `--report sales_register` can narrow the probe.

If the report omits trustworthy period fields, it remains unavailable. Manual attestation requires the exact response SHA-256, the independently observed period, and `ui_totals_reconciled: true` after a private totals comparison. The structure probe does not write the raw response or attest it. Date fields echoed under request metadata do not count as report evidence. ERP Day Book continues to use synchronized vouchers.

## What can be shared

Share the probe name, requested dates, counts, verification booleans, and structured parser metadata. Optional `--diagnostic-dir` captures sanitized request XML and structural response metadata in a local JSON Lines file with a unique name. It contains no response XML or customer, ledger, bank, narration or monetary values. Error messages show the parsed status and a categorized line error. Parser positions refer to decoded XML after removing known EOT references. Unfiltered visible month counts can be shared separately if company policy permits.

The known `&#4;` and `&#x04;` variants are removed outside comments, CDATA and processing instructions. Unicode BOMs and byte patterns, the XML declaration, and supported HTTP charsets inform strict decoding. Unexpected controls, malformed references, truncation and DTDs remain errors with structured metadata. Identifying the actual live malformed condition requires the Phase 3 capture.

Current compatibility is fixture-tested. Native bill-wise sibling layouts are supported, and existing register and cash-flow parsers accept corresponding list wrappers. Confirm the five previously unrecognized report layouts and four missing-period layouts on the Tally host before enabling reporting. The FY 2025–26 visibility issue remains an open live check.

## Installation after acceptance

The ZIP contains the Python runtime modules, installer, uninstaller and this guide. The diagnostic commands run directly from the package without installation.

After migration and deployment approval, follow the existing Windows connector procedure. The installer accepts the date strategy confirmed by the live tests. For example, to use typed display dates and a period-specific request:

```powershell
$taskUser = Get-Credential -UserName ([Security.Principal.WindowsIdentity]::GetCurrent().Name)
& .\install.ps1 -PythonPath (py -3.12 -c "import sys; print(sys.executable)") -TaskCredential $taskUser -DateVariables period -DateFormat display-typed
```

Use a Windows account with batch logon rights and a dedicated connector token when prompted. The installer protects the token with DPAPI. Keep port 9000 local. To remove the scheduled task and credential while retaining the local queue and operational logs, use `.\uninstall.ps1`.
