from datetime import date
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
import xml.etree.ElementTree as ET

import connector
import detail_batches
import phase2
import phase2_extract as extract
from tally_xml import UNBOUND_PREFIX, XmlResponseError
from test_phase42 import EXPANDED, LIST, MARCH, UDF, VOUCHER, envelope, strict_voucher
from test_phase43 import EXPECTED, fetched
from test_phase45 import DESCRIPTION_XML


SECOND = "UDF:_UDF_788538841.LIST"
NUMERIC_UDF = (
    '<UDF:_UDF_788538841.LIST INDEX="788538841">'
    '<UDF:_UDF_788538841 UDF:Flag="synthetic">\u0935\u093f\u0935\u0930\u0923</UDF:_UDF_788538841>'
    '</UDF:_UDF_788538841.LIST>'
)
BOOK = (date(2025, 4, 1), date(2027, 3, 31))
IDENTITY = {"fixture-guid-01": (73, 99, "2026-03-12")}


def company(name=connector.COMPANY, guid=connector.GUID, day="20250401"):
    return ET.fromstring(f"<COMPANY><NAME>{name}</NAME><GUID>{guid}</GUID>"
                         f"<BOOKSFROM>{day}</BOOKSFROM><STARTINGFROM>{day}</STARTINGFROM></COMPANY>")


class Phase46Tests(unittest.TestCase):
    def test_march_utf8_index_and_utf16_details_preserve_both_numeric_families_and_descriptions(self):
        encoded = envelope(VOUCHER + UDF + NUMERIC_UDF + DESCRIPTION_XML + "</VOUCHER>")
        traces = []

        def response(url, body, headers, **kwargs):
            self.assertEqual(url, connector.TALLY_URL)
            request = ET.fromstring(body)
            self.assertEqual(request.findtext("./BODY/DESC/STATICVARIABLES/SVCURRENTCOMPANY"), connector.COMPANY)
            charset = "utf-16" if request.findtext(".//FETCH") == extract.VOUCHER[1] else "utf-8"
            self.assertEqual(headers["Content-Type"], "UTF-16" if charset == "utf-16" else "text/xml; charset=utf-8")
            trace = kwargs["response_meta"]
            trace.update(http_status=200, http_charset=charset)
            traces.append(trace)
            return encoded.decode().encode("utf-16-le") if charset == "utf-16" else encoded

        reader = phase2.VoucherReader(BOOK, "wide", detail_options=detail_batches.DetailOptions(partition="identity"))
        with patch.object(connector, "post", side_effect=response):
            index = reader.index(MARCH)
            self.assertEqual(index, IDENTITY)
            row, = reader.details(MARCH, index)
        self.assertEqual([t["template"] for t in traces], ["phase2_voucher_index", "phase2_voucher_detail"])
        self.assertEqual(traces[0]["original_response_sha256"], sha256(encoded).hexdigest())
        self.assertNotEqual(traces[0]["original_response_sha256"], traces[0]["normalized_response_sha256"])
        self.assertEqual(traces[0]["normalized_response_sha256"], traces[1]["normalized_response_sha256"])
        self.assertIn(SECOND, traces[1]["namespace_repair"]["udf_qnames"])
        extensions = row["details"]["source_extensions"]
        new = next(item for item in extensions if item["tag"] == EXPANDED + "_UDF_788538841")
        self.assertEqual(new["text"], "\u0935\u093f\u0935\u0930\u0923")
        self.assertEqual(new["attributes"], [[EXPANDED + "Flag", "synthetic"]])
        self.assertEqual([line["amount"] for line in row["details"]["ledger_entries"]], ["-321.45", "321.45"])
        tags = [item["tag"] for item in extensions]
        self.assertLess(tags.index(EXPANDED + "_UDF_754984410.LIST"), tags.index(EXPANDED + "_UDF_788538841.LIST"))

    def test_numeric_scalar_can_trigger_repair_within_a_voucher(self):
        trace = {}
        root = strict_voucher(envelope(VOUCHER + "<UDF:_UDF_788538841>fixture</UDF:_UDF_788538841></VOUCHER>"), trace)
        self.assertEqual(trace["namespace_repair"]["trigger_qname"], "UDF:_UDF_788538841")
        self.assertEqual(root.find(".//" + EXPANDED + "_UDF_788538841").text, "fixture")

    def test_named_elements_and_invalid_numeric_spellings_rejected_after_approved_trigger(self):
        for tag in ("UDF:CUSTOM", "UDF:USERDESCRIPTION", "UDF:_UDF_.LIST", "UDF:_UDF_123.LIST.EXTRA",
                    "UDF:_UDF_-1", "UDF:_UDF_123.list", "UDF:_UDF_\u0967.LIST"):
            with self.subTest(tag=tag), self.assertRaises(XmlResponseError) as failure:
                strict_voucher(envelope(VOUCHER + UDF + f"<{tag}>fixture-secret</{tag}></VOUCHER>"))
            info = failure.exception.metadata
            self.assertEqual(info["parser_error"], "UdfCompatibilityScopeRejected")
            self.assertIn(tag, info["namespace_repair"]["unrecognized_udf_elements"])
            self.assertNotIn("fixture-secret", str(failure.exception))
            self.assertNotIn("normalized_response_sha256", info)

    def test_unknown_prefix_malformed_and_dtd_remain_blocking(self):
        for raw, code in (
            (envelope(VOUCHER + NUMERIC_UDF + "<OTHER:_UDF_22/></VOUCHER>"), UNBOUND_PREFIX),
            (envelope(VOUCHER + NUMERIC_UDF + "</OBJECT>"), None),
            (b'<!DOCTYPE ENVELOPE [<!ENTITY x SYSTEM "file:///fixture">]>'
             + envelope(VOUCHER + NUMERIC_UDF + "&x;</VOUCHER>"), None),
        ):
            with self.subTest(code=code), self.assertRaises(XmlResponseError) as failure:
                strict_voucher(raw)
            self.assertNotIn("normalized_response_sha256", failure.exception.metadata)
            if code:
                self.assertEqual(failure.exception.metadata["parser_code"], code)
        with self.assertRaises(XmlResponseError) as conflict:
            strict_voucher(envelope(VOUCHER + NUMERIC_UDF + "</VOUCHER>", ' xmlns:UDF="urn:a" xmlns:UDF="urn:b"'))
        self.assertEqual(conflict.exception.metadata["parser_error"], "ParseError")

    def test_only_trusted_voucher_requests_can_enable_repair(self):
        body = extract.powershell_request(35177)
        for template, request in (
            ("unreviewed", body),
            ("powershell_alter", body.replace(b">Export<", b">Import<")),
            ("powershell_alter", body.replace(connector.COMPANY.encode(), b"Different Company")),
        ):
            with (patch.object(connector, "post") as post, self.assertRaises(connector.SyncError)):
                connector.request_xml(request, template, "none", MARCH, allow_voucher_udf=True)
            post.assert_not_called()

    def test_old_cache_revision_is_not_reused_with_same_source_index(self):
        with TemporaryDirectory() as directory:
            cache = detail_batches.DetailCache(Path(directory) / "detail-cache.sqlite3")
            try:
                with patch.object(detail_batches, "DETAIL_SCHEMA", 3):
                    cache.load("march", ["utf-16"], EXPECTED)
                    cache.save("march", fetched(EXPECTED))
                self.assertEqual(cache.load("march", ["utf-16"], EXPECTED), {})
            finally:
                cache.close()

    def test_duplicate_company_guid_and_other_loaded_companies_hold_the_source(self):
        older = company("Synthetic older company", day="20240401")
        other = company("Synthetic second company", guid="other")
        for second in (older, other):
            with (patch.object(connector, "export", return_value=[company(), second]) as export,
                  self.assertRaisesRegex(connector.SyncError, "Multiple Tally companies")):
                connector.verify_company()
            export.assert_called_once_with("company")
        with patch.object(connector, "export", return_value=[company()]):
            connector.verify_company()
        with (patch.object(connector, "export", return_value=[company(day="20240401")]),
              self.assertRaisesRegex(connector.SyncError, "book date")):
            connector.verify_company()

    def test_final_company_check_blocks_incremental_publication_after_stable_index(self):
        queue = Mock()
        queue.pending.return_value = False
        queue.state.return_value = {"checkpoint": "99", "recovery": False, "revision": "fixture"}
        reader = Mock(bounds=MARCH)
        reader.incremental_details.return_value = fetched(IDENTITY)
        with (patch.object(phase2, "powershell_index", return_value=IDENTITY),
              patch.object(connector, "export", return_value=[company(), company("Synthetic older")]),
              patch.object(phase2, "cloud") as cloud, self.assertRaisesRegex(connector.SyncError, "Multiple")):
            phase2.incremental(queue, "fixture", reader, {}, MARCH[1])
        reader.incremental_details.assert_called_once()
        queue.enqueue.assert_not_called()
        queue.drain.assert_not_called()
        cloud.assert_not_called()

    def test_namespace_index_failure_never_advances_checkpoint(self):
        queue = Mock()
        queue.pending.return_value = False
        queue.state.return_value = {"checkpoint": "99", "recovery": False}
        error = XmlResponseError({"parser_code": UNBOUND_PREFIX, "template": "powershell_unfiltered"})
        with (patch.object(phase2, "powershell_index", side_effect=error),
              self.assertRaises(XmlResponseError)):
            phase2.incremental(queue, "fixture", Mock(), {}, MARCH[1])
        queue.enqueue.assert_not_called()
        queue.drain.assert_not_called()

    def test_private_voucher_audit_reports_identity_and_allocation_differences(self):
        row = extract.voucher_record(ET.fromstring(VOUCHER +
            '<ALLINVENTORYENTRIES.LIST><AMOUNT>-7.50</AMOUNT>'
            '<BATCHALLOCATIONS.LIST><AMOUNT>-7.50</AMOUNT></BATCHALLOCATIONS.LIST></ALLINVENTORYENTRIES.LIST>'
            '</VOUCHER>'), MARCH)
        observed = extract.voucher_audit([row], IDENTITY, {"Sales": [row]})
        expected = {
            "identities": [{"guid": "ui-only", "master_id": 74, "date": "2026-03-12"}],
            "by_voucher_type": {"Sales": {"count": 1, "negative": "-321.45", "positive": "321.45",
                                          "unpriced": 0, "unknown_status": 0, "cancelled": 0, "optional": 0}},
            "allocation_controls": {
                "ledger_entries": {"count": 2, "negative": "-321.45", "positive": "321.45", "unpriced": 0},
                "inventory_entries": {"count": 1, "negative": "-7.50", "positive": "0", "unpriced": 0},
                "inventory_entries.batch_allocations": {"count": 1, "negative": "-7.40", "positive": "0", "unpriced": 0},
            },
        }
        result = extract.compare_voucher_audit(observed, expected)
        self.assertFalse(result["matched"])
        self.assertEqual(result["missing_identities"], [("ui-only", 74, "2026-03-12")])
        self.assertEqual(result["unexpected_identities"], [("fixture-guid-01", 73, "2026-03-12")])
        self.assertEqual(result["differing_allocation_controls"], ["inventory_entries.batch_allocations"])
        self.assertEqual(result["differing_voucher_types"], [])

    def test_private_review_rechecks_company_before_writing_output(self):
        with TemporaryDirectory() as directory:
            out = Path(directory) / "private.json"
            args = SimpleNamespace(local_output=out, ui_controls=None, vouchers_only=True, report=None)
            with (patch.object(connector, "export", side_effect=[[company()], [company(), company("Synthetic older")]]),
                  patch.object(phase2, "validate_historical_partitions", return_value=[]),
                  self.assertRaisesRegex(connector.SyncError, "Multiple")):
                phase2.local_reconciliation(args, Mock(), MARCH)
            self.assertFalse(out.exists())


if __name__ == "__main__":
    unittest.main()
