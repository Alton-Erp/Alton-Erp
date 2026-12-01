# Alton TallyPrime Phase 4.4

Phase 4.4 uses read-only Tally exports over `127.0.0.1:9000`. The ERP target is Supabase Tokyo project `srpeewjutlyruympdznc`. The operator commands below stay local and require no connector credentials.

## Verified encoding and defaults

The live March probe retrieved one previously unreadable voucher using a UTF-16 request with a BOM and the `Content-Type: UTF-16` header. The original UTF-8 export contained a stray continuation byte inside a stock item name. The successful response identified itself through UTF-16LE XML markup bytes with neither a BOM nor an XML encoding declaration. This demonstrates the requested UTF-16 export on that voucher. The source of the invalid UTF-8 byte and the outcome of complete history validation remain open.

- Full voucher details default to `--detail-request-encoding utf-16`. The historical request retains the wide, typed date variables, literal date predicate and complete field list used by the probe. Both incremental detail partitions also use the selected encoding. The incremental AlterID index retains its previously tested request structure.
- `--detail-request-encoding utf-8` selects the explicit UTF-8 detail request. `--detail-request-encoding auto` attempts each detail batch in UTF-8 once and resends the same export in UTF-16 once when an HTTP 200 response fails strict UTF-8 decoding with consistent encoding evidence. XML errors, encoding conflicts and identity mismatches hold the scope. Size and timeout handling continue to reduce the batch.
- Voucher indexes, AlterID discovery, masters and financial reports continue to request UTF-8.
- Detail batches start at 12 vouchers with an 8 MiB response limit. The absolute limit remains 64 MiB. An unreadable voucher holds its scope and checkpoint. Never publish a partial extraction.
- The response parser strictly decodes and parses XML, accepts the known Tally character reference and confirmed undeclared UDF prefix, and records original and normalized fingerprints separately when compatibility repair applies. Ledger, stock and narration text remain Unicode. Signed amounts and returned allocation data remain intact.

## Private cache

Use an existing Windows directory restricted to the operator and authorized administrators. `--detail-cache-dir` enables local resume. Omitting it keeps validation out of the cache. A scheduled worker uses its protected state directory after an approved installation.

Phase 4.4 uses a new cache revision. Earlier cached rows are discarded when their scope next opens, even when their identifiers match. Phase 4.4 resumes only against a fresh, matching company, period, request profile and complete GUID, MasterID, AlterID and voucher-date index. A final index check still applies. Entries older than 24 hours are cleared during the next cache use. To clear cached financial records sooner, close all running connector instances and remove only `detail-cache.sqlite3` and its SQLite journal or sidecar files from the chosen directory. Keep caches, retry queues, diagnostic files and private reconciliations out of shared folders and release ZIPs.

## Live acceptance

Extract `AltonTallyConnector-Phase4.4.zip` on the Tally computer. Open **Alton Hi-Tech Sanitary Ware Pvt. Ltd.** in TallyPrime and keep the historical period visible. Run from the extracted connector folder in PowerShell.

### March first, then both financial years

```powershell
py -3.12 -B .\connector.py --phase2 --job validate-history --from 2026-03-01 --to 2026-03-31 --date-variables wide --date-format compact-typed --detail-request-encoding utf-16 --detail-batch-size 12 --detail-response-mib 8
py -3.12 -B .\connector.py --phase2 --job validate-history --from 2025-04-01 --to 2026-03-31 --date-variables wide --date-format compact-typed --detail-request-encoding utf-16
py -3.12 -B .\connector.py --phase2 --job validate-history --from 2026-04-01 --to 2027-03-31 --date-variables wide --date-format compact-typed --detail-request-encoding utf-16
```

March previously indexed 369 vouchers. Confirm `all_parsed` and March’s `identities_unique` and `detail_matches_index` results. One detail must match each indexed GUID, MasterID, AlterID and date, and the re-read index must match. Check every monthly result for both financial years. Recent observed year counts were 5,822 and 2,656. These are comparison points for the live review. Investigate any count movement against Tally before drawing a conclusion.

To collect safe request and response structure during a failed validation, append `--diagnostic-dir .\tally-diagnostics`. For allocation verification, use the structural field summaries to check the expected ledger, stock, bill and tax allocation paths. Compare representative vouchers and signed posting controls against the Tally UI in the private reconciliation workflow. Parsing and identity checks alone are insufficient for independently reconciled coverage.

### AlterID and report periods

```powershell
py -3.12 -B .\connector.py --phase2 --job diagnose-alter --after 35177
py -3.12 -B .\connector.py --phase2 --job diagnose-reports --from 2026-10-01 --to 2026-10-31 --compare-from 2026-11-01 --compare-to 2026-11-30
```

The supplied AlterID is a diagnostic comparison point. Report period labels and parsed XML still require independent year, period and amount verification.

### Private independent reconciliation

```powershell
$private = Join-Path $env:LOCALAPPDATA 'AltonTallyReview'
New-Item -ItemType Directory -Path $private -Force | Out-Null
py -3.12 -B .\connector.py --phase2 --job reconcile-local --from 2026-03-01 --to 2026-03-31 --detail-request-encoding utf-16 --local-output (Join-Path $private 'March-extracted.json')
# Enter independent UI controls in March-ui-controls.json using the companion reference.
py -3.12 -B .\connector.py --phase2 --job reconcile-local --from 2026-03-01 --to 2026-03-31 --detail-request-encoding utf-16 --ui-controls (Join-Path $private 'March-ui-controls.json') --local-output (Join-Path $private 'March-compared.json')
# Use an independent month-keyed evidence file for financial-year validation.
py -3.12 -B .\connector.py --phase2 --job validate-history --from 2025-04-01 --to 2026-03-31 --detail-request-encoding utf-16 --detail-cache-dir $private --evidence (Join-Path $private 'FY2025-26-evidence.json')
```

Use new output names for repeated runs. Confirm the private directory's Windows access controls before writing financial files. The companion `PHASE4-REFERENCE.md` describes the report UI control fields, fingerprint matching and explicit transfer authorization. Locally reviewed values stay local. Keep both pending migrations unapplied until separately authorized.
