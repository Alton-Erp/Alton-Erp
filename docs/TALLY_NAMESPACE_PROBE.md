# Alton TallyPrime namespace probe

Run directly from the extracted folder on the Tally computer. The probe connects only to `127.0.0.1:9000` and sends an XML voucher collection export for the Alton company. It uses no credentials or cloud calls and writes no response files. Output contains response metadata and XML names only. An exit code of 2 means at least one requested response failed.

With the Alton company open and FY 2025–26 visible, run:

```powershell
py -3.12 -B .\namespace_probe.py --from 2026-03-01 --to 2026-03-31 --bisect
py -3.12 -B .\namespace_probe.py --from 2026-03-01 --to 2026-03-31 --bisect --detail
```

The first command requests voucher headers. The second requests the connector's detail fields. Share the failed range, `parser_code`, `namespace_failure`, and the nearest successful range. The namespace information identifies the element or attribute QName, its prefix, and declaration names. Namespace URIs, response XML and financial values stay out of the output. If neither split reproduces an error that the full month shows, the probe identifies it as range-dependent.

The probe does not repair namespaces. A confirmed prefix and matching Tally declaration or authoritative URI are needed before a narrow repair can be validated.
