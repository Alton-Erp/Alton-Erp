# Alton TallyPrime Phase 4.2

For the subsequent live Unicode diagnostics and adaptive detail extraction, see the [Phase 4.3 operator guide](TALLY_PHASE43.md).

This package updates the existing Python connector for the undeclared `UDF:_UDF_754984410.LIST` reported by TallyPrime 7 in the March 2026 voucher index. It sends read-only exports to `127.0.0.1:9000`. The two Supabase migrations remain unchanged. The connector's existing ERP target is the Tokyo project `srpeewjutlyruympdznc`.

## How the repair works

The connector attempts strict parsing through its existing XML pipeline. Only an HTTP 200 voucher collection export in UTF-8 can enter the compatibility path. The first parse must fail with Expat's unbound-prefix error at the exact confirmed UDF list element. The connector adds a single namespace declaration to the in-memory envelope and strictly reparses. It accepts the result only for a successful voucher collection with compatibility-bound elements and attributes inside voucher records. Any remaining unbound prefix, truncation, malformed XML, encoding conflict or unexpected response shape still fails. Existing bindings are preserved.

Tally's XML examples use `xmlns:UDF="TallyUDF"` in message samples. Tally documents the use of the `Index` attribute on exported UDF list tags. The affected voucher export omitted the declaration, so its original URI cannot be established from the supplied evidence. Phase 4.2 uses the internal reader URI `urn:alton:tallyprime:compat:undeclared-udf`. It makes no claim that this is the Tally namespace. The in-memory repair preserves the UDF element names, values, attributes and nesting. [Tally sample XML](https://help.tallysolutions.com/sample-xml/) · [Tally UDF export index reference](https://help.tallysolutions.com/article/DeveloperReference/faq/9242.html)

When a repair succeeds, the diagnostic metadata records its trigger QName, original parser position and strict reparse result. `original_response_sha256` hashes the exact HTTP bytes. `normalized_response_sha256` hashes the repaired UTF-8 XML supplied to the parser. Attestation continues to use the exact original bytes. The diagnostic JSON Lines contain fingerprints and structural metadata, without voucher values, narration or UDF contents.

## Live acceptance on the Tally computer

Run from the extracted Phase 4.2 ZIP directory with the Alton company open in TallyPrime. Use Python 3.12. The commands do not read a connector credential or upload anything to Supabase. If the Windows launcher is unavailable, use `python` after confirming it resolves to Python 3.12.

### March first, then both financial years

Use the previously verified wide, compact, typed date-variable strategy. Close or pause other extractors during the check. When needed, use the Tally Gateway **Alt+F2** period selector to make the appropriate financial year visible. Leave company settings and vouchers alone.

```powershell
py -3.12 -B .\connector.py --phase2 --job validate-history --date-variables wide --date-format compact-typed --from 2026-03-01 --to 2026-03-31 --diagnostic-dir .\tally-diagnostics
py -3.12 -B .\connector.py --phase2 --job validate-history --date-variables wide --date-format compact-typed --from 2025-04-01 --to 2026-03-31 --diagnostic-dir .\tally-diagnostics
py -3.12 -B .\connector.py --phase2 --job validate-history --date-variables wide --date-format compact-typed --from 2026-04-01 --to 2027-03-31 --diagnostic-dir .\tally-diagnostics
```

The March run checks the index, detail export and repeat index. Check `namespace_repair.applied` and `namespace_repair.strict_reparse` in the JSON Lines. Confirm both fingerprints differ for any response repaired. The FY runs also check voucher dates and GUID and MasterID uniqueness across monthly partitions. The validator checks numeric AlterIDs on the index and detail identities. It outputs parsing and reconciliation separately. Future months can parse as empty, but an empty month is not independently reconciled by that result.

After obtaining independent Tally counts and signed posting totals, repeat the relevant command with the appropriate private controls. The expected evidence format is keyed by month start. It contains integer `count`, signed strings `negative` and `positive`, and integer `unpriced` and `unknown_status` fields. Compare with the same optional and cancelled voucher settings. Month totals use canonical ordinary-voucher top-level ledger lines. The following example validates FY 2025–26:

```powershell
py -3.12 -B .\connector.py --phase2 --job validate-history --date-variables wide --date-format compact-typed --from 2025-04-01 --to 2026-03-31 --evidence 'C:\PrivateTally\FY2025-26-evidence.json'
```

The historical validation does not update ERP coverage. Neither the previously observed monthly counts nor the observed AlterIDs are built into sync logic. The literal-only standalone probe is not the historical validation path for this release.

### Incremental check

Restore the Tally Gateway scope used for the validated active collection probe. The incremental diagnostic preserves the no-date-variable PowerShell request, tests the exposed identities against an exclusive threshold, and verifies that the unfiltered baseline stayed stable.

```powershell
py -3.12 -B .\connector.py --phase2 --job diagnose-alter --after 35177 --diagnostic-dir .\tally-diagnostics
py -3.12 -B .\connector.py --phase2 --job diagnose-alter
```

Use `matches_expected` and `stable_baseline` for acceptance. Voucher counts and the maximum AlterID can change as the accounting team works.

### October and November report comparison

```powershell
py -3.12 -B .\connector.py --phase2 --job diagnose-reports --date-format compact-typed --from 2026-10-01 --to 2026-10-31 --compare-from 2026-11-01 --compare-to 2026-11-30 --diagnostic-dir .\tally-diagnostics
```

This checks structure for all nine reports and compares explicit period metadata where present. The `DSPPERIOD` labels remain structural evidence. Independently verify the displayed periods or as-of dates and signed amounts. Report format, count differences and hashes alone do not qualify financial figures.

### Private financial reconciliation

Keep both output files and the UI controls in an existing private directory. The first run captures local figures and exact fingerprints. Obtain expected dates and signed amounts from the actual Tally screens. Enter the matching reviewed fingerprint and the independent controls in the second command's input file.

```powershell
$private = 'C:\PrivateTally'
py -3.12 -B .\connector.py --phase2 --job reconcile-local --date-variables wide --date-format compact-typed --from 2026-11-01 --to 2026-11-30 --local-output (Join-Path $private 'November-extracted.json')
py -3.12 -B .\connector.py --phase2 --job reconcile-local --date-variables wide --date-format compact-typed --from 2026-11-01 --to 2026-11-30 --ui-controls (Join-Path $private 'November-ui-controls.json') --local-output (Join-Path $private 'November-compared.json')
```

The Phase 4 reconciliation schema remains the same. Period reports need verified start and end dates. Closing balances and outstandings use the verified as-of date. For grouped Sales Register, Purchase Register and Cash Flow, verify each signed DSP column against that report's UI and record its meaning. Stock quantities reconcile separately by unit. The local review generates candidates only when dates, controls and the exact fingerprint match. Explicit authorization of the report slug remains required for future report transfer. The private files are not shareable diagnostics.

For the full control field schema and transfer approval procedure, see the companion `PHASE4-REFERENCE.md`. Production installation and migration remain separate from live acceptance.
