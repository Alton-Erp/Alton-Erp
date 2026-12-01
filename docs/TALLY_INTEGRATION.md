# Read-only TallyPrime integration

The current release instructions are in [TallyPrime Phase 2](TALLY_PHASE2.md). This document covers the original snapshot connector and its recovery path.

**Accounts → TallyPrime** shows the latest published snapshot for Alton Hi-Tech Sanitary Ware Pvt. Ltd. It lists vouchers, ledgers, stock items, and stock groups. Voucher details display the returned ledger and inventory lines, and the list supports search, date filters, and current-page CSV/XLSX export. TallyPrime remains the accounting source of truth.

## Data flow and access

- The Windows connector sends fixed XML collection exports to `http://127.0.0.1:9000`. It checks the source company name and GUID `7e591c08-ef40-4a21-bff2-3b1a20b26ad8` before and after extraction. Tally's [XML collection reference](https://help.tallysolutions.com/understanding-tally-xml-tags/) describes the export protocol.
- The connector uploads over HTTPS to the `tally-ingest` Edge Function in **alton-manufacturing-erp**, Tokyo, project reference **srpeewjutlyruympdznc**. It authenticates with a dedicated randomly generated token. The function uses Supabase's runtime service-role key for the ingestion RPC.
- Staging tables live in the private schema with RLS and no direct API-role grants. The ERP uses its existing authenticated session and company membership checks. `tally.read` is initially assigned to `SUPER_ADMIN` and `ACCOUNTS_MANAGER`. The company mapping uses the ERP company code `ALTON`.
- The connector rebuilds the snapshot from 1 April 2025 through at least 31 March 2027 and extends it through the end of the current Indian financial year as time advances. It exports vouchers month by month and requires vouchers in both FY 2025–26 and FY 2026–27. Amount and quantity strings are shown as reported by Tally. This is a rolling extraction across a series of requests. For a reconciliation run, use a quiet period on the Tally host.
- A snapshot becomes visible after all batches and record counts are accepted. If a sync fails, users can still browse the last successful snapshot. Successful replacement removes the prior snapshot's records. Run metadata is retained for up to 30 days, plus the current published run. Staged runs expire after two hours and are cleared when the next run begins.
- The Tally tables have no posting rules, product mappings, or inventory merges. Keep port 9000 restricted to the local Tally host in Windows Firewall and at the network edge.

## Verify locally before rollout

```powershell
node --test tests/db/tally-readonly-check.mjs tests/unit/tally-ingest.test.ts
python -B -m unittest discover -s scripts/tally -p test_connector.py
npm run typecheck:edge
npm run build
```

On the Windows computer that runs TallyPrime, copy `scripts/tally/connector.py` into a directory writable only by the installation owner. Use a supported Python 3 installation and open the Alton company in TallyPrime. From that directory, run the check as the account that will run the scheduled task.

```powershell
python -B .\connector.py --check
```

The check uses only Tally's loopback endpoint and prints collection counts. Compare these with the Tally masters and Day Book for the same dates and voucher visibility settings. Previous checks found 1,128 ledgers, 2,655 accessible vouchers, and 2,618 stock items. Compare current per-year counts and inspect representative sales, purchase, payment, cancelled or optional vouchers and stock journals wherever available. Confirm the inventory group count directly in Tally.

## Production setup after approval

1. Verify the linked project is `srpeewjutlyruympdznc` and review the complete pending migration list. Apply `20261231091400_tally_readonly.sql` through the existing approved migration procedure. Confirm `private.tally_sources` contains the row mapped to ERP company `ALTON`.
2. Generate the connector token with `python -c "import secrets; print(secrets.token_hex(32))"` in a private terminal. Set `TALLY_CONNECTOR_TOKEN` as an Edge Function secret in the Tokyo project. Save the same token as the sole line of a file outside the repository on the Tally host. Restrict the file's Windows ACL to the task account and designated administrators. The task arguments contain the path to this file.
3. Deploy the Edge Function to the explicit project reference using `npx supabase functions deploy tally-ingest --project-ref srpeewjutlyruympdznc --no-verify-jwt`. The connector authenticates through its dedicated header, so Supabase's gateway JWT verification is disabled for this single function. Release the ERP frontend through its existing release workflow.
4. On the Tally host, run one sync manually with the absolute path to Python, the connector script, and the protected token file. A successful run prints the run ID and collection counts.

   ```powershell
   & 'C:\Path\To\python.exe' -B 'C:\AltonTally\connector.py' --token-file 'C:\AltonTallySecrets\connector.token'
   ```

5. In Windows Task Scheduler, use the same Python executable as the program. Set the script path and `--token-file` in the arguments. Choose an interval when TallyPrime and the company will be open. Configure “Do not start a new instance” and enable task history to capture failures. The console output contains run IDs, counts, and error summaries. Keep log files on the host if you configure output capture.
6. In the ERP, verify the published timestamp, both fiscal years, voucher detail, and a representative set of balances against Tally. Verify a user without `tally.read` cannot open the page or query its RPC.

## Operations

If the latest sync fails, use the Windows task result and connector output to check the failure stage. Verify that TallyPrime is open with the configured company and that the token matches the Edge Function secret. Run the local check to distinguish extraction from upload failures. Once the cause is corrected, a new run replaces the snapshot after successful completion. Rotate the file and Edge Function secret together. Pausing the Windows task stops refreshes and leaves the latest successful snapshot available under ERP permissions.
