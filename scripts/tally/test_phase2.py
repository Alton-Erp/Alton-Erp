from datetime import date
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch
import xml.etree.ElementTree as ET

import connector
import phase2
import phase2_extract as extract
import reports


PERIOD = (date(2026, 11, 1), date(2026, 11, 30))
REPORT_XML = {
    "profit_loss": "<DSPACCNAME><DSPDISPNAME>Sales</DSPDISPNAME></DSPACCNAME><PLAMT><PLAMTA>-123.45</PLAMTA></PLAMT>",
    "balance_sheet": "<BSNAME><DSPDISPNAME>Assets</DSPDISPNAME></BSNAME><BSAMT><BSMAINAMT>55.10</BSMAINAMT></BSAMT>",
    "trial_balance": "<DSPACCNAME><DSPDISPNAME>Sales</DSPDISPNAME></DSPACCNAME>"
                     "<DSPACCINFO><DSPCLDRAMT><DSPCLDRAMTA>-99.01</DSPCLDRAMTA></DSPCLDRAMT></DSPACCINFO>",
    "stock_summary": "<STOCKITEM><NAME>Item</NAME><CLOSINGQTY>2 pcs</CLOSINGQTY><CLOSINGVALUE>1.23</CLOSINGVALUE></STOCKITEM>",
    "bills_receivable": "<RECEIVABLE><BILLREF>R01</BILLREF><DUEDATE>20261120</DUEDATE>"
                        "<OUTSTANDINGAMOUNT>4.50</OUTSTANDINGAMOUNT></RECEIVABLE>",
    "bills_payable": "<PAYABLE><BILLREF>P01</BILLREF><OUTSTANDINGAMOUNT>-4.50</OUTSTANDINGAMOUNT></PAYABLE>",
    "sales_register": "<SALESROW><VOUCHERNUMBER>S1</VOUCHERNUMBER><DATE>20261130</DATE><AMOUNT>100</AMOUNT></SALESROW>",
    "purchase_register": "<PURCHASEROW><VOUCHERNUMBER>P1</VOUCHERNUMBER><DATE>20261130</DATE><AMOUNT>-100</AMOUNT></PURCHASEROW>",
    "cash_flow": "<CASHFLOWROW><NAME>Nov</NAME><INFLOW>12.00</INFLOW><OUTFLOW>-3.00</OUTFLOW></CASHFLOWROW>",
}
OBSERVED = "<REPORTPERIOD><FROMDATE>20261101</FROMDATE><TODATE>20261130</TODATE></REPORTPERIOD>"


class Phase2ConnectorTests(unittest.TestCase):
    def test_known_sentinel_and_unexpected_malformed_content(self):
        root = connector.parse_xml(b"<VALUE>a&#4;b<![CDATA[&#4;]]></VALUE>", "fixture")
        self.assertEqual(root.text, "ab&#4;")
        for payload in (b"<VALUE>a&#3;b</VALUE>", b"<VALUE>&broken;</VALUE>", b"<VALUE>\x00</VALUE>"):
            with self.subTest(payload=payload), self.assertRaises(connector.SyncError):
                connector.parse_xml(payload, "fixture")

    def test_explicit_bounds_and_read_only_requests(self):
        root = ET.fromstring(connector.export_envelope("voucher", PERIOD, collection_spec=extract.VOUCHER,
                                                      selection=PERIOD, extra_filter=(29, 40)))
        self.assertEqual(root.findtext("HEADER/TALLYREQUEST"), "Export")
        self.assertEqual(root.findtext("HEADER/TYPE"), "Collection")
        formula = root.findtext(".//SYSTEM")
        self.assertIn('$Date >= $$Date:"01-Nov-2026"', formula)
        self.assertIn('$Date <= $$Date:"30-Nov-2026"', formula)
        self.assertIn("$AlterID > 29 AND $AlterID <= 40", formula)
        for key, report in reports.REPORTS.items():
            request = ET.fromstring(reports.native_request(key, PERIOD))
            self.assertEqual(request.findtext("HEADER/TALLYREQUEST"), "Export")
            self.assertEqual(request.findtext("HEADER/ID"), report)
            self.assertNotEqual(report, "Day Book")

    def test_nested_allocations_stay_out_of_reconciliation_totals(self):
        node = ET.fromstring("""<VOUCHER><GUID>g-1</GUID><MASTERID>1</MASTERID><ALTERID>42</ALTERID>
          <DATE>20261130</DATE><VOUCHERNUMBER>01</VOUCHERNUMBER><VOUCHERTYPENAME>Custom Sales</VOUCHERTYPENAME>
          <ISCANCELLED>No</ISCANCELLED><ISOPTIONAL>No</ISOPTIONAL><TDSSECTION>194C</TDSSECTION>
          <ALLLEDGERENTRIES.LIST><LEDGERNAME>Debtor</LEDGERNAME><AMOUNT>-5.01</AMOUNT>
            <BILLALLOCATIONS.LIST><NAME>01</NAME><AMOUNT>-5.01</AMOUNT></BILLALLOCATIONS.LIST>
            <CATEGORYALLOCATIONS.LIST><CATEGORY>Department</CATEGORY><COSTCENTREALLOCATIONS.LIST>
              <NAME>Factory</NAME><AMOUNT>-5.01</AMOUNT></COSTCENTREALLOCATIONS.LIST></CATEGORYALLOCATIONS.LIST>
          </ALLLEDGERENTRIES.LIST>
          <ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>Tap</STOCKITEMNAME><ACTUALQTY>-1 pcs</ACTUALQTY>
            <ACCOUNTINGALLOCATIONS.LIST><LEDGERNAME>Sales</LEDGERNAME><AMOUNT>5.01</AMOUNT></ACCOUNTINGALLOCATIONS.LIST>
            <BATCHALLOCATIONS.LIST><GODOWNNAME>Factory</GODOWNNAME><BATCHNAME>B1</BATCHNAME><AMOUNT>5.01</AMOUNT>
            </BATCHALLOCATIONS.LIST>
          </ALLINVENTORYENTRIES.LIST>
        </VOUCHER>""")
        row = extract.voucher_record(node, PERIOD)
        details = row["details"]
        self.assertEqual(row["alter_id"], "42")
        self.assertEqual(row["category"], "Custom Sales")
        self.assertEqual(details["tax"]["tds_section"], "194C")
        self.assertEqual(details["ledger_entries"][0]["bill_allocations"][0]["amount"], "-5.01")
        cost = details["ledger_entries"][0]["cost_categories"][0]["cost_centres"][0]
        self.assertEqual(cost["name"], "Factory")
        self.assertEqual(details["inventory_entries"][0]["batch_allocations"][0]["godown"], "Factory")
        self.assertEqual(extract.totals([row]), {
            "count": 1, "negative": "-5.01", "positive": "0", "unpriced": 0, "unknown_status": 0,
        })

    def test_all_native_reports_need_independent_period_evidence(self):
        for key, fragment in REPORT_XML.items():
            with self.subTest(key=key):
                raw = f"<ENVELOPE>{OBSERVED}{fragment}</ENVELOPE>".encode()
                rows, qualification = reports.parse_report(raw, key, PERIOD)
                self.assertEqual(qualification["status"], "verified")
                self.assertEqual(len(rows), 1)
                raw_unproven = f"<ENVELOPE><BODY><DESC><STATICVARIABLES>{OBSERVED}</STATICVARIABLES></DESC></BODY>{fragment}</ENVELOPE>".encode()
                rows, qualification = reports.parse_report(raw_unproven, key, PERIOD)
                # Explicit response markers outside report metadata, including nested echoes, are excluded.
                self.assertEqual(qualification["status"], "unavailable")
                self.assertEqual(rows, [])

    def test_report_attestation_pins_exact_bytes_and_date_filter(self):
        fragment = REPORT_XML["sales_register"]
        raw = f"<ENVELOPE>{fragment}</ENVELOPE>".encode()
        digest = hashlib.sha256(raw).hexdigest()
        proof = {"report": "sales_register", "sha256": digest, "period_basis": "period",
                 "requested_period": ["2026-11-01", "2026-11-30"], "observed_period": ["2026-11-01", "2026-11-30"],
                 "controls": [{"metric": "sales_total", "field": "amount", "rows": [1], "expected": "100"}]}
        self.assertEqual(reports.parse_report(raw, "sales_register", PERIOD, proof)[1]["status"], "unavailable")
        proof["ui_totals_reconciled"] = True
        self.assertEqual(reports.parse_report(raw, "sales_register", PERIOD, proof)[1]["status"], "verified")
        self.assertEqual(reports.parse_report(raw + b" ", "sales_register", PERIOD, proof)[1]["status"], "unavailable")
        raw_outside = f"<ENVELOPE>{OBSERVED}{fragment.replace('20261130', '20261201')}</ENVELOPE>".encode()
        self.assertEqual(reports.parse_report(raw_outside, "sales_register", PERIOD)[1]["status"], "unavailable")

    def test_duplicate_and_out_of_period_identity_fails(self):
        node = ET.fromstring("<VOUCHER><GUID>a</GUID><MASTERID>1</MASTERID><ALTERID>42</ALTERID><DATE>20261130</DATE></VOUCHER>")
        with patch.object(extract, "collection", return_value=[node, node]), self.assertRaisesRegex(connector.SyncError, "Duplicate"):
            extract.vouchers_index(PERIOD, PERIOD)
        with patch.object(extract, "collection", return_value=[node]), self.assertRaisesRegex(connector.SyncError, "AlterID"):
            extract.vouchers_index(PERIOD, PERIOD, (1, 41))

    def test_incremental_rechecks_equal_ids_and_rejects_concurrent_changes(self):
        reader = phase2.VoucherReader(PERIOD, "wide", detail_options=phase2.DetailOptions(partition="identity"))
        queue = Mock()
        queue.pending.return_value = False
        queue.state.return_value = {"recovery": False, "checkpoint": "42", "revision": "10"}
        live = {"old": (1, 41, "2026-11-30"), "tie": (2, 42, "2026-11-30"), "new": (3, 44, "2026-11-30")}
        changed = {"tie": live["tie"], "new": live["new"]}
        with (
            patch.object(phase2, "powershell_index", side_effect=[live, changed, {**live, "new": (3, 45, "2026-11-30")}]) as index,
            patch.object(phase2, "powershell_details", return_value=[
                {"source_id": guid, "master_id": str(identity[0]), "alter_id": str(identity[1]), "record_date": identity[2]}
                for guid, identity in changed.items()
            ]) as details,
            self.assertRaisesRegex(connector.SyncError, "checkpoint was retained"),
        ):
            phase2.incremental(queue, "fixture", reader, {}, date(2026, 11, 30))
        self.assertEqual([call.args for call in index.call_args_list], [(), (41,), ()])
        details.assert_called_once_with(41, PERIOD, changed, master_ids=[2, 3],
                                        transport=reader.detail_options.request_options())
        queue.enqueue.assert_not_called()

    def test_date_strategy_retains_explicit_filters(self):
        reader = phase2.VoucherReader((date(2025, 4, 1), date(2027, 3, 31)), "none")
        with patch.object(phase2, "vouchers_index", return_value={}) as index:
            reader.index(PERIOD)
        index.assert_called_once_with(reader.bounds, PERIOD, None, use_variables=False,
                                      date_format="compact-typed", scope_strategy="none")

    def test_diagnostics_use_local_exports_and_do_not_need_erp(self):
        identity = {"a": (1, 42, "2026-11-30")}
        with (
            patch.object(phase2, "verify_company"),
            patch.object(phase2, "vouchers_index", return_value=identity),
            patch.object(phase2, "powershell_index", side_effect=lambda cutoff=None, period=None: identity if cutoff is None else {}),
            patch.object(phase2, "cloud") as cloud,
            patch("builtins.print") as output,
        ):
            self.assertEqual(phase2.main(["--job", "diagnose-alter"]), 0)
            self.assertEqual(json.loads(output.call_args.args[0])["maximum_alter_id"], 42)
            self.assertEqual(phase2.main(["--job", "diagnose-history", "--from", "2026-11-30", "--to", "2026-11-30"]), 0)
        cloud.assert_not_called()

    def test_pending_transfer_survives_reopen_and_keeps_transfer_identity(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "queue.sqlite3"
            queue = phase2.Queue(path)
            queue.enqueue("vouchers", {"revision": "0", "mode": "incremental"}, [{"kind": "voucher"}])
            with patch.object(phase2, "cloud", side_effect=connector.SyncError("offline")):
                queue.drain("fixture")
            before = queue.connection.execute("select transfer,retries,retry_at from queued").fetchone()
            queue.close()
            queue = phase2.Queue(path)
            seen = []
            def receive(_, body):
                seen.append(body)
                return {"status": "complete" if body["action"] == "commit" else "staged"}
            with patch.object(phase2, "cloud", side_effect=receive):
                queue.drain("fixture", force=True)
            self.assertEqual([item["action"] for item in seen], ["begin", "part", "commit"])
            self.assertTrue(all(item["transfer"] == before[0] for item in seen))
            self.assertEqual(before[1], 1)
            self.assertFalse(queue.pending("vouchers"))
            queue.close()

    @unittest.skipUnless(os.name == "nt", "Windows DPAPI is required")
    def test_windows_dpapi_round_trip_uses_the_current_account(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "fixture.dpapi"
            command = ("$ErrorActionPreference='Stop'; ('a'*64) | ConvertTo-SecureString -AsPlainText -Force | "
                       "ConvertFrom-SecureString | Set-Content -LiteralPath $env:ALTON_TALLY_TEST_FILE -Encoding ASCII")
            subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command],
                           env={**os.environ, "ALTON_TALLY_TEST_FILE": str(path)}, capture_output=True, check=True, timeout=20)
            self.assertNotIn("a" * 64, path.read_text(encoding="ascii"))
            self.assertEqual(phase2.credential(path), "a" * 64)


if __name__ == "__main__":
    unittest.main()
