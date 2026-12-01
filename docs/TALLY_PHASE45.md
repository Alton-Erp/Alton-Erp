# Alton TallyPrime Phase 4.5

Phase 4.5 uses read-only Tally exports over `127.0.0.1:9000`. The ERP target remains Supabase Tokyo project `srpeewjutlyruympdznc`. The commands below require no connector credentials and send no data to Supabase.

## UDF compatibility

Phase 4.4 explicitly required `UDF:_UDF_754984410.LIST` at both the initial parser failure and the repaired voucher scope check. Live UTF-16LE exports for April, May, June and November 2025 instead failed at `UDF:USERDESCRIPTION.LIST`, with no UDF namespace declared.

Phase 4.5 first runs the strict parser. After the confirmed namespace error, it tests a candidate root declaration for either known list in a successful voucher export. It strictly parses the entire candidate document and checks the resulting namespace usage before accepting the response. It retains valid source declarations, rejects conflicting bindings, and requires each affected voucher to contain a confirmed UDF list. It preserves nested names, attributes, descriptions and values. An unreviewed undeclared UDF list holds the affected scope. Diagnostics report structural QNames and distinct original and normalized SHA-256 fingerprints.

The compatibility URI remains `urn:alton:tallyprime:compat:undeclared-udf`. Tally documents UDF list exports and shows `TallyUDF` on import samples. These sources give no required namespace for the undeclared collection response observed here. [Tally UDF documentation](https://help.tallysolutions.com/user-defined-fields-validations-and-controls-in-tdl/) · [Tally sample XML](https://help.tallysolutions.com/sample-xml/)

The collector can bisect a successful transport response that still contains a namespace error. Identity batching can isolate a voucher. Date fallback can isolate a day. If one or more partitions remain blocked, `scope_complete` stays false. Share only safe structural diagnostics such as `blocked_namespace_qnames`. Keep isolated MasterIDs inside the accounting team.

## Extraction settings and cache

- UTF-16 remains the default for full voucher details. Voucher indexes and AlterID discovery continue to use UTF-8.
- Start with 12 vouchers and **16 MiB per detail response** for Alton. The scheduled installer defaults to 16 MiB. Manual commands below specify it explicitly. Phase 4.4 retrieved all 369 March vouchers at this setting. The absolute limit remains 64 MiB.
- The reader checks the complete requested GUID, MasterID, AlterID and voucher-date index before accepting details. It checks the source index again before a scope can complete. An incomplete scope cannot publish or advance its checkpoint.
- Phase 4.5 invalidates older cache revisions when opening their scopes. An optional resume cache uses the full index and request profile. Use only an existing private directory with restricted Windows access. Entries older than 24 hours are removed at the next cache use. To clear sooner, close connector instances and remove only `detail-cache.sqlite3` and its SQLite sidecars in that directory. Manual validation uses no cache unless explicitly requested.

## Live acceptance

Extract `AltonTallyConnector-Phase4.5.zip` on the Tally computer. Open **Alton Hi-Tech Sanitary Ware Pvt. Ltd.** and keep the historical period visible. Run from the extracted folder in PowerShell.

```powershell
function Test-AltonHistory([string]$FromDate, [string]$ToDate) {
    py -3.12 -B .\connector.py --phase2 --job validate-history --from $FromDate --to $ToDate --date-variables wide --date-format compact-typed --detail-request-encoding utf-16 --detail-batch-size 12 --detail-response-mib 16
}

Test-AltonHistory '2025-04-01' '2025-04-30'
Test-AltonHistory '2025-05-01' '2025-05-31'
Test-AltonHistory '2025-06-01' '2025-06-30'
Test-AltonHistory '2025-11-01' '2025-11-30'
Test-AltonHistory '2025-04-01' '2026-03-31'
Test-AltonHistory '2026-04-01' '2027-03-31'

py -3.12 -B .\connector.py --phase2 --job diagnose-alter --after 35177
py -3.12 -B .\connector.py --phase2 --job diagnose-reports --from 2026-10-01 --to 2026-10-31 --compare-from 2026-11-01 --compare-to 2026-11-30
```

Previously discovered counts were April 454, May 463, June 495 and November 628. The last full-year index observations were 5,822 for FY 2025–26 and 2,656 for FY 2026–27. Treat these counts as comparison references. Inspect each partition for `parsed`, `detail_matches_index` and `identities_unique`, and the overall result for `all_parsed`. Investigate a change against the Tally UI. For a failure, rerun the relevant command with `--diagnostic-dir .\tally-diagnostics` to record sanitized requests and structural metadata locally.

### Independent voucher and financial report reconciliation

Use a Windows directory restricted to the operator and authorized administrators. The commands extract and compare all nine report formats unless `--report` is supplied. Prepare independent Tally UI controls between the first and second captures. Use new output names for repeat runs.

```powershell
$private = Join-Path $env:LOCALAPPDATA 'AltonTallyReview'
New-Item -ItemType Directory -Path $private -Force | Out-Null

py -3.12 -B .\connector.py --phase2 --job reconcile-local --from 2026-11-01 --to 2026-11-30 --detail-response-mib 16 --local-output (Join-Path $private 'November-extracted.json')
# Prepare November-ui-controls.json using independent UI values and the reviewed report fingerprints.
py -3.12 -B .\connector.py --phase2 --job reconcile-local --from 2026-11-01 --to 2026-11-30 --detail-response-mib 16 --ui-controls (Join-Path $private 'November-ui-controls.json') --local-output (Join-Path $private 'November-compared.json')

# Prepare FY2025-26-evidence.json with independent signed voucher controls keyed by month.
py -3.12 -B .\connector.py --phase2 --job validate-history --from 2025-04-01 --to 2026-03-31 --detail-response-mib 16 --detail-cache-dir $private --evidence (Join-Path $private 'FY2025-26-evidence.json')
```

See `PHASE4-REFERENCE.md` in the ZIP for the evidence and report controls schema. Check report year, applicable period or as-of date, independently observed amounts and the reviewed fingerprint before accepting qualification. Parsing, matching identities and seeing expected counts do not establish independent financial reconciliation. Private JSON stays local, and report transfer requires separate authorization.

Both pending migrations, `20261231091400_tally_readonly.sql` and `20261231091500_tally_phase2.sql`, remain unchanged and unapplied.
