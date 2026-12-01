import codecs
from datetime import date
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch
import xml.etree.ElementTree as ET

import connector
import detail_batches
from namespace_probe import build
import phase2
import phase2_extract as extract
from tally_xml import MAX_XML_BYTES, SyncError, XmlResponseError, parse
from test_phase43 import MARCH, envelope, fetched, voucher_xml


BOOK = (date(2025, 4, 1), date(2027, 3, 31))
EXPECTED = {"synthetic-guid": (42, 685, "2026-03-10")}
UTF8 = envelope(voucher_xml()).encode("utf-8")
UTF16 = UTF8.decode("utf-8").encode("utf-16-le")
INVALID_UTF8 = UTF8.replace(b"</STOCKITEMNAME>", b"\xbe</STOCKITEMNAME>")


def wire_response(raw, charset, options):
    options["response_meta"].update(http_status=200, http_charset=charset, response_bytes=len(raw))
    return raw


class Phase44Tests(unittest.TestCase):
    def test_wide_utf16_detail_is_byte_for_byte_equivalent_to_the_probe(self):
        reader = phase2.VoucherReader(BOOK, "wide", detail_options=detail_batches.DetailOptions(partition="identity"))

        def respond(url, body, headers, **options):
            self.assertEqual(url, connector.TALLY_URL)
            self.assertEqual(headers, {"Content-Type": "UTF-16"})
            self.assertTrue(body.startswith(codecs.BOM_UTF16_LE))
            self.assertEqual(body, build(MARCH, True, BOOK, 42).decode("utf-8").encode("utf-16"))
            self.assertEqual(options["limit"], 8 * 1024 * 1024)
            self.assertEqual(options["attempts"], 1)
            return wire_response(UTF16, "utf-16", options)

        with patch.object(connector, "post", side_effect=respond) as post:
            self.assertEqual(reader.details(MARCH, EXPECTED)[0]["master_id"], "42")
        post.assert_called_once()
        self.assertEqual(reader.detail_options.batch_size, 12)

    def test_bomless_utf16_preserves_voucher_and_nested_allocations_after_strict_repair(self):
        entry = voucher_xml(
            '<UDF:_UDF_754984410.LIST FLAG="ok">\u092e\u0942\u0932\u094d\u092f&#4;'
            '<UDF:_UDF_754984410>caf\u00e9&#x4;</UDF:_UDF_754984410></UDF:_UDF_754984410.LIST>')
        entry = entry.replace("</ALLLEDGERENTRIES.LIST>",
                              "<TDSALLOCATIONS.LIST><TAXAMOUNT>-1.50</TAXAMOUNT></TDSALLOCATIONS.LIST>"
                              "</ALLLEDGERENTRIES.LIST>")
        entry = entry.replace("</ALLINVENTORYENTRIES.LIST>",
                              "<RATEDETAILS.LIST><TAXAMOUNT>1.50</TAXAMOUNT></RATEDETAILS.LIST>"
                              "</ALLINVENTORYENTRIES.LIST>")
        raw = envelope(entry).encode("utf-16-le")
        meta = {"http_status": 200, "http_charset": "utf-16"}
        root = parse(raw, "detail", meta, allow_voucher_udf=True, require_consistent_encoding=True)
        row, = extract.match_details(connector.collection_nodes(root, "voucher"), MARCH, EXPECTED)
        ledger, = row["details"]["ledger_entries"]
        item, = row["details"]["inventory_entries"]
        baseline = extract.voucher_record(ET.fromstring(voucher_xml()), MARCH)["details"]
        self.assertEqual(row["details"]["narration"], baseline["narration"])
        self.assertEqual(ledger["ledger"], baseline["ledger_entries"][0]["ledger"])
        self.assertEqual(item["item"], baseline["inventory_entries"][0]["item"])
        self.assertEqual((ledger["amount"], item["amount"], item["actual_quantity"]), ("-12.25", "12.25", "2 nos"))
        self.assertEqual(ledger["bill_allocations"][0]["amount"], "-12.25")
        self.assertEqual(ledger["tds_allocations"][0]["tax_amount"], "-1.50")
        self.assertEqual(item["gst_rates"][0]["tax_amount"], "1.50")
        extensions = row["details"]["source_extensions"]
        self.assertTrue(any(value["text"] == "caf\u00e9" and value["tag"].endswith("}_UDF_754984410") for value in extensions))
        self.assertEqual(meta["detected_encoding"], "utf-16-le")
        self.assertEqual(meta["encoding_source"], "byte_pattern")
        self.assertIsNone(meta["encoding_bom"])
        self.assertFalse(meta["xml_declaration_present"])
        self.assertEqual(meta["known_invalid_reference_count"], 2)
        self.assertTrue(meta["namespace_repair"]["strict_reparse"])
        self.assertEqual(meta["original_response_sha256"], sha256(raw).hexdigest())
        self.assertNotEqual(meta["original_response_sha256"], meta["normalized_response_sha256"])

    def test_sentinel_only_repair_has_a_separate_fingerprint(self):
        raw = "<ENVELOPE>&#x04;</ENVELOPE>".encode("utf-16-le")
        meta = {"http_status": 200, "http_charset": "utf-16"}
        parse(raw, "detail", meta, require_consistent_encoding=True)
        self.assertEqual(meta["original_response_sha256"], sha256(raw).hexdigest())
        self.assertEqual(meta["normalized_response_sha256"], sha256(b"<ENVELOPE></ENVELOPE>").hexdigest())

    def test_conflicting_and_malformed_utf16_fail_closed(self):
        cases = (
            (UTF16, "utf-8", "EncodingConflict"),
            (UTF16[:-1], "utf-16", "UnicodeDecodeError"),
            (b"<\x00E\x00N\x00V\x00E\x00L\x00O\x00P\x00E\x00>\x00\x00\xd8", "utf-16", "UnicodeDecodeError"),
            ("<ENVELOPE>&#5;</ENVELOPE>".encode("utf-16-le"), "utf-16", "ParseError"),
            ("<ENVELOPE><OTHER:Voucher/></ENVELOPE>".encode("utf-16-le"), "utf-16", "ParseError"),
            ('<!DOCTYPE ENVELOPE SYSTEM "file:///fixture"><ENVELOPE/>'.encode("utf-16-le"), "utf-16", "ForbiddenDtd"),
        )
        for raw, charset, error in cases:
            with self.subTest(error=error), self.assertRaises(XmlResponseError) as failure:
                parse(raw, "detail", {"http_status": 200, "http_charset": charset}, allow_voucher_udf=True,
                      require_consistent_encoding=True)
            self.assertEqual(failure.exception.metadata["parser_error"], error)

    def test_auto_resends_the_same_export_once_and_rejects_wrong_identity(self):
        reader = phase2.VoucherReader(BOOK, "wide", detail_options=detail_batches.DetailOptions(
            partition="identity", request_encoding="auto"))
        for second, error in ((UTF16, None), (UTF16.decode("utf-16-le").replace(
                "<ALTERID>685", "<ALTERID>686").encode("utf-16-le"), "identities changed")):
            bodies = []

            def respond(_url, body, headers, **options):
                charset = "utf-16" if headers["Content-Type"] == "UTF-16" else "utf-8"
                bodies.append((body, charset))
                self.assertEqual(options["attempts"], 1)
                return wire_response(second if charset == "utf-16" else INVALID_UTF8, charset, options)

            with patch.object(connector, "post", side_effect=respond):
                if error:
                    with self.assertRaisesRegex(SyncError, error):
                        reader.details(MARCH, EXPECTED)
                else:
                    self.assertEqual(len(reader.details(MARCH, EXPECTED)), 1)
            self.assertEqual([charset for _, charset in bodies], ["utf-8", "utf-16"])
            self.assertEqual(bodies[0][0].decode("utf-8"), bodies[1][0].decode("utf-16"))

    def test_auto_does_not_retry_valid_xml_or_conflicts_or_xml_errors(self):
        for raw, charset, expected_error in (
                (UTF8, "utf-8", None), (UTF16, "utf-8", "EncodingConflict"),
                (b"<ENVELOPE>", "utf-8", "ParseError"),
                (b'<?xml version="1.0" encoding="UTF-8"?>' + INVALID_UTF8, "cp1252", "UnicodeDecodeError")):
            with self.subTest(expected_error=expected_error):
                def respond(_url, _body, _headers, **options):
                    return wire_response(raw, charset, options)
                with patch.object(connector, "post", side_effect=respond) as post:
                    if expected_error:
                        with self.assertRaises(XmlResponseError) as failure:
                            connector.request_xml(b"<ENVELOPE/>", "detail", "wide", MARCH, request_encoding="auto")
                        self.assertEqual(failure.exception.metadata["parser_error"], expected_error)
                        if charset == "cp1252":
                            self.assertTrue(failure.exception.metadata["encoding_conflict"])
                    else:
                        connector.request_xml(b"<ENVELOPE/>", "detail", "wide", MARCH, request_encoding="auto")
                    post.assert_called_once()

    def test_utf16_response_limit_reduces_identity_batch_and_rejects_excess_absolute_limit(self):
        second = voucher_xml().replace("synthetic-guid", "fixture-other").replace(
            "<MASTERID>42", "<MASTERID>43").replace("<ALTERID>685", "<ALTERID>686")
        expected = {**EXPECTED, "fixture-other": (43, 686, "2026-03-10")}
        limit = len(UTF16) + 128
        batches = []

        class Response(BytesIO):
            headers = {"Content-Type": "text/xml; charset=utf-16"}

            def getcode(self):
                return 200

            def read(self, size):
                self.assert_size(size)
                return super().read(size)

        def respond(request, **_options):
            predicate = ET.fromstring(request.data).findtext(".//SYSTEM")
            batches.append(predicate.count("$MasterID"))
            selected = (voucher_xml() if "$MasterID = 42" in predicate else "") + (
                second if "$MasterID = 43" in predicate else "")
            result = Response(envelope(selected).encode("utf-16-le"))
            result.assert_size = lambda size: self.assertEqual(size, limit + 1)
            return result

        reader = phase2.VoucherReader(BOOK, "wide", detail_options=detail_batches.DetailOptions(
            response_limit=limit, partition="identity"))
        with patch.object(connector.OPENER, "open", side_effect=respond):
            self.assertEqual(len(reader.details(MARCH, expected)), 2)
        self.assertEqual(batches, [2, 1, 1])
        with self.assertRaises(SyncError):
            detail_batches.DetailOptions(response_limit=MAX_XML_BYTES + 1)

    def test_incremental_header_stays_utf8_and_both_detail_partitions_use_utf16(self):
        for partition in ("identity", "date"):
            reader = phase2.VoucherReader(BOOK, "wide", detail_options=detail_batches.DetailOptions(partition=partition))

            def respond(_url, body, headers, **options):
                root = ET.fromstring(body)
                self.assertIsNone(root.find(".//SVFROMDATE"))
                if root.findtext(".//FETCH") != extract.VOUCHER[1]:
                    self.assertEqual(headers, connector.TALLY_HEADERS)
                    return wire_response(UTF8, "utf-8", options)
                self.assertEqual(headers, {"Content-Type": "UTF-16"})
                formula = root.findtext(".//SYSTEM")
                self.assertIn("$AlterID > 684", formula)
                self.assertIn("$MasterID = 42" if partition == "identity" else '$Date >= $$Date:"10-Mar-2026"', formula)
                return wire_response(UTF16, "utf-16", options)

            with patch.object(connector, "post", side_effect=respond):
                self.assertEqual(extract.powershell_index(684), EXPECTED)
                self.assertEqual(len(reader.incremental_details(684, EXPECTED)), 1)

    def test_cache_revision_and_encoding_profile_prevent_incompatible_reuse(self):
        with TemporaryDirectory() as directory:
            cache = detail_batches.DetailCache(Path(directory) / "detail-cache.sqlite3")
            try:
                with patch.object(detail_batches, "DETAIL_SCHEMA", 1):
                    self.assertEqual(cache.load("march", ["utf-16"], EXPECTED), {})
                    cache.save("march", fetched(EXPECTED))
                self.assertEqual(cache.load("march", ["utf-16"], EXPECTED), {})
                cache.save("march", fetched(EXPECTED))
                self.assertIn("synthetic-guid", cache.load("march", ["utf-16"], EXPECTED))
                self.assertEqual(cache.load("march", ["utf-8"], EXPECTED), {})
            finally:
                cache.close()

    def test_utf16_manual_validation_stays_on_loopback_and_never_enqueues(self):
        def respond(url, body, headers, **options):
            self.assertEqual(url, connector.TALLY_URL)
            fetch = ET.fromstring(body).findtext(".//FETCH")
            if fetch == extract.VOUCHER[1]:
                self.assertEqual(headers, {"Content-Type": "UTF-16"})
                return wire_response(UTF16, "utf-16", options)
            self.assertEqual(headers, connector.TALLY_HEADERS)
            return wire_response(UTF8, "utf-8", options)

        with (patch.object(connector, "post", side_effect=respond), patch.object(phase2, "verify_company"),
              patch.object(phase2, "cloud") as cloud, patch.object(phase2, "Queue") as queue,
              patch.object(phase2, "print_json") as output):
            result = phase2.main(["--job", "validate-history", "--from", "2026-03-01", "--to", "2026-03-31"])
        self.assertEqual(result, 0)
        self.assertEqual(output.call_args.args[0]["parsed_voucher_count"], 1)
        self.assertFalse(output.call_args.args[0]["independently_reconciled"])
        cloud.assert_not_called()
        queue.assert_not_called()

    def test_single_voucher_failure_in_both_encodings_holds_incremental_checkpoint(self):
        queue = Mock()
        queue.pending.return_value = False
        queue.state.return_value = {"recovery": False, "checkpoint": "685"}
        reader = phase2.VoucherReader(MARCH, "wide", detail_options=detail_batches.DetailOptions(
            partition="identity", request_encoding="auto"))
        encodings = []

        def respond(url, _body, headers, **options):
            self.assertEqual(url, connector.TALLY_URL)
            encoding = "utf-16" if headers["Content-Type"] == "UTF-16" else "utf-8"
            encodings.append(encoding)
            raw = UTF16[:-1] if encoding == "utf-16" else INVALID_UTF8
            return wire_response(raw, encoding, options)

        with (patch.object(phase2, "powershell_index", return_value=EXPECTED),
              patch.object(connector, "post", side_effect=respond), patch.object(phase2, "cloud") as cloud,
              self.assertRaises(XmlResponseError) as failure):
            phase2.incremental(queue, "local fixture", reader, {}, MARCH[1])
        self.assertEqual(encodings, ["utf-8", "utf-16"])
        self.assertFalse(failure.exception.metadata["scope_complete"])
        self.assertEqual(failure.exception.metadata["isolated_master_id"], 42)
        queue.enqueue.assert_not_called()
        queue.drain.assert_not_called()
        cloud.assert_not_called()


if __name__ == "__main__":
    unittest.main()
