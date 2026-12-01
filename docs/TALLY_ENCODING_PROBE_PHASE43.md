# Phase 4.3 Tally encoding probe

Use this read-only package on the Tally computer with the Alton company and the historical financial period visible. It sends the wide, compact, typed full-detail export to `127.0.0.1:9000`. It prints JSON metadata, writes no files and uses no ERP credentials.

```powershell
py -3.12 -B .\encoding_probe.py --from 2026-03-01 --to 2026-03-31 --request-encoding compare
```

The UTF-8 request reproduces the existing connector settings. The UTF-16 request sends matching Unicode bytes with a BOM and TallyHelp's documented `Content-Type: UTF-16`. The probe reports the independently detected **response** encoding. Tally can return valid UTF-8 in response to a UTF-16 request. Verify the decoded content and identity counts before changing worker settings. [TallyHelp HTTP integration prerequisites](https://help.tallysolutions.com/pre-requisites-for-integrations/)

Share only the JSON metadata. The hex fields contain the minimum offending decoder span and, for invalid continuation, the rejected next byte. The probe emits no surrounding text, accounting values, invoice references, names or raw responses. Valid UTF-8 sequences elsewhere alongside invalid bytes show a conflict with a uniform UTF-8 interpretation. They do not identify the other encoding or establish that the source is mixed. Exit code 2 means at least one requested variant failed.

After the bounded connector isolates a voucher, pass its internal numeric MasterID with `--master-id` and the corresponding date range to compare just that voucher. The report checks the returned identity and leaves the MasterID out of its JSON output.
