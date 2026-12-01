from datetime import date
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import xml.etree.ElementTree as ET

import connector
import phase2
import phase2_extract as extract
from tally_xml import UNBOUND_PREFIX, XmlResponseError, local_capture, parse


MARCH = (date(2026, 3, 1), date(2026, 3, 31))
LIST = "UDF:_UDF_754984410.LIST"
COMPAT_URI = "urn:alton:tallyprime:compat:undeclared-udf"
EXPANDED = "{" + COMPAT_URI + "}"
UDF = (
    f'<{LIST} INDEX="754984410" TYPE="String" UDF:Flag="yes">'
    '<UDF:_UDF_754984410 UDF:Unit="synthetic">Synthetic detail &amp; control</UDF:_UDF_754984410>'
    f'</{LIST}>'
)
VOUCHER = (
    '<VOUCHER><GUID>fixture-guid-01</GUID><MASTERID>73</MASTERID><ALTERID>99</ALTERID><DATE>20260312</DATE>'
    '<VOUCHERTYPENAME>Sales</VOUCHERTYPENAME><VOUCHERNUMBER>fixture-1</VOUCHERNUMBER>'
    '<ISCANCELLED>No</ISCANCELLED><ISOPTIONAL>No</ISOPTIONAL>'
    '<ALLLEDGERENTRIES.LIST><LEDGERNAME>Synthetic debit</LEDGERNAME><AMOUNT>-321.45</AMOUNT></ALLLEDGERENTRIES.LIST>'
    '<ALLLEDGERENTRIES.LIST><LEDGERNAME>Synthetic credit</LEDGERNAME><AMOUNT>321.45</AMOUNT></ALLLEDGERENTRIES.LIST>'
)


def envelope(content, root="", status="1"):
    return (
        f'<ENVELOPE{root}><HEADER><STATUS>{status}</STATUS></HEADER><BODY><DATA><COLLECTION>'
        + content + '</COLLECTION></DATA></BODY></ENVELOPE>'
    ).encode("utf-8")


def strict_voucher(raw, metadata=None):
    trace = metadata if metadata is not None else {}
    trace.update(http_status=200)
    return parse(raw, "synthetic_voucher_export", trace, allow_voucher_udf=True)


class Phase42Tests(unittest.TestCase):
    def test_exact_unbound_fixture_reparses_strictly_and_preserves_voucher_and_udf_tree(self):
        raw = envelope(VOUCHER + UDF + '<UDF:_UDF_788538841 UDF:Enabled="no">synthetic</UDF:_UDF_788538841></VOUCHER>')
        with self.assertRaises(ET.ParseError) as direct:
            ET.fromstring(raw)
        self.assertEqual(direct.exception.code, UNBOUND_PREFIX)
        trace = {}
        with self.assertLogs("tally.xml", level="INFO") as logged:
            root = strict_voucher(raw, trace)
        row, = connector.collection_nodes(root, "voucher")
        parsed = extract.voucher_record(row, MARCH)
        self.assertEqual((parsed["source_id"], parsed["master_id"], parsed["alter_id"]), ("fixture-guid-01", "73", "99"))
        self.assertEqual([item["amount"] for item in parsed["details"]["ledger_entries"]], ["-321.45", "321.45"])
        item = row.find(EXPANDED + "_UDF_754984410.LIST")
        self.assertEqual(item.attrib, {"INDEX": "754984410", "TYPE": "String", EXPANDED + "Flag": "yes"})
        self.assertEqual(item[0].tag, EXPANDED + "_UDF_754984410")
        self.assertEqual(item[0].text, "Synthetic detail & control")
        self.assertEqual(item[0].get(EXPANDED + "Unit"), "synthetic")
        self.assertEqual(row.find(EXPANDED + "_UDF_788538841").get(EXPANDED + "Enabled"), "no")
        self.assertEqual(trace["original_response_sha256"], hashlib.sha256(raw).hexdigest())
        expected = raw.replace(b"<ENVELOPE", f'<ENVELOPE xmlns:UDF="{COMPAT_URI}"'.encode(), 1)
        self.assertEqual(trace["normalized_response_sha256"], hashlib.sha256(expected).hexdigest())
        self.assertEqual(trace["namespace_repair"]["trigger_qname"], LIST)
        self.assertTrue(trace["namespace_repair"]["strict_reparse"])
        self.assertIsNone(trace["parser_error"])
        self.assertEqual(ET.fromstring(expected).find(".//" + EXPANDED + "_UDF_754984410.LIST")[0].text, item[0].text)
        safe_output = json.dumps(trace) + str(logged.output)
        for secret in ("fixture-guid-01", "Synthetic detail", "Synthetic debit", "-321.45"):
            self.assertNotIn(secret, safe_output)

    def test_existing_binding_and_nested_shadow_binding_are_preserved(self):
        valid = envelope(VOUCHER + UDF + "</VOUCHER>", ' xmlns:UDF="TallyUDF"')
        trace = {}
        parsed = strict_voucher(valid, trace)
        self.assertIsNotNone(parsed.find(".//{TallyUDF}_UDF_754984410.LIST"))
        self.assertNotIn("namespace_repair", trace)
        mixed = envelope(VOUCHER + '<EXTRA xmlns:UDF="urn:existing"><UDF:BOUND>fixture</UDF:BOUND></EXTRA>'
                         + UDF + "</VOUCHER>")
        parsed = strict_voucher(mixed)
        self.assertEqual(parsed.find(".//{urn:existing}BOUND").text, "fixture")
        self.assertIsNotNone(parsed.find(".//" + EXPANDED + "_UDF_754984410.LIST"))

    def test_repair_is_not_enabled_for_reports_or_unverified_transport(self):
        raw = envelope(VOUCHER + UDF + "</VOUCHER>")
        for allow, status in ((False, 200), (True, 400), (True, None)):
            with self.subTest(allow=allow, status=status), self.assertRaises(XmlResponseError) as raised:
                parse(raw, "fixture", {"http_status": status}, allow_voucher_udf=allow)
            self.assertEqual(raised.exception.metadata["parser_code"], UNBOUND_PREFIX)
            self.assertNotIn("namespace_repair", raised.exception.metadata)

    def test_unknown_first_qname_and_unknown_prefix_after_trigger_fail(self):
        for unknown in ("UDF:OTHER.LIST", "OTHER:_UDF_754984410.LIST"):
            with self.subTest(unknown=unknown), self.assertRaises(XmlResponseError) as raised:
                strict_voucher(envelope(VOUCHER + f"<{unknown}/>" + UDF + "</VOUCHER>"))
            self.assertNotIn("namespace_repair", raised.exception.metadata)
        with self.assertRaises(XmlResponseError) as raised:
            strict_voucher(envelope(VOUCHER + UDF + "<OTHER:FIELD/></VOUCHER>"))
        trace = raised.exception.metadata
        self.assertEqual(trace["namespace_failure"]["unbound"][0]["prefix"], "OTHER")
        self.assertEqual(trace["namespace_repair"]["trigger_qname"], LIST)
        self.assertFalse(trace["namespace_repair"]["applied"])
        self.assertNotIn("normalized_response_sha256", trace)

    def test_unsafe_scope_or_tally_status_is_rejected_after_reparse(self):
        cases = (envelope(UDF), envelope(VOUCHER + UDF + "</VOUCHER>", status="0"),
                 envelope(VOUCHER + UDF + "</VOUCHER>" + "<UDF:OUTSIDE/>"))
        for sample in cases:
            with self.subTest(), self.assertRaises(XmlResponseError) as raised:
                strict_voucher(sample)
            self.assertEqual(raised.exception.metadata["parser_error"], "UdfCompatibilityScopeRejected")
            self.assertFalse(raised.exception.metadata["namespace_repair"]["applied"])

    def test_dtd_and_external_entity_remain_rejected_before_compatibility(self):
        raw = (
            b'<!DOCTYPE ENVELOPE [<!ENTITY fixture SYSTEM "file:///fixture-private">]>'
            + envelope(VOUCHER + UDF + "&fixture;</VOUCHER>")
        )
        with self.assertRaises(XmlResponseError) as raised:
            strict_voucher(raw)
        self.assertEqual(raised.exception.metadata["parser_error"], "ForbiddenDtd")
        self.assertNotIn("fixture-private", str(raised.exception))
        self.assertNotIn("namespace_repair", raised.exception.metadata)

    def test_truncation_and_malformed_xml_after_trigger_still_fail(self):
        raw = envelope(VOUCHER + UDF + "</VOUCHER>")
        for sample in (raw[:-8], raw.replace(b"</VOUCHER>", b"</WRONG>"), raw.replace(b"</VOUCHER>", b"&bad;</VOUCHER>")):
            with self.subTest(), self.assertRaises(XmlResponseError) as raised:
                strict_voucher(sample)
            self.assertNotEqual(raised.exception.metadata["parser_code"], UNBOUND_PREFIX)
            self.assertFalse(raised.exception.metadata["namespace_repair"]["applied"])

    def test_encoding_conflict_and_raw_or_normalized_size_limits_fail(self):
        raw = envelope(VOUCHER + UDF + "</VOUCHER>")
        conflict = b'<?xml version="1.0" encoding="UTF-8"?>' + raw
        with self.assertRaises(XmlResponseError) as raised:
            strict_voucher(conflict, {"http_charset": "cp1252"})
        self.assertTrue(raised.exception.metadata["encoding_conflict"])
        self.assertNotIn("namespace_repair", raised.exception.metadata)
        for limit, reason in ((len(raw) - 1, "ResponseTooLarge"), (len(raw), "NormalizedResponseTooLarge")):
            with patch("tally_xml.MAX_XML_BYTES", limit), self.assertRaises(XmlResponseError) as raised:
                strict_voucher(raw)
            self.assertEqual(raised.exception.metadata["parser_error"], reason)

    def test_wide_index_and_details_use_shared_repair_and_capture_safe_fingerprints(self):
        raw = envelope(VOUCHER + UDF + "</VOUCHER>")

        def respond(_url, _body, headers, *, timeout, limit, service, attempts, response_meta):
            utf16 = headers["Content-Type"] == "UTF-16"
            payload = raw.decode("utf-8").encode("utf-16-le") if utf16 else raw
            charset = "utf-16" if utf16 else "utf-8"
            response_meta.update(http_status=200, content_type=f"text/xml; charset={charset}", http_charset=charset,
                                 response_bytes=len(payload))
            return payload

        reader = phase2.VoucherReader((date(2025, 4, 1), date(2027, 3, 31)), "wide", "compact-typed")
        with tempfile.TemporaryDirectory() as directory, patch.object(connector, "post", side_effect=respond) as post:
            with local_capture(Path(directory)):
                index = reader.index(MARCH)
                details = reader.details(MARCH, index)
            self.assertEqual(index, {"fixture-guid-01": (73, 99, "2026-03-12")})
            self.assertEqual(details[0]["details"]["ledger_entries"][0]["amount"], "-321.45")
            for call in post.call_args_list:
                self.assertEqual(call.args[0], connector.TALLY_URL)
                request = ET.fromstring(call.args[1])
                self.assertEqual(request.findtext(".//SVFROMDATE"), "20250401")
                self.assertEqual(request.find(".//SVFROMDATE").get("TYPE"), "Date")
            logs = [json.loads(line) for line in next(Path(directory).glob("*.jsonl")).read_text().splitlines()]
            self.assertEqual([entry["template"] for entry in logs],
                             ["phase2_voucher_index", "phase2_voucher_index", "phase2_voucher_detail"])
            self.assertTrue(all(entry["namespace_repair"]["applied"] for entry in logs))
            self.assertTrue(all(entry["original_response_sha256"] != entry["normalized_response_sha256"] for entry in logs))
            self.assertEqual([entry["request_encoding"] for entry in logs], ["utf-8", "utf-8", "utf-16"])
            self.assertNotIn("Synthetic detail", json.dumps(logs))


if __name__ == "__main__":
    unittest.main()
