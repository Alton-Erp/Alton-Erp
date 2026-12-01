from datetime import date
from io import BytesIO
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError
import xml.etree.ElementTree as ET

import connector
import phase2
import phase2_extract as extract
import reports
from tally_xml import XmlResponseError, local_capture, parse


PERIOD = (date(2026, 11, 1), date(2026, 11, 30))
POWERSHELL_SCHEMA = f"""
<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>ERPVoucherCollection</ID></HEADER>
<BODY><DESC><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
<SVCURRENTCOMPANY>{connector.COMPANY}</SVCURRENTCOMPANY></STATICVARIABLES><TDL><TDLMESSAGE>
<COLLECTION NAME="ERPVoucherCollection" ISMODIFY="No"><TYPE>Voucher</TYPE>
<FETCH>GUID,MasterID,AlterID,Date,VoucherTypeName,VoucherNumber,IsCancelled,IsOptional</FETCH>
<FILTER>ERPAlterFilter</FILTER></COLLECTION>
<SYSTEM TYPE="Formulae" NAME="ERPAlterFilter">$AlterID &gt; 35177</SYSTEM>
</TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>
"""


class Phase3CompatibilityTests(unittest.TestCase):
    def test_python_reproduces_powershell_alter_structure(self):
        request = extract.powershell_request(cutoff=35177)
        self.assertEqual(ET.canonicalize(request, strip_text=True), ET.canonicalize(POWERSHELL_SCHEMA, strip_text=True))
        self.assertIn(b"$AlterID &gt; 35177", request)
        self.assertNotIn(b"SVFROMDATE", request)
        self.assertEqual(connector.TALLY_HEADERS, {"Content-Type": "text/xml; charset=utf-8"})
        self.assertEqual(ET.fromstring(extract.powershell_request()).findall(".//FILTER"), [])
        self.assertEqual(ET.fromstring(extract.powershell_request(period=PERIOD)).findtext(".//SYSTEM"),
                         '$Date >= $$Date:"01-Nov-2026" AND $Date <= $$Date:"30-Nov-2026"')

    def test_date_variable_formats_can_be_tested_independently(self):
        for style, text, attributes in (
            ("compact-typed", "20261101", {"TYPE": "Date"}), ("display-typed", "01-Nov-2026", {"TYPE": "Date"}),
            ("display-untyped", "01-Nov-2026", {}), ("compact-untyped", "20261101", {}),
        ):
            with self.subTest(style=style):
                root = ET.fromstring(connector.export_envelope("voucher", PERIOD, selection=PERIOD, date_format=style))
                node = root.find(".//SVFROMDATE")
                self.assertEqual((node.text, node.attrib), (text, attributes))

    def test_encodings_and_decimal_or_hexadecimal_sentinels(self):
        xml = '<ENVELOPE><LEDGERNAME>Å&#0004;&#x0004;é<![CDATA[&#4;]]></LEDGERNAME></ENVELOPE>'
        for encoding in ("utf-8-sig", "utf-16", "utf-16-le", "utf-16-be", "utf-32", "cp1252"):
            with self.subTest(encoding=encoding):
                metadata = {"http_charset": "cp1252"} if encoding == "cp1252" else {}
                result = parse(xml.encode(encoding), "fixture", metadata)
                self.assertEqual(result.findtext("LEDGERNAME"), "Åé&#4;")
                self.assertEqual(metadata["known_invalid_reference_count"], 2)

    def test_malformed_xml_diagnoses_without_arbitrary_repair_or_raw_values(self):
        document = b"<ENVELOPE>\n<HEADER><STATUS>1</STATUS></HEADER><LEDGERNAME>Secret Client&#4;&#3;</LEDGERNAME></ENVELOPE>"
        with self.assertRaises(XmlResponseError) as raised:
            parse(document, "fixture")
        meta = raised.exception.metadata
        self.assertEqual(meta["xml_root"], "ENVELOPE")
        self.assertEqual(meta["tally_status"], 1)
        self.assertEqual(meta["known_invalid_reference_count"], 1)
        self.assertEqual(meta["other_invalid_reference_count"], 1)
        self.assertEqual(meta["parser_line"], 2)
        self.assertIsInstance(meta["parser_column"], int)
        self.assertNotIn("Secret Client", str(raised.exception))
        with self.assertRaises(XmlResponseError) as dtd:
            parse(b'<!DOCTYPE ENVELOPE [<!ENTITY bad SYSTEM "file:///secret">]><ENVELOPE>&bad;</ENVELOPE>', "fixture")
        self.assertEqual(dtd.exception.metadata["parser_error"], "ForbiddenDtd")
        with self.assertRaises(XmlResponseError) as encoding:
            parse(b"<ENVELOPE>\xff</ENVELOPE>", "fixture")
        self.assertEqual(encoding.exception.metadata["parser_error"], "UnicodeDecodeError")

    def test_http_capture_is_structured_sanitized_and_local(self):
        raw = b"<ENVELOPE><HEADER><STATUS>-1</STATUS></HEADER><LINEERROR>Unknown report for Secret Client</LINEERROR></ENVELOPE>"
        error = HTTPError(connector.TALLY_URL, 400, "Secret reason", {"Content-Type": "text/xml; charset=utf-8"}, BytesIO(raw))
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            with patch.object(connector.OPENER, "open", side_effect=error) as transport:
                with local_capture(folder), self.assertRaises(XmlResponseError) as raised:
                    connector.request_xml(extract.powershell_request(period=PERIOD), "fixture", "none", PERIOD)
            metadata = raised.exception.metadata
            self.assertEqual(metadata["http_status"], 400)
            self.assertEqual(metadata["response_bytes"], len(raw))
            self.assertEqual(metadata["detected_encoding"], "utf-8")
            self.assertEqual(metadata["requested_range"], ["2026-11-01", "2026-11-30"])
            self.assertEqual(metadata["lineerror"]["category"], "collection_or_report")
            exported = next(folder.glob("*.jsonl")).read_text(encoding="utf-8")
            self.assertNotIn("Secret Client", exported)
            self.assertNotIn("Secret reason", exported)
            self.assertNotIn(connector.COMPANY, exported)
            request = json.loads(exported)["sanitized_request_xml"]
            self.assertEqual(ET.fromstring(request).findtext(".//SVCURRENTCOMPANY"), "[redacted]")
            self.assertIn("01-Nov-2026", ET.fromstring(request).findtext(".//SYSTEM"))
            self.assertEqual(transport.call_args.args[0].full_url, connector.TALLY_URL)

    def test_split_bill_records_and_report_metadata_without_values(self):
        raw = (b"<ENVELOPE><BILLFIXED><BILLDATE>1-Nov-26</BILLDATE><BILLREF>private-ref</BILLREF>"
               b"<BILLPARTY>private-customer</BILLPARTY></BILLFIXED><BILLCL>-15.21</BILLCL><BILLDUE>30-Nov-26</BILLDUE>"
               b"<CLIENTSECRET>private-text</CLIENTSECRET></ENVELOPE>")
        root = ET.fromstring(raw)
        for parser in (reports.bills_receivable, reports.bills_payable):
            [(label, row)] = parser(root)
            self.assertEqual(label, "private-ref")
            self.assertEqual(row["outstanding"], "-15.21")
            self.assertEqual(row["due_date"], "2026-11-30")
        self.assertEqual(reports.parse_report(raw, "bills_receivable", PERIOD)[0], [])
        with patch.object(reports, "native_response", return_value=(root, raw)):
            shape, _ = reports.report_structure("bills_receivable", PERIOD)
        self.assertIn("BILLCL", shape["amount_fields"])
        self.assertEqual(shape["row_count"], 1)
        for secret in ("private-ref", "private-customer", "-15.21", "CLIENTSECRET", "private-text"):
            self.assertNotIn(secret, json.dumps(shape))

    def test_empty_historical_month_without_evidence_never_advances_coverage(self):
        queue = Mock()
        queue.pending.return_value = False
        queue.state.return_value = {"coverage": {}, "revision": "0"}
        reader = Mock()
        reader.index.return_value = {}
        with patch.object(phase2, "historical_month", return_value=[]):
            phase2.historical(queue, "fixture", reader, PERIOD, {})
        queue.enqueue.assert_not_called()


if __name__ == "__main__":
    unittest.main()
