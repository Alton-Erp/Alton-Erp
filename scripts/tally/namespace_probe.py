"""Loopback-only March voucher QName probe. It never exports values to disk or the console."""

import argparse
from datetime import date, timedelta
from http.client import HTTPConnection, HTTPException
import json
import sys
import xml.etree.ElementTree as ET

from tally_xml import UNBOUND_PREFIX, SyncError, XmlResponseError, parse, response_content_type

COMPANY = "Alton Hi-Tech Sanitary Ware Pvt. Ltd."
MAX_BYTES = 64 * 1024 * 1024
MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split()
FETCH = "GUID,MasterID,AlterID,Date,VoucherTypeName,VoucherNumber,IsCancelled,IsOptional"
DETAIL_FETCH = (
    "GUID,MasterID,AlterID,Date,VoucherNumber,VoucherTypeName,VoucherTypeGUID,PartyLedgerName,Narration,"
    "Reference,ReferenceDate,IsCancelled,IsOptional,IsInvoice,GSTRegistrationType,GSTNatureOfReturn,"
    "GSTClass,PlaceOfSupply,TDSNatureOfPayment,TDSSection,AllLedgerEntries.*,LedgerEntries.*,"
    "AllInventoryEntries.*,InventoryEntries.*,InventoryEntriesIn.*,InventoryEntriesOut.*"
)


def build(period, detail, variable_period=None, master_id=None):
    root = ET.Element("ENVELOPE")
    collection_name = "AltonERP Voucher" if variable_period else "ERPVoucherCollection"
    filter_name = "AltonERPInPeriod" if variable_period else "ERPDateFilter"
    header = ET.SubElement(root, "HEADER")
    for tag, text in (("VERSION", "1"), ("TALLYREQUEST", "Export"), ("TYPE", "Collection"), ("ID", collection_name)):
        ET.SubElement(header, tag).text = text
    desc = ET.SubElement(ET.SubElement(root, "BODY"), "DESC")
    variables = ET.SubElement(desc, "STATICVARIABLES")
    ET.SubElement(variables, "SVEXPORTFORMAT").text = "$$SysName:XML"
    ET.SubElement(variables, "SVCURRENTCOMPANY").text = COMPANY
    if variable_period:
        for tag, day in zip(("SVFROMDATE", "SVTODATE"), variable_period):
            ET.SubElement(variables, tag, TYPE="Date").text = day.strftime("%Y%m%d")
    message = ET.SubElement(ET.SubElement(desc, "TDL"), "TDLMESSAGE")
    collection = ET.SubElement(message, "COLLECTION", NAME=collection_name, ISMODIFY="No")
    ET.SubElement(collection, "TYPE").text = "Voucher"
    ET.SubElement(collection, "FETCH").text = DETAIL_FETCH if detail else FETCH
    ET.SubElement(collection, "FILTER").text = filter_name
    start, end = (f"{day.day:02d}-{MONTHS[day.month - 1]}-{day.year:04d}" for day in period)
    predicate = f'$Date >= $$Date:"{start}" AND $Date <= $$Date:"{end}"'
    if master_id is not None:
        if type(master_id) is not int or not 1 <= master_id <= 999999999999999999:
            raise SyncError("Invalid voucher MasterID")
        predicate += f" AND ($MasterID = {master_id})"
    ET.SubElement(message, "SYSTEM", TYPE="Formulae", NAME=filter_name).text = predicate
    return ET.tostring(root, encoding="utf-8")


def probe(period, detail):
    info = {"template": "namespace_detail" if detail else "namespace_header",
            "date_strategy": "literal-only", "requested_range": [day.isoformat() for day in period]}
    connection = HTTPConnection("127.0.0.1", 9000, timeout=90)
    try:
        connection.request("POST", "/", body=build(period, detail), headers={"Content-Type": "text/xml; charset=utf-8"})
        with connection.getresponse() as response:
            info["http_status"] = response.status
            info["content_type"], info["http_charset"] = response_content_type(response.getheader("Content-Type"))
            raw = response.read(MAX_BYTES + 1)
    except (OSError, HTTPException):
        return {**info, "parser_error": "HttpTransportError"}
    finally:
        connection.close()
    info["response_bytes"] = len(raw)
    if len(raw) > MAX_BYTES:
        return {**info, "parser_error": "ResponseTooLarge"}
    try:
        root = parse(raw, "namespace_probe", info)
    except XmlResponseError as error:
        return error.metadata
    collection = root if root.tag == "COLLECTION" else root.find("./BODY/DATA/COLLECTION")
    if info["http_status"] != 200 or collection is None or any(node.tag not in ("VOUCHER", "OBJECT") for node in collection):
        return {**info, "parser_error": "UnexpectedVoucherCollection"}
    return {**info, "rows": len(collection)}


def isolate(period, detail=False, bisect=False, emit=None):
    emit = emit or (lambda info: print(json.dumps(info, ensure_ascii=True, sort_keys=True), flush=True))
    result = probe(period, detail)
    emit(result)
    if not result.get("parser_error"):
        return 0
    if result.get("parser_code") == UNBOUND_PREFIX and bisect and period[0] < period[1]:
        middle = period[0] + (period[1] - period[0]) // 2
        first = isolate((period[0], middle), detail, True, emit)
        second = isolate((middle + timedelta(days=1), period[1]), detail, True, emit)
        if first == second == 0:
            emit({"requested_range": result["requested_range"],
                  "isolation": "parent_failed_but_both_children_parsed"})
    return 2


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--from", dest="start", type=date.fromisoformat, default=date(2026, 3, 1))
    parser.add_argument("--to", dest="end", type=date.fromisoformat, default=date(2026, 3, 31))
    parser.add_argument("--detail", action="store_true")
    parser.add_argument("--bisect", action="store_true")
    args = parser.parse_args(argv)
    if (args.end - args.start).days not in range(31):
        parser.error("Choose a date range of at most 31 days")
    return isolate((args.start, args.end), args.detail, args.bisect)


if __name__ == "__main__":
    sys.exit(main())
