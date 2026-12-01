"""Export the Alton Tally company locally and publish a read-only ERP snapshot."""

import argparse
import calendar
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from http.client import HTTPException, IncompleteRead
import json
from pathlib import Path
import re
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from uuid import uuid4
import xml.etree.ElementTree as ET

from tally_xml import (MAX_XML_BYTES, TALLY_HEADERS, SyncError, XmlResponseError, encode_export_request,
                       parse as parse_xml, response_content_type, save_trace)

TALLY_URL = "http://127.0.0.1:9000"
INGEST_URL = "https://srpeewjutlyruympdznc.supabase.co/functions/v1/tally-ingest"
COMPANY = "Alton Hi-Tech Sanitary Ware Pvt. Ltd."
GUID = "7e591c08-ef40-4a21-bff2-3b1a20b26ad8"
BOOKS_START = date(2025, 4, 1)
FIRST_REQUIRED_END = date(2027, 3, 31)
IST = timezone(timedelta(hours=5, minutes=30))
MAX_BATCH_BYTES = 1_800_000
ENGLISH_MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split()
DATE_FORMATS = ("compact-typed", "display-typed", "display-untyped", "compact-untyped")

COLLECTIONS = {
    "company": ("Company", "Name,GUID,BooksFrom,StartingFrom"),
    "ledger": ("Ledger", "GUID,Name,Parent,OpeningBalance,ClosingBalance"),
    "stock_item": ("Stock Item", "GUID,Name,Parent,BaseUnits,OpeningBalance,ClosingBalance"),
    "stock_group": ("Stock Group", "GUID,Name,Parent"),
    "voucher": (
        "Voucher",
        "GUID,Date,VoucherNumber,VoucherTypeName,PartyLedgerName,Narration,IsCancelled,IsOptional,"
        "AllLedgerEntries.LedgerName,AllLedgerEntries.Amount,AllLedgerEntries.IsDeemedPositive,"
        "LedgerEntries.LedgerName,LedgerEntries.Amount,LedgerEntries.IsDeemedPositive,"
        "AllInventoryEntries.StockItemName,AllInventoryEntries.ActualQty,AllInventoryEntries.BilledQty,"
        "AllInventoryEntries.Rate,AllInventoryEntries.Amount,"
        "InventoryEntries.StockItemName,InventoryEntries.ActualQty,InventoryEntries.BilledQty,"
        "InventoryEntries.Rate,InventoryEntries.Amount,"
        "InventoryEntriesIn.StockItemName,InventoryEntriesIn.ActualQty,InventoryEntriesIn.BilledQty,"
        "InventoryEntriesIn.Rate,InventoryEntriesIn.Amount,"
        "InventoryEntriesOut.StockItemName,InventoryEntriesOut.ActualQty,InventoryEntriesOut.BilledQty,"
        "InventoryEntriesOut.Rate,InventoryEntriesOut.Amount",
    ),
}
_VOUCHER_EXPORT_TEMPLATES = frozenset({
    "phase1_voucher", "phase2_voucher_index", "phase2_voucher_detail",
    "powershell_alter", "powershell_date", "powershell_unfiltered", "powershell_alter_detail",
    "wide_compact_typed_literal", "selected_compact_typed_literal", "selected_display_typed_literal",
    "selected_display_untyped_literal", "selected_display_typed_variables_only",
    "phase1_compact_typed_variable_predicate",
})
LEDGER_FIELDS = {"ledger": "LEDGERNAME", "amount": "AMOUNT", "deemed_positive": "ISDEEMEDPOSITIVE"}
ITEM_FIELDS = {
    "item": "STOCKITEMNAME", "actual_quantity": "ACTUALQTY", "billed_quantity": "BILLEDQTY",
    "rate": "RATE", "amount": "AMOUNT",
}


class RejectRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


# The local request cannot use a proxy. Neither request can follow a redirect.
OPENER = build_opener(ProxyHandler({}), RejectRedirects())


class TransportError(SyncError):
    def __init__(self, category, message):
        super().__init__(message)
        self.category = category


def post(url, body, headers, timeout, limit, service, attempts, *, response_meta=None):
    def describe(response, size):
        if response_meta is not None:
            content_type, charset = response_content_type(response.headers.get("Content-Type"))
            response_meta.update(http_status=response.getcode(), content_type=content_type,
                                 http_charset=charset, response_bytes=size)

    for attempt in range(attempts):
        try:
            with OPENER.open(Request(url, body, headers, method="POST"), timeout=timeout) as response:
                describe(response, None)
                result = response.read(limit + 1)
                describe(response, len(result))
                if len(result) > limit:
                    raise TransportError("ResponseTooLarge", f"{service} response exceeds the size limit")
                return result
        except HTTPError as error:
            status = error.code
            try:
                if status not in (408, 429, 500, 502, 503, 504) or attempt == attempts - 1:
                    describe(error, None)
                    if response_meta is not None:
                        result = error.read(limit + 1)
                        describe(error, len(result))
                        if len(result) <= limit:
                            return result
                        raise TransportError("ResponseTooLarge", f"{service} response exceeds the size limit") from None
                    raise SyncError(f"{service} returned HTTP {status}") from None
            finally:
                error.close()
        except (URLError, OSError, HTTPException) as error:
            if attempt == attempts - 1:
                reason = error.reason if isinstance(error, URLError) else error
                category = ("HttpTimeout" if isinstance(reason, TimeoutError)
                            else "IncompleteHttpResponse" if isinstance(reason, IncompleteRead) else "HttpTransportError")
                raise TransportError(category, f"{service} connection failed") from None
        time.sleep(2 ** attempt)


def display_date(day):
    return f"{day.day:02d}-{ENGLISH_MONTHS[day.month - 1]}-{day.year:04d}"


def add_date_variables(variables, period, date_format):
    if date_format not in DATE_FORMATS:
        raise SyncError("Unsupported Tally date-variable format")
    for tag, day in zip(("SVFROMDATE", "SVTODATE"), period):
        attrs = {"TYPE": "Date"} if date_format.endswith("-typed") else {}
        ET.SubElement(variables, tag, attrs).text = display_date(day) if date_format.startswith("display") else day.strftime("%Y%m%d")


def export_envelope(kind, period=None, *, collection_spec=None, selection=None, extra_filter=None, use_variables=True,
                    date_format="compact-typed", filter_tag="FILTERS", filter_name="AltonERPInPeriod",
                    collection_name=None, variable_filter=True, master_ids=None):
    tally_type, fields = collection_spec or COLLECTIONS[kind]
    root = ET.Element("ENVELOPE")
    header = ET.SubElement(root, "HEADER")
    ET.SubElement(header, "VERSION").text = "1"
    ET.SubElement(header, "TALLYREQUEST").text = "Export"
    ET.SubElement(header, "TYPE").text = "Collection"
    collection_name = collection_name or "AltonERP " + tally_type
    ET.SubElement(header, "ID").text = collection_name

    desc = ET.SubElement(ET.SubElement(root, "BODY"), "DESC")
    variables = ET.SubElement(desc, "STATICVARIABLES")
    ET.SubElement(variables, "SVEXPORTFORMAT").text = "$$SysName:XML"
    if kind != "company":
        ET.SubElement(variables, "SVCURRENTCOMPANY").text = COMPANY
    if period and use_variables:
        add_date_variables(variables, period, date_format)

    message = ET.SubElement(ET.SubElement(desc, "TDL"), "TDLMESSAGE")
    collection = ET.SubElement(message, "COLLECTION", {"NAME": collection_name, "ISMODIFY": "No"})
    ET.SubElement(collection, "TYPE").text = tally_type
    ET.SubElement(collection, "FETCH").text = fields
    criteria = []
    if selection:
        first, last = (display_date(day) for day in selection)
        criteria.append(f'$Date >= $$Date:"{first}" AND $Date <= $$Date:"{last}"')
    elif kind == "voucher" and period and use_variables and variable_filter:
        criteria.append("$Date >= ##SVFromDate AND $Date <= ##SVToDate")
    if extra_filter:
        lower, upper = extra_filter
        if type(lower) is not int or not -1 <= lower <= 999999999999999999:
            raise SyncError("Invalid AlterID lower bound")
        if upper is not None and (type(upper) is not int or not lower <= upper <= 999999999999999999):
            raise SyncError("Invalid AlterID upper bound")
        criteria.append(f"$AlterID > {lower}")
        if upper is not None:
            criteria.append(f"$AlterID <= {upper}")
    if master_ids is not None:
        if (kind != "voucher" or not 1 <= len(master_ids) <= 64
                or any(type(item) is not int or not 1 <= item <= 999999999999999999 for item in master_ids)):
            raise SyncError("Invalid voucher MasterID filter")
        criteria.append("(" + " OR ".join(f"$MasterID = {item}" for item in sorted(set(master_ids))) + ")")
    if criteria:
        ET.SubElement(collection, filter_tag).text = filter_name
        ET.SubElement(message, "SYSTEM", {"TYPE": "Formulae", "NAME": filter_name}).text = " AND ".join(criteria)
    return ET.tostring(root, encoding="utf-8")


def collection_nodes(root, kind, tally_type=None):
    collection = root if root.tag == "COLLECTION" else root.find("./BODY/DATA/COLLECTION")
    if collection is None:
        raise SyncError(f"Tally did not return the {kind} collection")
    expected_tag = (tally_type or COLLECTIONS[kind][0]).replace(" ", "").upper()
    if any(node.tag not in (expected_tag, "OBJECT") for node in collection):
        raise SyncError(f"Unexpected objects in the Tally {kind} collection")
    return list(collection)


def parse_collection(raw, kind, tally_type=None):
    return collection_nodes(parse_xml(raw, kind), kind, tally_type)


def _trusted_voucher_export(body, template):
    if template not in _VOUCHER_EXPORT_TEMPLATES:
        return False
    root = ET.fromstring(body)
    desc = root.find("./BODY/DESC")
    if root.tag != "ENVELOPE" or desc is None:
        return False
    collections = desc.findall("./TDL/TDLMESSAGE/COLLECTION")
    return (root.findtext("./HEADER/TALLYREQUEST") == "Export"
            and root.findtext("./HEADER/TYPE") == "Collection"
            and [node.text for node in desc.findall("./STATICVARIABLES/SVCURRENTCOMPANY")] == [COMPANY]
            and len(collections) == 1 and collections[0].findtext("TYPE") == "Voucher"
            and root.findtext("./HEADER/ID") == collections[0].get("NAME"))


def request_xml(body, template, date_strategy, requested_period, *, variable_period=None, allow_voucher_udf=False,
                request_encoding="utf-8", response_limit=MAX_XML_BYTES, timeout=90, attempts=2,
                require_consistent_encoding=False):
    def date_range(period):
        return [day.isoformat() for day in period] if period else None

    if not 1 <= response_limit <= MAX_XML_BYTES:
        raise SyncError("Invalid Tally XML response limit")
    if allow_voucher_udf and not _trusted_voucher_export(body, template):
        raise SyncError("Namespace compatibility requires an approved company-scoped voucher export")
    if request_encoding == "auto":
        options = dict(variable_period=variable_period, allow_voucher_udf=allow_voucher_udf,
                       require_consistent_encoding=True, response_limit=response_limit, timeout=timeout, attempts=1)
        try:
            return request_xml(body, template, date_strategy, requested_period, request_encoding="utf-8", **options)
        except XmlResponseError as error:
            meta = error.metadata
            if (meta.get("parser_error") != "UnicodeDecodeError" or meta.get("http_status") != 200
                    or meta.get("detected_encoding") != "utf-8" or meta.get("encoding_conflict") is not False):
                raise
        return request_xml(body, template, date_strategy, requested_period, request_encoding="utf-16", **options)
    wire_body, headers = encode_export_request(body, request_encoding)
    metadata = {
        "template": template, "date_strategy": date_strategy, "requested_range": date_range(requested_period),
        "variable_range": date_range(variable_period), "request_content_type": headers["Content-Type"],
        "request_encoding": request_encoding, "http_status": None, "response_bytes": None, "content_type": None,
        "parser_line": None, "parser_column": None, "detected_encoding": None, "xml_root": None,
        "known_invalid_reference_count": None, "tally_status": None, "lineerror": None,
    }
    try:
        try:
            raw = post(TALLY_URL, wire_body, headers, timeout=timeout, limit=response_limit,
                       service="Tally XML", attempts=attempts, response_meta=metadata)
        except (SyncError, HTTPException, OSError) as error:
            metadata["parser_error"] = error.category if isinstance(error, TransportError) else "HttpTransportError"
            raise XmlResponseError(metadata) from None
        root = parse_xml(raw, template, metadata, allow_voucher_udf=allow_voucher_udf,
                         require_consistent_encoding=require_consistent_encoding)
        if metadata["http_status"] != 200:
            metadata["parser_error"] = "HttpStatusError"
            raise XmlResponseError(metadata)
        if require_consistent_encoding and request_encoding == "utf-16" and (
            metadata["detected_encoding"] not in ("utf-16-le", "utf-16-be")
            or metadata["encoding_source"] not in ("bom", "byte_pattern")
        ):
            metadata["parser_error"] = "Utf16ResponseNotVerified"
            raise XmlResponseError(metadata)
        return root, raw
    finally:
        save_trace(body, metadata)


def export(kind, period=None):
    root, _ = request_xml(export_envelope(kind, period), f"phase1_{kind}", "compact-typed" if period else "none",
                          period, variable_period=period, allow_voucher_udf=kind == "voucher")
    return collection_nodes(root, kind)


def value(node, tag):
    return (node.findtext(tag) or "").strip() or None


def name_of(node):
    return value(node, "NAME") or node.get("NAME") or value(node, "LANGUAGENAME.LIST/NAME.LIST/NAME")


def verify_company():
    companies = export("company")
    if len(companies) > 1:
        raise SyncError("Multiple Tally companies are loaded. Unload every company except the configured Alton company and retry.")
    if len(companies) != 1 or name_of(companies[0]) != COMPANY or (value(companies[0], "GUID") or "").lower() != GUID:
        raise SyncError("The configured Tally company name and GUID could not be verified")
    for field in ("BOOKSFROM", "STARTINGFROM"):
        reported = value(companies[0], field)
        if reported is not None and reported not in (BOOKS_START.strftime("%Y%m%d"), BOOKS_START.isoformat()):
            raise SyncError("Tally returned an unexpected company book date. Verify the loaded company in Tally and retry.")


def fields_of(node, fields):
    return {field: value(node, tag) for field, tag in fields.items()}


def flag(node, tag):
    result = (value(node, tag) or "").lower()
    if result not in ("", "yes", "no"):
        raise SyncError("Tally returned an unexpected voucher flag")
    return {"yes": True, "no": False}.get(result)


def entries(node, tags, fields):
    for tag in tags:
        lines = node.findall(tag + ".LIST")
        if lines:
            return [fields_of(line, fields) for line in lines]
    return []


def inventory_entries(node):
    movements = [
        {**row, "movement": movement}
        for tag, movement in (("INVENTORYENTRIESIN", "In"), ("INVENTORYENTRIESOUT", "Out"))
        for row in entries(node, (tag,), ITEM_FIELDS)
    ]
    return movements or entries(node, ("ALLINVENTORYENTRIES", "INVENTORYENTRIES"), ITEM_FIELDS)


def record(kind, node, period):
    source_id = (value(node, "GUID") or "").lower()
    if not source_id:
        raise SyncError(f"A Tally {kind} is missing its GUID")
    voucher_date = None
    category = value(node, "PARENT")
    name = name_of(node)
    details = {}
    if kind == "voucher":
        raw_date = value(node, "DATE") or ""
        try:
            if not re.fullmatch(r"[0-9]{8}", raw_date):
                raise ValueError
            voucher_date = datetime.strptime(raw_date, "%Y%m%d").date()
        except ValueError:
            raise SyncError("A Tally voucher has an invalid date") from None
        if not period[0] <= voucher_date <= period[1]:
            raise SyncError("Tally returned a voucher outside the requested period")
        category = value(node, "VOUCHERTYPENAME")
        if not category:
            raise SyncError("A Tally voucher is missing its type")
        name = value(node, "VOUCHERNUMBER") or "Unnumbered"
        details = {
            "party": value(node, "PARTYLEDGERNAME"),
            "narration": value(node, "NARRATION"),
            "cancelled": flag(node, "ISCANCELLED"),
            "optional": flag(node, "ISOPTIONAL"),
            "ledger_entries": entries(node, ("ALLLEDGERENTRIES", "LEDGERENTRIES"), LEDGER_FIELDS),
            "inventory_entries": inventory_entries(node),
        }
    elif kind in ("ledger", "stock_item"):
        details = fields_of(node, {"opening_balance": "OPENINGBALANCE", "closing_balance": "CLOSINGBALANCE"})
        if kind == "stock_item":
            details["unit"] = value(node, "BASEUNITS")
    if not name:
        raise SyncError(f"A Tally {kind} is missing its name")
    return {
        "kind": kind, "source_id": source_id, "name": name, "category": category,
        "voucher_date": voucher_date.isoformat() if voucher_date else None, "details": details,
    }


def months(through):
    start = BOOKS_START
    while start <= through:
        end = start.replace(day=calendar.monthrange(start.year, start.month)[1])
        yield start, min(end, through)
        start = end + timedelta(days=1)


def extraction(through):
    seen = set()
    fiscal_counts = Counter()
    for kind in ("ledger", "stock_item", "stock_group", "voucher"):
        periods = months(through) if kind == "voucher" else [(BOOKS_START, through)]
        for period in periods:
            nodes = export(kind, period)
            if kind != "voucher" and not nodes:
                raise SyncError(f"Tally returned an empty {kind} collection")
            if kind == "voucher":
                start = period[0]
                fiscal_counts[start.year - (start.month < 4)] += len(nodes)
            for node in nodes:
                row = record(kind, node, period)
                key = kind, row["source_id"]
                if key in seen:
                    raise SyncError(f"Tally returned a duplicate {kind} GUID")
                seen.add(key)
                yield row
    if any(fiscal_counts[year] == 0 for year in (2025, 2026)):
        raise SyncError("Tally returned no vouchers for one of the two required financial years")
    print("Voucher counts by fiscal start year:", dict(sorted(fiscal_counts.items())), flush=True)


def json_bytes(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def batches(rows):
    batch = []
    size = 0
    for row in rows:
        row_size = len(json_bytes(row)) + 1
        if row_size > MAX_BATCH_BYTES:
            raise SyncError("A Tally record exceeds the upload size limit")
        if len(batch) == 100 or size + row_size > MAX_BATCH_BYTES:
            yield batch
            batch, size = [], 0
        batch.append(row)
        size += row_size
    if batch:
        yield batch


def send(token, action, run, payload):
    body = json_bytes({"action": action, "run": run, "payload": payload})
    raw = post(INGEST_URL, body, {"Content-Type": "application/json", "X-Tally-Connector-Token": token},
               timeout=30, limit=65536, service=f"ERP {action}", attempts=5)
    try:
        result = json.loads(raw)
    except (ValueError, UnicodeError):
        raise SyncError(f"Invalid response from ERP {action}") from None
    expected = {"begin": "running", "batch": "running", "finish": "complete", "fail": "failed"}[action]
    if not isinstance(result, dict) or result.get("status") != expected:
        raise SyncError(f"Unexpected response from ERP {action}")


def run_sync(token, through):
    counts = Counter()
    if token is None:
        verify_company()
        counts.update(row["kind"] for row in extraction(through))
        verify_company()
        print("Read-only check completed:", dict(counts), flush=True)
        return

    run = str(uuid4())
    print(f"Starting Tally snapshot {run} through {through}", flush=True)
    send(token, "begin", run, {"coverage_end": through.isoformat()})
    try:
        verify_company()
        batch_no = 0
        for batch_no, batch in enumerate(batches(extraction(through)), start=1):
            send(token, "batch", run, {"number": batch_no, "rows": batch})
            counts.update(row["kind"] for row in batch)
        verify_company()
        send(token, "finish", run, {"batches": batch_no, "counts": dict(counts)})
    except (SyncError, KeyboardInterrupt):
        try:
            send(token, "fail", run, {})
        except SyncError:
            print("ERP could not confirm the failure status. Check the snapshot in ERP.", file=sys.stderr)
        raise
    print(f"Published Tally snapshot {run}:", dict(counts), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check", action="store_true", help="Check the export and print counts using local Tally only")
    mode.add_argument("--token-file", type=Path, help="File readable by the Windows task account containing the connector token")
    mode.add_argument("--phase2", action="store_true", help="Use the incremental connector, diagnostics or Windows scheduler")
    if "--phase2" in sys.argv[1:]:
        from phase2 import main as phase2_main
        return phase2_main([argument for argument in sys.argv[1:] if argument != "--phase2"])
    args = parser.parse_args()
    today = datetime.now(IST).date()
    through = max(FIRST_REQUIRED_END, date(today.year + (today.month >= 4), 3, 31))
    try:
        token = None
        if args.token_file:
            try:
                token = args.token_file.read_text(encoding="utf-8-sig").strip()
            except (OSError, UnicodeError):
                raise SyncError("Could not read the connector token file") from None
            if not re.fullmatch(r"[a-f0-9]{64}", token):
                raise SyncError("Invalid connector token format")
        run_sync(token, through)
    except (SyncError, KeyboardInterrupt) as error:
        print(f"Tally sync stopped: {error or 'interrupted'}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
