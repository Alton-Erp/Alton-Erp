from datetime import date
from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch
import xml.etree.ElementTree as ET

import connector
import detail_batches
import phase2
import phase2_extract as extract
from tally_xml import UNBOUND_PREFIX, XmlResponseError, parse
from test_phase42 import COMPAT_URI, EXPANDED, LIST, MARCH, UDF, VOUCHER, envelope
from test_phase43 import EXPECTED, fetched


DESCRIPTION = "UDF:USERDESCRIPTION.LIST"
DESCRIPTION_XML = (
    '<UDF:USERDESCRIPTION.LIST DESC="Synthetic" UDF:Enabled="yes">'
    '<UDF:USERDESCRIPTION UDF:Lang="fixture">\u0935\u093f\u0935\u0930\u0923 &amp; \u6d4b\u8bd5'
    '</UDF:USERDESCRIPTION></UDF:USERDESCRIPTION.LIST>'
)


def fixture(extensions, attrs=""):
    item = (
        '<ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>\u0938\u093e\u092e\u093e\u0928</STOCKITEMNAME>'
        '<AMOUNT>-18.25</AMOUNT>' + extensions + '</ALLINVENTORYENTRIES.LIST>'
    )
    return envelope(VOUCHER + item + "</VOUCHER>", attrs).decode("utf-8").encode("utf-16-le")


def decode(body, trace=None, **options):
    trace = {} if trace is None else trace
    trace.update(http_status=200, http_charset="utf-16")
    return parse(body, "phase2_voucher_detail", trace, require_consistent_encoding=True,
                 allow_voucher_udf=True, **options)


class Phase45Tests(unittest.TestCase):
    def test_live_shape_recovers_bomless_utf16le_and_preserves_user_description(self):
        raw = fixture(DESCRIPTION_XML)
        with self.assertRaises(ET.ParseError) as direct:
            ET.fromstring(raw.decode("utf-16-le"))
        self.assertEqual(direct.exception.code, UNBOUND_PREFIX)
        trace = {}
        with self.assertLogs("tally.xml", level="INFO") as logs:
            root = decode(raw, trace)
        row, = connector.collection_nodes(root, "voucher")
        result = extract.voucher_record(row, MARCH)
        detail = result["details"]
        self.assertEqual((result["source_id"], result["master_id"], result["alter_id"], result["record_date"]),
                         ("fixture-guid-01", "73", "99", "2026-03-12"))
        self.assertEqual([line["amount"] for line in detail["ledger_entries"]], ["-321.45", "321.45"])
        self.assertEqual(detail["inventory_entries"], [{"item": "\u0938\u093e\u092e\u093e\u0928", "amount": "-18.25"}])
        extension = row.find(".//" + EXPANDED + "USERDESCRIPTION.LIST")
        self.assertEqual(extension.attrib, {"DESC": "Synthetic", EXPANDED + "Enabled": "yes"})
        self.assertEqual(extension[0].get(EXPANDED + "Lang"), "fixture")
        self.assertEqual(extension[0].text, "\u0935\u093f\u0935\u0930\u0923 & \u6d4b\u8bd5")
        self.assertIn(extension[0].text, [node["text"] for node in detail["source_extensions"]])
        repair = trace["namespace_repair"]
        self.assertEqual(repair["trigger_qname"], DESCRIPTION)
        self.assertTrue(repair["strict_reparse"])
        self.assertEqual(trace["encoding_source"], "byte_pattern")
        self.assertIsNone(trace["encoding_bom"])
        normalized = raw.decode("utf-16-le").replace("<ENVELOPE", f'<ENVELOPE xmlns:UDF="{COMPAT_URI}"', 1)
        self.assertEqual(trace["original_response_sha256"], sha256(raw).hexdigest())
        self.assertEqual(trace["normalized_response_sha256"], sha256(normalized.encode("utf-8")).hexdigest())
        diagnostic = json.dumps(trace, ensure_ascii=False) + repr(logs.output)
        for secret in (extension[0].text, "fixture-guid-01", "-321.45", "Synthetic"):
            self.assertNotIn(secret, diagnostic)

    def test_both_confirmed_forms_can_share_a_response_in_either_order(self):
        for first, second, trigger in ((UDF, DESCRIPTION_XML, LIST), (DESCRIPTION_XML, UDF, DESCRIPTION)):
            with self.subTest(trigger=trigger):
                trace = {}
                root = decode(fixture(first + second), trace)
                self.assertEqual(trace["namespace_repair"]["trigger_qname"], trigger)
                for qname in (LIST, DESCRIPTION):
                    self.assertIsNotNone(root.find(".//" + EXPANDED + qname.split(":")[1]))

    def test_existing_and_locally_shadowed_namespaces_keep_their_uri(self):
        trace = {}
        root = decode(fixture(DESCRIPTION_XML, ' xmlns:UDF="TallyUDF"'), trace)
        self.assertIsNotNone(root.find(".//{TallyUDF}USERDESCRIPTION.LIST"))
        self.assertNotIn("namespace_repair", trace)
        root = decode(fixture('<EXTRA xmlns:UDF="urn:fixture">' + DESCRIPTION_XML + "</EXTRA>" + UDF))
        self.assertIsNotNone(root.find(".//{urn:fixture}USERDESCRIPTION.LIST"))
        self.assertIsNotNone(root.find(".//" + EXPANDED + "_UDF_754984410.LIST"))

    def test_conflicting_declarations_and_compatibility_uri_aliases_are_rejected(self):
        for attrs, error in (
            (' xmlns:UDF="urn:a" xmlns:UDF="urn:b"', "ParseError"),
            (' xmlns:UDF=""', "ParseError"),
            (f' xmlns:OTHER="{COMPAT_URI}"', "UdfCompatibilityBindingConflict"),
        ):
            with self.subTest(error=error), self.assertRaises(XmlResponseError) as failure:
                decode(fixture(DESCRIPTION_XML, attrs))
            self.assertEqual(failure.exception.metadata["parser_error"], error)
            self.assertNotIn("normalized_response_sha256", failure.exception.metadata)

    def test_unknown_list_after_a_confirmed_element_is_reported_and_blocked(self):
        unexpected = "<UDF:UNREVIEWED.LIST>fixture-secret</UDF:UNREVIEWED.LIST>"
        with self.assertRaises(XmlResponseError) as failure:
            decode(fixture(DESCRIPTION_XML + unexpected))
        info = failure.exception.metadata
        self.assertEqual(info["parser_error"], "UdfCompatibilityScopeRejected")
        self.assertEqual(info["namespace_repair"]["unrecognized_udf_lists"], ["UDF:UNREVIEWED.LIST"])
        self.assertNotIn("fixture-secret", str(failure.exception))

    def test_unknown_prefix_malformed_xml_and_external_entities_still_fail(self):
        broken = fixture(DESCRIPTION_XML).decode("utf-16-le")
        cases = (
            (broken.replace("</VOUCHER>", "<OTHER:FIELD/></VOUCHER>"), "ParseError", UNBOUND_PREFIX),
            (broken.replace("</VOUCHER>", "</WRONG>"), "ParseError", None),
            (broken[:-12], "ParseError", None),
            ('<!DOCTYPE ENVELOPE [<!ENTITY x SYSTEM "file:///fixture">]>' + broken, "ForbiddenDtd", None),
        )
        for raw, category, code in cases:
            with self.subTest(category=category, code=code), self.assertRaises(XmlResponseError) as failure:
                decode(raw.encode("utf-16-le"))
            self.assertEqual(failure.exception.metadata["parser_error"], category)
            if code is not None:
                self.assertEqual(failure.exception.metadata["parser_code"], code)
                self.assertEqual(failure.exception.metadata["namespace_failure"]["unbound"][0]["prefix"], "OTHER")

    def test_phase44_cache_is_discarded_even_with_the_same_tally_index(self):
        with TemporaryDirectory() as directory:
            cache = detail_batches.DetailCache(Path(directory) / "detail-cache.sqlite3")
            try:
                with patch.object(detail_batches, "DETAIL_SCHEMA", 2):
                    self.assertEqual(cache.load("march", ["utf-16"], EXPECTED), {})
                    cache.save("march", fetched(EXPECTED))
                self.assertEqual(cache.load("march", ["utf-16"], EXPECTED), {})
                cache.save("march", fetched(EXPECTED))
                self.assertEqual(set(cache.load("march", ["utf-16"], EXPECTED)), set(EXPECTED))
            finally:
                cache.close()

    def test_unreviewed_namespace_isolated_by_identity_and_scope_remains_incomplete(self):
        options = detail_batches.DetailOptions(batch_size=4, partition="identity")
        calls = []

        def fetch(batch):
            calls.append(set(batch))
            if "b" in batch:
                decode(fixture(DESCRIPTION_XML + '<UDF:UNREVIEWED.LIST/>'))
            return fetched(batch)

        with self.assertRaises(XmlResponseError) as failure:
            detail_batches.collect_details(EXPECTED, options, fetch, Mock(), Mock())
        info = failure.exception.metadata
        self.assertIn({"b"}, calls)
        self.assertEqual(info["isolated_master_id"], 2)
        self.assertEqual(info["validated_detail_count"], 3)
        self.assertFalse(info["scope_complete"])
        self.assertIn("UDF:UNREVIEWED.LIST", info["blocked_namespace_qnames"])

    def test_unbound_namespace_isolated_to_day_and_cannot_advance_incremental_checkpoint(self):
        options = detail_batches.DetailOptions(batch_size=4, partition="date")
        reader = phase2.VoucherReader(MARCH, "wide", detail_options=options)
        queue = Mock()
        queue.pending.return_value = False
        queue.state.return_value = {"checkpoint": "31", "recovery": False}

        def fetch(_cutoff, _window, batch, **_options):
            if "b" in batch:
                decode(fixture(DESCRIPTION_XML + "<OTHER:FIELD/>"))
            return fetched(batch)

        with (patch.object(phase2, "powershell_index", return_value=EXPECTED),
              patch.object(phase2, "powershell_details", side_effect=fetch),
              patch.object(phase2, "cloud") as cloud, self.assertRaises(XmlResponseError) as failure):
            phase2.incremental(queue, "local fixture", reader, {}, date(2026, 3, 31))
        info = failure.exception.metadata
        self.assertEqual(info["isolated_range"], ["2026-03-03"])
        self.assertEqual(info["affected_batch_vouchers"], 2)
        self.assertIn("OTHER:FIELD", info["blocked_namespace_qnames"])
        self.assertNotIn("isolated_master_id", info)
        self.assertFalse(info["scope_complete"])
        queue.enqueue.assert_not_called()
        queue.drain.assert_not_called()
        cloud.assert_not_called()


if __name__ == "__main__":
    unittest.main()
