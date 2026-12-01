from datetime import date
import unittest
from unittest.mock import patch
import xml.etree.ElementTree as ET

import connector


class ConnectorTest(unittest.TestCase):
    def test_requests_are_allowlisted_exports(self):
        for kind in connector.COLLECTIONS:
            with self.subTest(kind=kind):
                request = ET.fromstring(connector.export_envelope(kind, (date(2025, 4, 1), date(2025, 4, 30))))
                self.assertEqual(request.findtext("HEADER/TALLYREQUEST"), "Export")
                self.assertEqual(request.findtext("HEADER/TYPE"), "Collection")
                self.assertEqual(request.find(".//COLLECTION").get("ISMODIFY"), "No")
                self.assertIsNone(request.find(".//IMPORTDATA"))
                self.assertEqual(request.findtext(".//SVFROMDATE"), "20250401")
                self.assertEqual(request.findtext(".//SVTODATE"), "20250430")
                if kind != "company":
                    self.assertEqual(request.findtext(".//SVCURRENTCOMPANY"), connector.COMPANY)
        self.assertEqual(connector.TALLY_URL, "http://127.0.0.1:9000")
        self.assertTrue(connector.INGEST_URL.startswith("https://srpeewjutlyruympdznc.supabase.co/"))

    def test_voucher_preserves_source_amounts_and_fails_outside_period(self):
        raw = """<?xml version="1.0" encoding="utf-16"?>
        <ENVELOPE><HEADER><STATUS>1</STATUS></HEADER><BODY><DATA><COLLECTION><VOUCHER>
          <GUID>TEST-1</GUID><DATE>20260401</DATE><VOUCHERNUMBER>25/01</VOUCHERNUMBER>
          <VOUCHERTYPENAME>Sales</VOUCHERTYPENAME><NARRATION>&#4;Fixture &amp; note</NARRATION>
          <ISCANCELLED>No</ISCANCELLED><ISOPTIONAL>Yes</ISOPTIONAL>
          <ALLLEDGERENTRIES.LIST><LEDGERNAME>Fixture</LEDGERNAME><AMOUNT>-123.45</AMOUNT></ALLLEDGERENTRIES.LIST>
          <INVENTORYENTRIESIN.LIST><STOCKITEMNAME>Fixture item</STOCKITEMNAME><ACTUALQTY>2 pcs</ACTUALQTY></INVENTORYENTRIESIN.LIST>
        </VOUCHER></COLLECTION></DATA></BODY></ENVELOPE>""".encode("utf-16")
        [voucher] = connector.parse_collection(raw, "voucher")
        row = connector.record("voucher", voucher, (date(2026, 4, 1), date(2026, 4, 30)))
        self.assertEqual(row["voucher_date"], "2026-04-01")
        self.assertEqual(row["details"]["narration"], "Fixture & note")
        self.assertEqual(row["details"]["ledger_entries"][0]["amount"], "-123.45")
        self.assertEqual(row["details"]["inventory_entries"][0]["actual_quantity"], "2 pcs")
        self.assertEqual(row["details"]["inventory_entries"][0]["movement"], "In")
        self.assertTrue(row["details"]["optional"])
        with self.assertRaisesRegex(connector.SyncError, "outside"):
            connector.record("voucher", voucher, (date(2026, 3, 1), date(2026, 3, 31)))

    def test_collection_rejects_failure_and_cannot_parse_entities(self):
        for raw in (b'<RESPONSE>Unknown collection</RESPONSE>', b'<ENVELOPE><BODY><DATA/></BODY></ENVELOPE>',
                    b'<!DOCTYPE COLLECTION [<!ENTITY x "test">]><COLLECTION>&x;</COLLECTION>'):
            with self.subTest(raw=raw), self.assertRaises(connector.SyncError):
                connector.parse_collection(raw, "voucher")
        self.assertEqual(connector.parse_collection(b'<COLLECTION/>', "voucher"), [])

    def test_calendar_covers_both_fiscal_years_and_empty_check_uses_no_erp(self):
        periods = list(connector.months(connector.FIRST_REQUIRED_END))
        self.assertEqual(len(periods), 24)
        self.assertEqual(periods[0], (date(2025, 4, 1), date(2025, 4, 30)))
        self.assertEqual(periods[-1], (date(2027, 3, 1), date(2027, 3, 31)))
        with (
            patch.object(connector, "verify_company"),
            patch.object(connector, "extraction", side_effect=connector.SyncError("offline")),
            patch.object(connector, "send") as send,
            self.assertRaises(connector.SyncError),
        ):
            connector.run_sync(None, connector.FIRST_REQUIRED_END)
        send.assert_not_called()


if __name__ == "__main__":
    unittest.main()
