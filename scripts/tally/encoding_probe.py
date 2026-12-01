"""Read-only loopback probe for Tally full-detail response encoding."""

import argparse
from datetime import date
import hashlib
from http.client import HTTPConnection, HTTPException
import json
import sys

from namespace_probe import build
from tally_xml import MAX_XML_BYTES, XmlResponseError, encode_export_request, parse, response_content_type


def probe(period, variable_period, encoding, master_id=None):
    body, headers = encode_export_request(build(period, True, variable_period, master_id), encoding)
    trace = {"template": "phase2_voucher_detail", "date_strategy": "wide:compact-typed",
             "requested_range": [day.isoformat() for day in period],
             "variable_range": [day.isoformat() for day in variable_period],
             "request_encoding": encoding, "request_content_type": headers["Content-Type"],
             "identity_filter_requested": master_id is not None}
    connection = HTTPConnection("127.0.0.1", 9000, timeout=90)
    try:
        connection.request("POST", "/", body=body, headers=headers)
        with connection.getresponse() as response:
            trace["http_status"] = response.status
            trace["content_type"], trace["http_charset"] = response_content_type(response.getheader("Content-Type"))
            raw = response.read(MAX_XML_BYTES + 1)
    except (OSError, HTTPException):
        return {**trace, "parser_error": "HttpTransportError"}
    finally:
        connection.close()
    trace["response_bytes"] = len(raw)
    if len(raw) > MAX_XML_BYTES:
        return {**trace, "parser_error": "ResponseTooLarge"}
    trace["original_response_sha256"] = hashlib.sha256(raw).hexdigest()
    try:
        root = parse(raw, "phase2_voucher_detail", trace, allow_voucher_udf=True, require_consistent_encoding=True)
    except XmlResponseError as error:
        return error.metadata
    collection = root if root.tag == "COLLECTION" else root.find("./BODY/DATA/COLLECTION")
    if trace["http_status"] != 200 or collection is None or any(node.tag not in ("VOUCHER", "OBJECT") for node in collection):
        return {**trace, "parser_error": "UnexpectedVoucherCollection"}
    if master_id is not None:
        matching = len(collection) == 1 and collection[0].findtext("MASTERID", "").strip() == str(master_id)
        if not matching:
            return {**trace, "rows": len(collection), "parser_error": "RequestedMasterIdNotVerified"}
    return {**trace, "rows": len(collection)}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--from", dest="start", type=date.fromisoformat, default=date(2026, 3, 1))
    parser.add_argument("--to", dest="end", type=date.fromisoformat, default=date(2026, 3, 31))
    parser.add_argument("--book-from", type=date.fromisoformat, default=date(2025, 4, 1))
    parser.add_argument("--book-to", type=date.fromisoformat, default=date(2027, 3, 31))
    parser.add_argument("--request-encoding", choices=("utf-8", "utf-16", "compare"), default="compare")
    parser.add_argument("--master-id", type=int, help="Optional internal voucher identity for a local isolated probe")
    args = parser.parse_args(argv)
    if not args.book_from <= args.start <= args.end <= args.book_to or (args.end - args.start).days >= 31:
        parser.error("Choose a date range of at most 31 days within the selected book window")
    if args.master_id is not None and not 1 <= args.master_id <= 999999999999999999:
        parser.error("MasterID must be a positive integer with at most 18 digits")
    failed = False
    for encoding in ("utf-8", "utf-16") if args.request_encoding == "compare" else (args.request_encoding,):
        result = probe((args.start, args.end), (args.book_from, args.book_to), encoding, args.master_id)
        print(json.dumps(result, ensure_ascii=True, sort_keys=True), flush=True)
        failed |= bool(result.get("parser_error"))
    return 2 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
