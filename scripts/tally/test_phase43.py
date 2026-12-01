import codecs
from datetime import date
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch
import xml.etree.ElementTree as ET

import connector
from detail_batches import DetailCache, DetailOptions, MasterFilterIgnored, collect_details
import phase2
import phase2_extract as extract
from tally_xml import XmlResponseError, parse


MARCH = (date(2026, 3, 1), date(2026, 3, 31))
EXPECTED = {"a": (1, 31, "2026-03-03"), "b": (2, 32, "2026-03-03"),
            "c": (3, 33, "2026-03-10"), "d": (4, 34, "2026-03-20")}


def row(guid, identity):
    return {"source_id": guid, "master_id": str(identity[0]), "alter_id": str(identity[1]), "record_date": identity[2],
            "details": {"narration": "नमस्ते • 中文", "ledger_entries": [{"amount": "-14.25"}]}}


def fetched(batch):
    return [row(guid, identity) for guid, identity in batch.items()]


def retryable(code="UnicodeDecodeError"):
    return XmlResponseError({"parser_error": code, "encoding_error_reason": "invalid start byte"})


def voucher_xml(extension=""):
    return ('''<VOUCHER><GUID>synthetic-guid</GUID><MASTERID>42</MASTERID><ALTERID>685</ALTERID><DATE>20260310</DATE>
             <VOUCHERTYPENAME>Sales</VOUCHERTYPENAME><NARRATION>नमस्ते 中文</NARRATION><ISCANCELLED>No</ISCANCELLED>
             <ISOPTIONAL>No</ISOPTIONAL><ALLLEDGERENTRIES.LIST><LEDGERNAME>सूची • café</LEDGERNAME><AMOUNT>-12.25</AMOUNT>
             <BANKALLOCATIONS.LIST><INSTRUMENTNUMBER>fixture-only</INSTRUMENTNUMBER></BANKALLOCATIONS.LIST>
             <BILLALLOCATIONS.LIST><NAME>fixture-bill</NAME><AMOUNT>-12.25</AMOUNT></BILLALLOCATIONS.LIST>
             </ALLLEDGERENTRIES.LIST><ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>वस्तु</STOCKITEMNAME>
             <ACTUALQTY>2 nos</ACTUALQTY><AMOUNT>12.25</AMOUNT></ALLINVENTORYENTRIES.LIST>''' + extension + "</VOUCHER>")


def envelope(voucher):
    return "<ENVELOPE><HEADER><STATUS>1</STATUS></HEADER><BODY><DATA><COLLECTION>" + voucher + "</COLLECTION></DATA></BODY></ENVELOPE>"


class EncodingPhase43Tests(unittest.TestCase):
    def test_valid_unicode_preserves_financial_and_extension_data(self):
        entry = voucher_xml('<UDF:_UDF_754984410.LIST INDEX="1">मूल्य</UDF:_UDF_754984410.LIST>')
        for coding, evidence in (("utf-8", "utf-8"), ("utf-16", "utf-16"), ("utf-16-be", None)):
            with self.subTest(coding=coding):
                meta = {"http_status": 200, "http_charset": evidence}
                root = parse(envelope(entry).encode(coding), "detail", meta, allow_voucher_udf=True)
                result = extract.voucher_record(connector.collection_nodes(root, "voucher")[0], MARCH)
                details = result["details"]
                self.assertEqual(details["narration"], "नमस्ते 中文")
                self.assertEqual(details["ledger_entries"][0]["ledger"], "सूची • café")
                self.assertEqual(details["ledger_entries"][0]["amount"], "-12.25")
                self.assertEqual(details["inventory_entries"][0]["actual_quantity"], "2 nos")
                self.assertTrue(meta["namespace_repair"]["strict_reparse"])
                saved = json.dumps(details["source_extensions"], ensure_ascii=False)
                self.assertIn("fixture-only", saved)
                self.assertIn("fixture-bill", saved)
                self.assertIn("मूल्य", saved)

    def test_bom_overrides_wrong_http_charset_with_strict_xml(self):
        body = '<?xml version="1.0" encoding="UTF-16"?><ENVELOPE>नमस्ते</ENVELOPE>'.encode("utf-16")
        evidence = {"http_charset": "utf-8"}
        root = parse(body, "fixture", evidence)
        self.assertEqual(root.text, "नमस्ते")
        self.assertTrue(evidence["encoding_conflict"])
        self.assertEqual(evidence["encoding_source"], "bom")
        self.assertIn(evidence["encoding_bom"], ("utf-16-le", "utf-16-be"))
        self.assertEqual(connector.response_content_type("UTF-16"), ("utf-16", "utf-16"))

    def test_offending_bytes_reason_classification_and_offsets_no_text(self):
        prefix = codecs.BOM_UTF8 + b'<?xml version="1.0" encoding="UTF-8"?><ENVELOPE><NARRATION>'
        for corrupt, reason, classification, hex_value in (
            (b"\xff", "invalid start byte", "invalid_start", "ff"),
            (b"\x80", "invalid start byte", "stray_continuation", "80"),
            (b"\xe2\x82x", "invalid continuation byte", "invalid_continuation", "e282"),
            (b"\xf0\x9f", "unexpected end of data", "truncated_sequence", "f09f"),
        ):
            raw = prefix + "सुरक्षित-संदर्भ".encode() + corrupt
            with self.subTest(classification=classification), self.assertRaises(XmlResponseError) as raised:
                parse(raw, "phase2_voucher_detail", {"http_charset": "utf-8", "requested_range": ["2026-03-01", "2026-03-31"]})
            info = raised.exception.metadata
            self.assertEqual(info["encoding_error_reason"], reason)
            self.assertEqual(info["offending_bytes_hex"], hex_value)
            self.assertEqual(info["invalid_sequence_length"], len(bytes.fromhex(hex_value)))
            self.assertEqual(info["encoding_error_byte"], len(raw) - len(corrupt))
            self.assertEqual(info["utf8_sequence_class"], classification)
            self.assertEqual(info["encoding_error_element"], "NARRATION")
            self.assertEqual(info["xml_declared_encoding"], "utf-8")
            self.assertTrue(info["valid_utf8_multibyte_elsewhere"])
            self.assertEqual(info["original_response_sha256"], hashlib.sha256(raw).hexdigest())
            self.assertNotIn("सुरक्षित", json.dumps(info, ensure_ascii=False))

    def test_invalid_utf8_with_valid_multibyte_sample_does_not_guess_encoding(self):
        raw = "<ENVELOPE><LEDGERNAME>किराया".encode("utf-8") + b"\xe9</LEDGERNAME></ENVELOPE>"
        with self.assertRaises(XmlResponseError) as failure:
            parse(raw, "detail", {"http_charset": "utf-8"})
        self.assertEqual(failure.exception.metadata["encoding_pattern"], "valid_utf8_sequences_and_invalid_bytes")
        self.assertEqual(failure.exception.metadata["detected_encoding"], "utf-8")
        self.assertNotIn("किराया", str(failure.exception))

    def test_request_utf16_option_matches_documented_header_bytes(self):
        xml = "<ENVELOPE><DATA>नमस्ते</DATA></ENVELOPE>"
        def respond(url, body, headers, **options):
            self.assertEqual(url, connector.TALLY_URL)
            self.assertEqual(headers, {"Content-Type": "UTF-16"})
            self.assertEqual(body.decode("utf-16"), xml)
            options["response_meta"].update(http_status=200, http_charset="utf-16")
            return xml.encode("utf-16")
        with patch.object(connector, "post", side_effect=respond):
            result, raw = connector.request_xml(xml.encode(), "probe", "wide", MARCH, request_encoding="utf-16")
        self.assertEqual(result.findtext("DATA"), "नमस्ते")
        self.assertEqual(raw.decode("utf-16"), xml)


class AdaptivePhase43Tests(unittest.TestCase):
    def test_adaptive_reduction_after_size_timeout_and_decode(self):
        for code in ("ResponseTooLarge", "HttpTimeout", "UnicodeDecodeError"):
            attempts = []
            def retrieve(batch):
                attempts.append(len(batch))
                if len(batch) > 1:
                    raise retryable(code)
                return fetched(batch)
            rows = collect_details(EXPECTED, DetailOptions(batch_size=4, partition="identity"), retrieve, Mock(), Mock())
            self.assertEqual([r["source_id"] for r in rows], sorted(EXPECTED))
            self.assertEqual(attempts, [4, 2, 1, 1, 2, 1, 1])

    def test_auto_proves_date_fallback_only_when_filter_ignored(self):
        def phase3_server(batch):
            from detail_batches import check_identities
            check_identities(batch, EXPECTED, identity_filter=True)
        date_fetch = Mock(side_effect=lambda _period, batch: fetched(batch))
        never = Mock()
        rows = collect_details(EXPECTED, DetailOptions(batch_size=2), never, date_fetch, phase3_server)
        self.assertEqual(len(rows), 4)
        self.assertEqual(date_fetch.call_args_list[0].args[0], (date(2026, 3, 3), date(2026, 3, 3)))
        self.assertEqual(date_fetch.call_args_list[1].args[0], (date(2026, 3, 10), date(2026, 3, 20)))
        never.assert_not_called()

    def test_dense_date_partition_cannot_skip_vouchers_on_failure(self):
        def fetch_date(period, batch):
            if date(2026, 3, 3) in period:
                raise retryable()
            return fetched(batch)
        with self.assertRaises(XmlResponseError) as failure:
            collect_details(EXPECTED, DetailOptions(batch_size=4, partition="date"), Mock(), fetch_date, Mock())
        self.assertEqual(failure.exception.metadata["affected_batch_vouchers"], 2)
        self.assertNotIn("isolated_master_id", failure.exception.metadata)
        self.assertEqual(failure.exception.metadata["validated_detail_count"], 2)

    def test_single_failed_voucher_is_reported_and_validated_siblings_resume(self):
        def damaged(batch):
            if "b" in batch:
                raise retryable()
            return fetched(batch)
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "detail-cache.sqlite3"
            cache = DetailCache(path)
            options = DetailOptions(batch_size=4, partition="identity")
            try:
                with self.assertRaises(XmlResponseError) as failure:
                    collect_details(EXPECTED, options, damaged, Mock(), Mock(), cache=cache, scope="march")
                self.assertEqual(failure.exception.metadata["isolated_master_id"], 2)
                self.assertEqual(failure.exception.metadata["validated_detail_count"], 3)
                self.assertFalse(failure.exception.metadata["scope_complete"])
            finally:
                cache.close()
            cache = DetailCache(path)
            try:
                clean = Mock(side_effect=fetched)
                result = collect_details(EXPECTED, options, clean, Mock(), Mock(), cache=cache, scope="march")
                self.assertEqual(len(result), 4)
                clean.assert_called_once_with({"b": EXPECTED["b"]})
            finally:
                cache.close()

    def test_interrupted_cache_invalidation_when_source_snapshot_changes(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "detail-cache.sqlite3"
            cache = DetailCache(path)
            options = DetailOptions(batch_size=2, partition="identity")
            try:
                interrupted = Mock(side_effect=[fetched({"a": EXPECTED["a"], "b": EXPECTED["b"]}), KeyboardInterrupt])
                with self.assertRaises(KeyboardInterrupt):
                    collect_details(EXPECTED, options, interrupted, Mock(), Mock(), cache=cache, scope="march")
            finally:
                cache.close()
            cache = DetailCache(path)
            try:
                clean = Mock(side_effect=fetched)
                changed = {**EXPECTED, "d": (4, 35, "2026-03-20")}
                collect_details(changed, options, clean, Mock(), Mock(), cache=cache, scope="march")
                self.assertEqual(clean.call_count, 2)
                self.assertEqual(set(clean.call_args_list[0].args[0]), {"a", "b"})
            finally:
                cache.close()

    def test_missing_duplicate_and_stale_identities_block_complete_result(self):
        options = DetailOptions(batch_size=4, partition="identity")
        for payload, text in ((fetched(EXPECTED)[:-1], "missing"), (fetched(EXPECTED) + [row("a", EXPECTED["a"])], "Duplicate"),
                               (fetched({**EXPECTED, "d": (4, 99, "2026-03-20")}), "changed")):
            with self.subTest(text=text), self.assertRaisesRegex(connector.SyncError, text):
                collect_details(EXPECTED, options, lambda _: payload, Mock(), Mock())

    def test_explicit_identity_mode_cannot_swallow_ignored_filter(self):
        identity = Mock(side_effect=MasterFilterIgnored("ignored"))
        date_fetch = Mock()
        with self.assertRaises(MasterFilterIgnored):
            collect_details(EXPECTED, DetailOptions(partition="identity"), identity, date_fetch, Mock())
        date_fetch.assert_not_called()

    def test_incremental_unreadable_voucher_prevents_queue_and_checkpoint(self):
        queue = Mock()
        queue.pending.return_value = False
        queue.state.return_value = {"recovery": False, "checkpoint": "31"}
        reader = phase2.VoucherReader(MARCH, "wide", detail_options=DetailOptions(batch_size=4, partition="identity"))
        def detail(_cutoff, _window, batch, **_options):
            if "a" in batch:
                raise retryable()
            return fetched(batch)
        with (
            patch.object(phase2, "powershell_index", return_value=EXPECTED),
            patch.object(phase2, "powershell_details", side_effect=detail),
            patch.object(phase2, "cloud") as cloud,
            self.assertRaises(XmlResponseError),
        ):
            phase2.incremental(queue, "local fixture", reader, {}, date(2026, 3, 31))
        queue.enqueue.assert_not_called()
        queue.drain.assert_not_called()
        cloud.assert_not_called()

    def test_master_id_filter_keeps_full_fetch_and_rejects_non_numeric_input(self):
        body = extract.powershell_request(50, details=True, master_ids=[4, 12])
        root = ET.fromstring(body)
        self.assertIn("$AlterID > 50 AND ($MasterID = 4 OR $MasterID = 12)", root.findtext(".//SYSTEM"))
        self.assertEqual(root.findtext(".//FETCH"), extract.VOUCHER[1])
        with self.assertRaises(connector.SyncError):
            extract.powershell_request(50, details=True, master_ids=["1 OR Yes"])


if __name__ == "__main__":
    unittest.main()
