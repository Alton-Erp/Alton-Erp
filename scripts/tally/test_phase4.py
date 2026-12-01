from datetime import date
import hashlib
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
import xml.etree.ElementTree as ET

import connector
import namespace_probe
import phase2
import phase2_extract as extract
from report_controls import compare_controls
import reports
from tally_xml import UNBOUND_PREFIX, XmlResponseError, parse

OCT = (date(2026, 10, 1), date(2026, 10, 31))
NOV = (date(2026, 11, 1), date(2026, 11, 30))
BOTH = (OCT[0], NOV[1])
MARCH = (date(2026, 3, 1), date(2026, 3, 31))


def dsp_group(debit="-31.50", credit="11.50", closing="-20.00"):
    return (
        f"<DSPACCINFO><DSPDRAMT><DSPDRAMTA>{debit}</DSPDRAMTA></DSPDRAMT>"
        f"<DSPCRAMT><DSPCRAMTA>{credit}</DSPCRAMTA></DSPCRAMT>"
        f"<DSPCLAMT><DSPCLAMTA>{closing}</DSPCLAMTA></DSPCLAMT></DSPACCINFO>"
    )


def report_raw():
    return ("<ENVELOPE><DSPPERIOD>01-Oct-2026 to 31-Oct-2026</DSPPERIOD>"
            + dsp_group() + "<DSPPERIOD>01-Nov-2026 to 30-Nov-2026</DSPPERIOD>"
            + dsp_group("13.75", "-7.00", "6.75") + "</ENVELOPE>").encode()


def ui_sales(raw):
    return {
        "report": "sales_register", "sha256": hashlib.sha256(raw).hexdigest(),
        "period_basis": "period", "requested_period": ["2026-10-01", "2026-11-30"],
        "observed_period": ["2026-10-01", "2026-11-30"], "ui_totals_reconciled": True,
        "column_meanings": {"dsp_debit": "UI debit control", "dsp_credit": "UI credit control",
                            "dsp_closing": "UI closing control"},
        "controls": [
            {"metric": "column_dsp_debit", "field": "dsp_debit", "rows": "all", "expected": "-17.75"},
            {"metric": "column_dsp_credit", "field": "dsp_credit", "rows": "all", "expected": "4.50"},
            {"metric": "column_dsp_closing", "field": "dsp_closing", "rows": "all", "expected": "-13.25"},
            {"metric": "sales_total", "field": "dsp_closing", "rows": [1, 2], "expected": "13.25", "multiplier": -1},
        ],
    }


class Phase4Tests(unittest.TestCase):
    def test_namespace_failure_at_reported_line_and_column_remains_rejected(self):
        raw = (b'<ENVELOPE xmlns:Declared="urn:private-namespace"><HEADER><STATUS>1</STATUS></HEADER>\n'
               + b"\n" * 4921 + b"     <Missing:FIELD>private-value</Missing:FIELD></ENVELOPE>")
        with self.assertRaises(XmlResponseError) as error:
            parse(raw, "fixture")
        meta = error.exception.metadata
        self.assertEqual((meta["parser_code"], meta["parser_line"], meta["parser_column"]), (27, 4923, 5))
        self.assertEqual(meta["tally_status"], 1)
        self.assertEqual(meta["namespace_failure"]["unbound"],
                         [{"kind": "element", "qname": "Missing:FIELD", "prefix": "Missing"}])
        self.assertEqual(meta["namespace_failure"]["in_scope_namespace_declarations"], ["xmlns:Declared"])
        self.assertNotIn("private", str(error.exception))

    def test_namespace_attribute_qname_respects_scope_and_quoted_values(self):
        raw = (b'<ENVELOPE><NODE xmlns:Out="urn:x" Out:DECLARED="v"/>\n'
               b'<NODE xmlns:In="urn:y" In:DECLARED="v" NAME="private:attribute >" Out:MISSING="hidden"/>'
               b'</ENVELOPE>')
        with self.assertRaises(XmlResponseError) as error:
            parse(raw, "fixture")
        namespace = error.exception.metadata["namespace_failure"]
        self.assertEqual(namespace["unbound"], [{"kind": "attribute", "qname": "Out:MISSING", "prefix": "Out"}])
        self.assertEqual(namespace["encountered_namespace_declarations"], ["xmlns:In", "xmlns:Out"])
        self.assertEqual(namespace["in_scope_namespace_declarations"], ["xmlns:In"])
        self.assertNotIn("private", json.dumps(namespace))
        root = parse(b'<ENVELOPE xmlns:In="urn:y"><In:EXTENSION In:A="value">present</In:EXTENSION></ENVELOPE>', "fixture")
        self.assertEqual(root.find("{urn:y}EXTENSION").text, "present")

    def test_standalone_bisection_isolates_one_day(self):
        affected = date(2026, 3, 19)
        emitted = []

        def response(period, detail):
            result = {"requested_range": [day.isoformat() for day in period]}
            return ({**result, "parser_error": "ParseError", "parser_code": UNBOUND_PREFIX}
                    if period[0] <= affected <= period[1] else {**result, "rows": 2})

        with patch.object(namespace_probe, "probe", side_effect=response):
            self.assertEqual(namespace_probe.isolate(MARCH, bisect=True, emit=emitted.append), 2)
        self.assertIn({"requested_range": ["2026-03-19", "2026-03-19"],
                       "parser_error": "ParseError", "parser_code": UNBOUND_PREFIX}, emitted)
        self.assertEqual(ET.canonicalize(namespace_probe.build(MARCH, False)),
                         ET.canonicalize(extract.powershell_request(period=MARCH)))

    def test_dsp_grouping_preserves_signed_fields_and_qualifies_no_report_from_layout(self):
        raw = report_raw()
        for name in reports.DSP_REPORTS:
            with self.subTest(name=name):
                [(first, values), (second, _)] = reports.PARSERS[name](ET.fromstring(raw))
                self.assertEqual(first, "01-Oct-2026 to 31-Oct-2026")
                self.assertEqual(second, "01-Nov-2026 to 30-Nov-2026")
                self.assertEqual(tuple(values[key] for key in reports.DSP_FIELDS), ("-31.50", "11.50", "-20.00"))
                self.assertEqual(reports.parse_report(raw, name, BOTH)[0], [])
        with patch.object(reports, "native_response", return_value=(ET.fromstring(raw), raw)):
            shape, _ = reports.report_structure("cash_flow", BOTH)
        self.assertEqual(shape["dsp_period_texts"], ["01-Oct-2026 to 31-Oct-2026", "01-Nov-2026 to 30-Nov-2026"])
        self.assertNotIn("-31.50", json.dumps(shape))

    def test_ambiguous_dsp_groups_and_unsafe_period_text_are_rejected(self):
        for fragment in (dsp_group() + "<DSPPERIOD>Nov 2026</DSPPERIOD>",
                         "<DSPPERIOD>Nov 2026</DSPPERIOD>" + dsp_group() + dsp_group(),
                         "<DSPPERIOD>Private Customer</DSPPERIOD>" + dsp_group(),
                         "<DSPPERIOD>Nov 2026</DSPPERIOD><DSPPERIOD>Dec 2026</DSPPERIOD>" + dsp_group()):
            with self.subTest(fragment=fragment), self.assertRaises(connector.SyncError):
                reports.cash_flow(ET.fromstring(f"<ENVELOPE>{fragment}</ENVELOPE>"))
        self.assertIsNone(reports.safe_period_text("Private Customer 123"))

    def test_grouped_reports_require_independent_report_specific_controls_and_current_hash(self):
        raw = report_raw()
        proof = ui_sales(raw)
        rows, qualifier = reports.parse_report(raw, "sales_register", BOTH, proof)
        self.assertEqual(qualifier["status"], "verified")
        self.assertEqual(rows[0]["details"]["dsp_closing_meaning"], "UI closing control")
        self.assertEqual(reports.parse_report(raw, "purchase_register", BOTH, proof)[0], [])
        self.assertEqual(reports.parse_report(raw + b" ", "sales_register", BOTH, proof)[0], [])
        wrong = {**proof, "controls": [{**item, "expected": "999"} for item in proof["controls"]]}
        self.assertEqual(reports.parse_report(raw, "sales_register", BOTH, wrong)[0], [])
        unverified_sign = {**proof, "controls": [
            {**item, "multiplier": -1} if item["metric"] == "column_dsp_debit" else item for item in proof["controls"]
        ]}
        self.assertEqual(reports.parse_report(raw, "sales_register", BOTH, unverified_sign)[0], [])

    def test_as_of_evidence_and_stock_quantity_units(self):
        raw = b"<ENVELOPE><PAYABLE><BILLREF>1</BILLREF><OUTSTANDINGAMOUNT>-4</OUTSTANDINGAMOUNT></PAYABLE></ENVELOPE>"
        proof = {"report": "bills_payable", "sha256": hashlib.sha256(raw).hexdigest(), "ui_totals_reconciled": True,
                 "period_basis": "as_of", "requested_period": ["2026-11-01", "2026-11-30"],
                 "observed_as_of": "2026-11-30",
                 "controls": [{"metric": "payables", "field": "outstanding", "rows": "all", "expected": "-4"}]}
        rows, qualification = reports.parse_report(raw, "bills_payable", NOV, proof)
        self.assertEqual((len(rows), qualification["as_of"]), (1, "2026-11-30"))
        self.assertEqual(reports.parse_report(raw, "bills_payable", NOV, {**proof, "observed_as_of": "2026-11-29"})[0], [])
        stock = [("A", {"quantity": "12 Nos", "value": "13"}), ("B", {"quantity": "2 kg", "value": "5"})]
        with self.assertRaisesRegex(connector.SyncError, "units differ"):
            compare_controls("stock_summary", stock, {
                "controls": [{"metric": "stock_quantity", "field": "quantity", "rows": "all",
                              "expected": "14", "unit": "Nos"}]
            })

    def test_cross_month_partition_detects_reused_guid_and_master_id(self):
        for second in ({"g1": (2, 3, "2026-11-01")}, {"g2": (1, 4, "2026-11-01")}):
            reader = Mock()
            reader.index.side_effect = [{"g1": (1, 2, "2026-10-01")}, second]
            with self.assertRaisesRegex(connector.SyncError, "across monthly"):
                phase2.index_partitions(reader, [OCT, NOV])
            self.assertEqual([call.args[0] for call in reader.index.call_args_list], [OCT, NOV])

    def test_historical_holds_failed_month_and_allows_a_verified_partition(self):
        queue = Mock()
        queue.pending.return_value = False
        queue.state.return_value = {"coverage": {}, "revision": "0"}
        reader = Mock()
        reader.index.side_effect = [connector.SyncError("namespace"), {"v": (1, 4, "2026-11-01")}]
        rows = [{"source_id": "v", "alter_id": "4", "details": {
            "optional": False, "cancelled": False, "ledger_entries": [{"amount": "-4"}, {"amount": "4"}],
        }}]
        evidence = {"2026-11-01": extract.totals(rows)}
        with (
            patch.object(phase2, "historical_month", return_value=rows),
            patch.object(phase2, "verify_company"),
            self.assertRaisesRegex(connector.SyncError, "could not be validated"),
        ):
            phase2.historical(queue, "fixture", reader, BOTH, evidence)
        self.assertEqual(queue.enqueue.call_args.args[1]["month"], "2026-11-01")
        self.assertEqual(queue.enqueue.call_args.args[1]["evidence"], evidence)
        queue.enqueue.assert_called_once()

    def test_incremental_scope_guard_blocks_narrow_live_view_before_checkpoint_change(self):
        current = {"v": (1, 4, "2026-11-20")}
        queue = Mock()
        queue.pending.return_value = False
        queue.state.return_value = {"checkpoint": "0", "recovery": False}
        with (
            patch.object(phase2, "powershell_index", return_value=current),
            patch.object(phase2, "cloud") as cloud,
            self.assertRaisesRegex(connector.SyncError, "2026-10-01"),
        ):
            phase2.incremental(queue, "disconnected", Mock(bounds=BOTH),
                               {"2026-10-01": {"count": 1}}, date(2026, 11, 25))
        queue.enqueue.assert_not_called()
        cloud.assert_not_called()

    def test_local_reconciliation_writes_private_values_and_rejects_cached_ui_fingerprint(self):
        raw = report_raw()
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder) / "private.json"
            args = SimpleNamespace(local_output=out, ui_controls=None, report=["sales_register"], date_format="compact-typed")
            expired = {**ui_sales(raw), "sha256": "0" * 64}
            with (
                patch.object(phase2, "verify_company"),
                patch.object(phase2, "validate_historical_partitions", return_value=[]),
                patch.object(phase2, "native_response", return_value=(ET.fromstring(raw), raw)),
                patch.object(phase2, "load_config", return_value={"reports": {"sales_register": expired}}),
                patch.object(phase2, "cloud") as cloud,
                patch.object(phase2, "print_json") as output,
            ):
                self.assertEqual(phase2.local_reconciliation(args, Mock(), BOTH), 2)
            private = json.loads(out.read_text(encoding="utf-8"))
            self.assertIn("-31.50", json.dumps(private))
            self.assertFalse(private["attestations"])
            self.assertNotIn("-31.50", str(output.call_args))
            cloud.assert_not_called()

    def test_unauthorized_queued_native_report_is_not_transferred(self):
        with tempfile.TemporaryDirectory() as folder:
            queue = phase2.Queue(Path(folder) / "queue.sqlite3")
            scope = "report:trial_balance:2026-11-01:2026-11-30"
            try:
                queue.enqueue(scope, {"revision": "0"}, [{"kind": "report"}])
                with patch.object(phase2, "cloud", return_value={"status": "complete"}) as send:
                    queue.drain("local")
                    send.assert_not_called()
                    self.assertTrue(queue.pending(scope))
                    queue.authorized_reports = {"trial_balance"}
                    queue.drain("local")
                    send.assert_called_once()
                    self.assertFalse(queue.pending(scope))
            finally:
                queue.close()


if __name__ == "__main__":
    unittest.main()
