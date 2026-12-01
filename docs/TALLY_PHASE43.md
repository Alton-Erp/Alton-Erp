# Alton TallyPrime Phase 4.3

The connector continues to use read-only exports from `127.0.0.1:9000`. Its existing ERP target is Tokyo project `srpeewjutlyruympdznc`. The Phase 1 and Phase 2 migrations are unchanged.

## Diagnosis and first probe

The live March detail response was HTTP 200 with a UTF-8 charset, but strict decoding failed at byte 3,652,450. The other failures show the same decoder class at different offsets. Decoding fails before XML parsing, so the previously confirmed UDF repair cannot address this error. The data provided does not identify the offending source byte encoding or establish that the response uses mixed encodings. A size-related transport or serialization issue is also unconfirmed.

Extract **AltonTallyEncodingProbe-Phase4.3.zip** on the Tally host first. Open the Alton company and ensure the older FY is visible. Run from the extracted probe directory:

```powershell
py -3.12 -B .\encoding_probe.py --from 2026-03-01 --to 2026-03-31 --request-encoding compare
```

The probe reproduces the wide compact-typed details request with the existing UTF-8 body and then with Unicode bytes and the documented request header `Content-Type: UTF-16`. The output identifies the actual response BOM, strict decoder, HTTP charset and XML encoding declaration when present. For failures it records the original SHA-256, exact zero-based Unicode decoder offset, reason, byte span in hex, rejected next byte for a continuation error, sequence class, presence of valid UTF-8 multibyte sequences elsewhere, and the recognized open XML element where possible. It writes no files or raw extracts. Share the JSON metadata only. [TallyHelp HTTP integration prerequisites](https://help.tallysolutions.com/pre-requisites-for-integrations/)

The probe can also compare a narrower date range. A smaller export or UTF-16 request passing is an observation about that request. Validate the corresponding identity set and financial text before using the option operationally. The request encoding and actual response encoding are distinct. The connector uses byte signatures, stored declarations or the reported charset as evidence, followed by strict decoding and XML parsing. It performs no guessed fallback or replacement for undecodable bytes. A valid BOM or multibyte markup signature can identify a Unicode response despite incorrect HTTP metadata. The existing UDF repair also accepts properly identified UTF-16 when all its other guards pass.

## Bounded details and resume

The primary index keeps the existing read-only date and AlterID strategies. The full-detail reader defaults to 24 vouchers per request and an 8 MiB response limit. It first checks whether the Tally collection honors a numeric MasterID predicate. If the probe clearly shows an ignored predicate or rejects the TDL formula, the reader uses smaller explicit dates. Ambiguous identity changes, missing identifiers or duplicate identifiers hold the scope. A response size, timeout or decoding failure bisects a batch. A dense single day can require a live-verified MasterID predicate to isolate an individual voucher.

The full ledger and inventory fetch remains in place. Batching narrows the voucher selection. Removing wildcard subcollections has not been shown to preserve the bank, bill, GST, TDS and UDF fields across the export variants. Normalization retains known signed amounts, quantities and allocations and stores returned banking, bill, tax allocation and namespaced extension content as structured paths, names, attributes and values under existing voucher detail permissions.

Validated detail batches may resume from the optional private `detail-cache.sqlite3`. The worker uses its existing protected state directory. Local diagnostic commands use no cache by default. Specify an **existing protected directory** with `--detail-cache-dir` to enable local resume. The cache stores normalized voucher data and uses the company, request profile and complete expected identity set to prevent reuse across index changes. Expired runs are removed on the next cache use after 24 hours. Keep the cache private and outside this package. It contains no raw XML. Successful sibling batches may persist locally while a failed voucher holds the month or incremental checkpoint. The final index recheck still applies before the existing atomic ingestion.

## Live acceptance

From the extracted **AltonTallyConnector-Phase4.3.zip** folder, first run the historical month that failed and a known successful detail month. The diagnostic commands use loopback only.

```powershell
py -3.12 -B .\connector.py --phase2 --job validate-history --date-variables wide --date-format compact-typed --from 2026-03-01 --to 2026-03-31 --detail-batch-size 24 --detail-response-mib 8 --diagnostic-dir .\tally-diagnostics
py -3.12 -B .\connector.py --phase2 --job validate-history --date-variables wide --date-format compact-typed --from 2026-07-01 --to 2026-07-31 --detail-batch-size 24 --detail-response-mib 8
```

If a supported encoding was confirmed on the host, rerun March with that option. For UTF-16:

```powershell
py -3.12 -B .\connector.py --phase2 --job validate-history --date-variables wide --date-format compact-typed --from 2026-03-01 --to 2026-03-31 --detail-request-encoding utf-16 --detail-batch-size 12 --diagnostic-dir .\tally-diagnostics
```

Use `--detail-partition identity` after the host confirms the MasterID filter. Use `--detail-partition date` when the host cannot use it. A remaining isolate may report its internal `isolated_master_id` in local failure details. Use that only inside the accounting team. The standalone encoding probe has no voucher identifiers or surrounding values.

Once March passes, validate both years, run the preserved AlterID diagnostic, and compare the two report periods. Add the proven `--detail-request-encoding` option to the history commands if needed.

```powershell
py -3.12 -B .\connector.py --phase2 --job validate-history --date-variables wide --date-format compact-typed --from 2025-04-01 --to 2026-03-31
py -3.12 -B .\connector.py --phase2 --job validate-history --date-variables wide --date-format compact-typed --from 2026-04-01 --to 2027-03-31
py -3.12 -B .\connector.py --phase2 --job diagnose-alter --after 35177
py -3.12 -B .\connector.py --phase2 --job diagnose-reports --from 2026-10-01 --to 2026-10-31 --compare-from 2026-11-01 --compare-to 2026-11-30
```

To resume a lengthy cleanup, create a private work directory on the host and pass it on every run. Provide independent control evidence to verify posting totals.

```powershell
$private = Join-Path $env:LOCALAPPDATA 'AltonTallyReview'
New-Item -ItemType Directory -Path $private -Force | Out-Null
py -3.12 -B .\connector.py --phase2 --job validate-history --date-variables wide --date-format compact-typed --from 2025-04-01 --to 2026-03-31 --detail-cache-dir $private --evidence (Join-Path $private 'FY2025-26-evidence.json')
```

All nine report definitions and the explicit period, amount and transfer gates remain in place. October and November labels alone do not qualify a year or reporting period. Use the existing private controls and fingerprint procedure:

```powershell
py -3.12 -B .\connector.py --phase2 --job reconcile-local --date-variables wide --date-format compact-typed --from 2026-11-01 --to 2026-11-30 --local-output (Join-Path $private 'November-extracted.json')
py -3.12 -B .\connector.py --phase2 --job reconcile-local --date-variables wide --date-format compact-typed --from 2026-11-01 --to 2026-11-30 --ui-controls (Join-Path $private 'November-ui-controls.json') --local-output (Join-Path $private 'November-compared.json')
```

The companion `PHASE4-REFERENCE.md` describes independent controls and authorization. Parsing alone does not establish reconciliation. The PowerShell installer exposes matching optional worker settings for a later approved installation. Both the encoding cause and complete live detail recovery remain open until the host confirms them.
