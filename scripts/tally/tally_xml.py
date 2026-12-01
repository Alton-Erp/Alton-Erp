"""Strict Tally XML decoding and value-free local diagnostics."""

import codecs
from collections import Counter
from contextlib import contextmanager
from contextvars import ContextVar
import hashlib
import json
import logging
import re
from uuid import uuid4
import xml.etree.ElementTree as ET
from xml.parsers import expat


class SyncError(Exception):
    pass


class XmlResponseError(SyncError):
    def __init__(self, metadata):
        self.metadata = metadata.copy()
        super().__init__(json.dumps(self.metadata, ensure_ascii=True, sort_keys=True))


_CAPTURE = ContextVar("local_tally_capture", default=None)
_HEADER_ENCODING = re.compile(r"""(?:^|;)\s*charset\s*=\s*["']?([a-z0-9_-]{1,32})(?=["'\s;]|$)""", re.I)
_XML_ENCODING = re.compile(r"""^\s*<\?xml\s+[^?]{0,256}?\bencoding\s*=\s*['"]([a-z0-9_-]{1,32})['"]""", re.I)
_XML_ENCODING_BYTES = re.compile(_XML_ENCODING.pattern.encode("ascii"), re.I)
_XML_DECLARATION = re.compile(r"^\s*<\?xml\s+[^?]{0,512}\?>", re.I)
_XML_VERSION = re.compile(r"""\bversion\s*=\s*['"](1\.[01])['"]""")
_BOMS = (
    (codecs.BOM_UTF32_LE, "utf-32", "utf-32-le"), (codecs.BOM_UTF32_BE, "utf-32", "utf-32-be"),
    (codecs.BOM_UTF8, "utf-8-sig", "utf-8"), (codecs.BOM_UTF16_LE, "utf-16", "utf-16-le"),
    (codecs.BOM_UTF16_BE, "utf-16", "utf-16-be"),
)
_UTF8_MULTIBYTE = re.compile(
    rb"[\xc2-\xdf][\x80-\xbf]|(?:\xe0[\xa0-\xbf]|[\xe1-\xec\xee-\xef][\x80-\xbf]|\xed[\x80-\x9f])[\x80-\xbf]"
    rb"|(?:\xf0[\x90-\xbf]|[\xf1-\xf3][\x80-\xbf]|\xf4[\x80-\x8f])[\x80-\xbf]{2}"
)
_REFERENCE_OR_PROTECTED = re.compile(r"(<!\[CDATA\[.*?\]\]>|<!--.*?-->|<\?.*?\?>)|&#(x[0-9A-Fa-f]+|[0-9]+);", re.S)
_DTD = re.compile(r"<!\s*(DOCTYPE|ENTITY)\b", re.I)
MAX_XML_BYTES = 64 * 1024 * 1024
UNBOUND_PREFIX = expat.errors.codes[expat.errors.XML_ERROR_UNBOUND_PREFIX]
_NUMERIC_UDF = re.compile(r"UDF:_UDF_[0-9]+(?:\.LIST)?")
_USER_DESCRIPTION = "UDF:USERDESCRIPTION"
_USER_DESCRIPTION_LIST = _USER_DESCRIPTION + ".LIST"
# The omitted URI is unknown. This URI identifies an Alton-only XML reader convention.
_UDF_COMPAT_NAMESPACE = "urn:alton:tallyprime:compat:undeclared-udf"
_UDF_COMPAT_EXPANDED = "{" + _UDF_COMPAT_NAMESPACE + "}"
_LOG = logging.getLogger("tally.xml")
_NAME = r"(?:[^\W\d]|_)[\w.\-]*"
_QNAME = rf"{_NAME}(?::{_NAME})?"
_MARKUP = re.compile(
    rf'<!--.*?-->|<!\[CDATA\[.*?\]\]>|<\?.*?\?>|<(?P<closing>/)?(?P<name>{_QNAME})'
    r'(?P<attributes>(?:"[^"]*"|\'[^\']*\'|[^<>"\'])*?)>', re.S
)
_XML_ATTRIBUTE = re.compile(rf"""\s+({_QNAME})\s*=\s*(?:"([^"]*)"|'([^']*)')""")
_SAFE_EXACT_TAGS = set("""
    ENVELOPE HEADER BODY DATA DESC STATICVARIABLES COLLECTION TALLYMESSAGE RESPONSE REPORT REPORTHEADER REPORTPERIOD
    PERIOD OBJECT STATUS LINEERROR VERSION VOUCHER DATE GUID MASTERID ALTERID FROMDATE TODATE PERIODFROM PERIODTO STARTDATE
    ENDDATE ASOFDATE NAME AMOUNT NETAMOUNT NETFLOW INFLOW OUTFLOW QUANTITY PARTICULARS REFERENCE REF MONTHNAME NARRATION
    FLOWROW REGISTERROW SALESROW PURCHASEROW RECEIVABLE PAYABLE DUEDATE OUTSTANDINGAMOUNT PENDINGAMOUNT CLOSINGVALUE
    TOTALAMOUNT OPENINGBALANCE CLOSINGBALANCE CLOSINGQTY ACTUALQTY BILLEDQTY TOTAL DEBIT CREDIT GODOWN LEDGER GROUP
""".split())
_SAFE_TAG_PREFIX = re.compile(
    r"^(DSP|BS|PL|TB|SV|REPORT|PERIOD|TALLY|VOUCHER|STOCK|BILL|CASH|GODOWN|SALES|PURCHASE|LEDGER|ACC|OPENING|CLOSING|GST|TDS)[A-Z0-9_.-]{1,44}$"
)
_AMOUNT_TAG = re.compile(r"AMT|AMOUNT|BALANCE|CREDIT|DEBIT|INFLOW|OUTFLOW|NETFLOW|VALUE", re.I)
_SHORT_AMOUNT_TAGS = {"BILLCL", "BILLOP", "BILLFINAL", "BILLPDC"}
_PERIOD_TAG = re.compile(r"(FROM|TO|START|END|ASOF)(DATE|PERIOD)$|PERIOD(FROM|TO|START|END|DATE)?$")
_SAFE_REQUEST_TEXT = {
    "VERSION": r"1", "TALLYREQUEST": r"Export", "TYPE": r"[A-Za-z ]{1,32}",
    "ID": r"[A-Za-z ]{1,64}", "SVEXPORTFORMAT": r"\$\$SysName:XML",
    "SVFROMDATE": r"[0-9A-Za-z-]{8,16}", "SVTODATE": r"[0-9A-Za-z-]{8,16}",
    "FETCH": r"[A-Za-z0-9_.,* ]{1,2000}", "FILTER": r"[A-Za-z0-9]{1,64}", "FILTERS": r"[A-Za-z0-9]{1,64}",
    "SYSTEM": (
        r"(?:Yes|\$Date (?:>=|<=) (?:##SV(?:From|To)Date|\$\$Date:\"[0-9]{2}-[A-Za-z]{3}-[0-9]{4}\")"
        r"|\$AlterID (?:>|<=) -?[0-9]{1,18})(?: AND (?:\$Date (?:>=|<=) "
        r"(?:##SV(?:From|To)Date|\$\$Date:\"[0-9]{2}-[A-Za-z]{3}-[0-9]{4}\")|\$AlterID (?:>|<=) -?[0-9]{1,18}))*"
    ),
}


def safe_tag(tag):
    # ElementTree expands namespace identifiers to {URI}name. Never emit the URI.
    local = tag.rsplit("}", 1)[-1].rsplit(":", 1)[-1]
    return local if local in _SAFE_EXACT_TAGS or _SAFE_TAG_PREFIX.fullmatch(local) else "[unclassified]"


def structure(root):
    tags = Counter()
    edges = Counter()
    for node in root.iter():
        parent = safe_tag(node.tag)
        tags[parent] += 1
        for child in node:
            edges[parent, safe_tag(child.tag)] += 1
    return {
        "xml_root": safe_tag(root.tag),
        "element_frequencies": dict(sorted(tags.items())),
        "parent_child": [{"parent": p, "child": c, "count": n} for (p, c), n in sorted(edges.items())],
        "period_fields": sorted(tag for tag in tags if _PERIOD_TAG.search(tag)),
        "amount_fields": sorted(tag for tag in tags if _AMOUNT_TAG.search(tag) or tag in _SHORT_AMOUNT_TAGS),
    }


def sanitized_request(body):
    root = ET.fromstring(body)
    for node in root.iter():
        for key, value in list(node.attrib.items()):
            if key not in ("TYPE", "NAME", "ISMODIFY") or not re.fullmatch(r"[A-Za-z0-9 ]{1,64}", value):
                del node.attrib[key]
        node.tail = None
        if node.text and not re.fullmatch(_SAFE_REQUEST_TEXT.get(node.tag, r"(?!)"), node.text):
            node.text = "[redacted]"
    return ET.tostring(root, encoding="unicode")


@contextmanager
def local_capture(folder):
    if folder is None:
        yield
        return
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"tally-structure-{uuid4().hex}.jsonl"
    # Each invocation gets a fresh file. It is never read by the queue or uploader.
    with path.open("x", encoding="utf-8") as stream:
        token = _CAPTURE.set(stream)
        try:
            yield
        finally:
            _CAPTURE.reset(token)


def save_trace(body, metadata):
    stream = _CAPTURE.get()
    if stream is None:
        return
    entry = {"sanitized_request_xml": sanitized_request(body), **metadata}
    stream.write(json.dumps(entry, ensure_ascii=True, sort_keys=True) + "\n")
    stream.flush()


def capture_enabled():
    return _CAPTURE.get() is not None


TALLY_HEADERS = {"Content-Type": "text/xml; charset=utf-8"}


def encode_export_request(body, encoding):
    if encoding == "utf-16":
        return body.decode("utf-8").encode("utf-16"), {"Content-Type": "UTF-16"}
    if encoding == "utf-8":
        return body, TALLY_HEADERS
    raise SyncError("Unsupported Tally request encoding")


def response_content_type(raw):
    if not raw:
        return None, None
    mime = raw.split(";", 1)[0].strip().lower()
    bare_encoding = _codec(raw.strip()) if ";" not in raw else None
    if bare_encoding in {"utf-8", "utf-16", "ascii"}:
        return bare_encoding, bare_encoding
    charset = _HEADER_ENCODING.search(raw)
    name = _codec(charset[1]) if charset else None
    if mime not in {"text/xml", "application/xml", "text/plain", "text/html", "application/octet-stream"}:
        mime = "other"
    return (f"{mime}; charset={name}" if name else mime), name


def _codec(name):
    if not name:
        return None
    try:
        value = codecs.lookup(name).name
    except LookupError:
        return "unsupported"
    return value if value in {
        "ascii", "utf-8", "utf-8-sig", "utf-16", "utf-16-le", "utf-16-be",
        "utf-32", "utf-32-le", "utf-32-be", "cp1252", "iso8859-1",
    } else "unsupported"


def detect_encoding(raw, http_charset):
    bom = _matched_bom(raw)
    if bom:
        return bom[1], bom[2], "bom"
    for candidate in ("utf-32-le", "utf-32-be", "utf-16-le", "utf-16-be"):
        width = 4 if "32" in candidate else 2
        units = {character.encode(candidate) for character in " \t\r\n"}
        offset = 0
        while offset < 128 and raw[offset:offset + width] in units:
            offset += width
        if raw.startswith("<".encode(candidate), offset):
            return candidate, candidate, "byte_pattern"
    declaration = _XML_ENCODING_BYTES.search(raw[:512])
    if declaration:
        detected = _codec(declaration[1].decode("ascii"))
        return detected, detected, "xml_declaration"
    detected = _codec(http_charset)
    if detected and not (detected.startswith(("utf-16", "utf-32")) and raw.lstrip().startswith(b"<")):
        return detected, detected, "http_charset"
    return "utf-8", "utf-8", "xml_default"


def _matched_bom(raw):
    return next((match for match in _BOMS if raw.startswith(match[0])), None)


def _declared_encoding(xml_prefix):
    declaration = _XML_ENCODING.search(xml_prefix[:512])
    return _codec(declaration[1]) if declaration else None


def _declaration_metadata(trace, xml_prefix):
    declaration = _XML_DECLARATION.match(xml_prefix[:512])
    version = _XML_VERSION.search(declaration[0]) if declaration else None
    trace.update(xml_declaration_present=bool(declaration), xml_version=version[1] if version else None,
                 xml_declared_encoding=_declared_encoding(xml_prefix))


def _has_encoding_conflict(trace):
    detected = trace["detected_encoding"]
    return any(
        name not in (None, detected) and not (name in ("utf-16", "utf-32") and detected.startswith(name))
        for name in (trace["xml_declared_encoding"], _codec(trace.get("http_charset")))
    )


def _open_element_before_error(prefix):
    stack = []
    for match in _MARKUP.finditer(prefix):
        name = match.group("name")
        if name is None:
            continue
        if match.group("closing"):
            if not stack or stack.pop() != name:
                return None
        elif not match.group("attributes").rstrip().endswith("/"):
            stack.append(name)
    return safe_tag(stack[-1]) if stack else None


def _record_decode_error(trace, raw, error):
    # The decoder's byte indices refer to its input, which can omit a signature.
    original = error.object
    start, end = error.start, error.end
    utf8 = trace["detected_encoding"] == "utf-8"
    try:
        prefix = original[:start].decode(error.encoding).removeprefix("\ufeff")
    except UnicodeError:
        prefix = ""
    signature_size = len(raw) - len(original)
    sequence = None
    multibyte = None
    if utf8:
        if error.reason == "invalid start byte":
            sequence = "stray_continuation" if 0x80 <= original[start] <= 0xBF else "invalid_start"
        elif error.reason == "invalid continuation byte":
            sequence = "invalid_continuation"
            trace["rejected_continuation_hex"] = original[end:end + 1].hex() or None
        elif error.reason == "unexpected end of data":
            sequence = "truncated_sequence"
        else:
            sequence = "invalid_utf8"
        multibyte = bool(_UTF8_MULTIBYTE.search(original, 0, start) or _UTF8_MULTIBYTE.search(original, end))
    trace.update(_response_tags(prefix))
    trace.update(parser_error=type(error).__name__, encoding_error_reason=error.reason,
                 encoding_error_byte=start + signature_size, invalid_sequence_length=end - start,
                 offending_bytes_hex=original[start:end].hex(), utf8_sequence_class=sequence,
                 valid_utf8_multibyte_elsewhere=multibyte,
                 encoding_pattern=("valid_utf8_sequences_and_invalid_bytes" if multibyte else "encoding_unestablished"),
                 encoding_error_element=_open_element_before_error(prefix))
    _declaration_metadata(trace, prefix)
    trace["encoding_conflict"] = _has_encoding_conflict(trace)


def _lineerror(raw):
    if raw is None:
        return None
    normalized = raw.casefold()
    for label, pattern in (
        ("company_scope", r"company.*(?:not found|not open|not loaded|does not exist)"),
        ("collection_or_report", r"(?:collection|report).*(?:not found|does not exist|unknown)|unknown (?:collection|report)"),
        ("tdl_formula", r"formula|tdl|expression"),
        ("date_or_period", r"date|period"),
        ("authentication", r"authoriz|access denied|login"),
    ):
        if re.search(pattern, normalized):
            return {"present": True, "category": label}
    return {"present": True, "category": "redacted"}


def _response_tags(text):
    # Best-effort metadata on invalid XML. This path never emits unknown values or text excerpts.
    prefix = text[:16384]
    prefix = re.sub(r"<\?.*?\?>|<!--.*?-->", "", prefix, flags=re.S).lstrip()
    root = re.match(r"<([A-Za-z_][A-Za-z0-9_.:-]*)\b", prefix)
    status = re.search(r"<STATUS>\s*(-?[0-9]{1,3})\s*</STATUS>", prefix, re.I)
    error = re.search(r"<LINEERROR(?:\s[^>]*)?>([^<]{0,2048})", prefix, re.I)
    return {
        "xml_root": safe_tag(root[1]) if root else None,
        "tally_status": int(status[1]) if status else None,
        "lineerror": _lineerror(error[1]) if error else None,
    }


def namespace_failure(xml, line, column):
    """Locate unbound names at the failed start tag. The strict parser remains authoritative."""
    offset = 0
    for _ in range(1, line):
        end = _NEWLINE.search(xml, offset)
        if end is None:
            return None
        offset = end.end()
    offset += column
    bindings = [set()]
    encountered = set()
    for tag in _MARKUP.finditer(xml):
        if tag.start() > offset:
            break
        if tag.group("name") is None:
            continue
        if tag.group("closing"):
            if len(bindings) > 1:
                bindings.pop()
            continue
        attributes = list(_XML_ATTRIBUTE.finditer(tag.group("attributes")))
        current = bindings[-1].copy()
        for attribute in attributes:
            key = attribute[1]
            if key == "xmlns" or key.startswith("xmlns:"):
                encountered.add(key)
                if attribute[2] or attribute[3]:
                    current.add(key)
                else:
                    current.discard(key)
        if tag.start() <= offset < tag.end():
            names = [("element", tag.group("name"))] + [("attribute", item[1]) for item in attributes]
            missing = []
            for kind, qname in names:
                prefix, sep, _ = qname.partition(":")
                if sep and prefix not in ("xml", "xmlns") and "xmlns:" + prefix not in current:
                    missing.append({"kind": kind, "qname": qname, "prefix": prefix})
            return {
                "unbound": missing[:16],
                "element_qname": tag.group("name"),
                "in_scope_namespace_declarations": sorted(current),
                "encountered_namespace_declarations": sorted(encountered),
            }
        if not tag.group("attributes").rstrip().endswith("/"):
            bindings.append(current)
    return None


_NEWLINE = re.compile(r"\r\n|\n|\r")


def _record_parse_error(trace, error, xml):
    trace.update(parser_error=type(error).__name__, parser_code=error.code,
                 parser_reason=expat.ErrorString(error.code), parser_line=error.position[0],
                 parser_column=error.position[1])
    if error.code == UNBOUND_PREFIX:
        trace["namespace_failure"] = namespace_failure(xml, *error.position)


def _insert_udf_binding(xml, trace):
    failure = trace.get("namespace_failure") or {}
    unbound = failure.get("unbound", [])
    trigger = failure.get("element_qname")
    encoding = trace["detected_encoding"]
    proven_unicode = encoding == "utf-8" or (encoding in ("utf-16-le", "utf-16-be")
                      and trace["encoding_source"] in ("bom", "byte_pattern"))
    if (trace["http_status"] != 200 or not proven_unicode or trace["encoding_conflict"]
            or trace["raw_invalid_control_count"] or trace["other_invalid_reference_count"]
            or not trigger or not (_NUMERIC_UDF.fullmatch(trigger) or trigger == _USER_DESCRIPTION_LIST)
            or not unbound or unbound[0] != {"kind": "element", "qname": trigger, "prefix": "UDF"}
            or any(name["prefix"] != "UDF" for name in unbound)
            or "xmlns:UDF" in failure.get("in_scope_namespace_declarations", [])):
        return None
    opening = next((tag for tag in _MARKUP.finditer(xml) if tag.group("name") is not None), None)
    if (opening is None or opening.group("closing") or opening.group("name") != "ENVELOPE"
            or any(attr[1] == "xmlns:UDF" for attr in _XML_ATTRIBUTE.finditer(opening.group("attributes")))):
        return None
    position = opening.end("name")
    return xml[:position] + f' xmlns:UDF="{_UDF_COMPAT_NAMESPACE}"' + xml[position:]


class _UdfTreeBuilder(ET.TreeBuilder):
    def __init__(self):
        super().__init__()
        self.compatibility_bindings = []

    def start_ns(self, prefix, uri):
        if uri == _UDF_COMPAT_NAMESPACE:
            self.compatibility_bindings.append(prefix)


def _compat_qname(expanded):
    return "UDF:" + expanded[len(_UDF_COMPAT_EXPANDED):]


def _validate_udf_voucher_scope(root, repair_info):
    collection = root.find("./BODY/DATA/COLLECTION")
    if root.tag != "ENVELOPE" or (root.findtext("./HEADER/STATUS") or "").strip() != "1" or collection is None:
        return False
    qnames, rejected, elements, misplaced = set(), set(), set(), set()
    stack = [(root, None, False)]
    while stack:
        node, parent, in_voucher = stack.pop()
        in_voucher = in_voucher or (parent is collection and node.tag in ("VOUCHER", "OBJECT"))
        qname = _compat_qname(node.tag) if node.tag.startswith(_UDF_COMPAT_EXPANDED) else None
        attrs = {_compat_qname(key) for key in node.attrib if key.startswith(_UDF_COMPAT_EXPANDED)}
        qnames.update(attrs)
        if qname:
            qnames.add(qname)
            elements.add(qname)
            if not (_NUMERIC_UDF.fullmatch(qname) or qname == _USER_DESCRIPTION_LIST or (
                qname == _USER_DESCRIPTION and parent is not None
                and parent.tag == _UDF_COMPAT_EXPANDED + "USERDESCRIPTION.LIST"
            )):
                rejected.add(qname)
            if not in_voucher:
                misplaced.add(qname)
        elif attrs:
            # The omission gives no evidence for UDF-qualified attributes on unrelated elements.
            misplaced.update(attrs)
        stack.extend((child, node, in_voucher) for child in node)
    repair_info["udf_qnames"] = sorted(qnames)[:24]
    repair_info["unrecognized_udf_elements"] = sorted(rejected)[:24]
    repair_info["unrecognized_udf_lists"] = sorted(name for name in rejected if name.endswith(".LIST"))[:24]
    repair_info["out_of_scope_udf_qnames"] = sorted(misplaced)[:24]
    return not rejected and not misplaced and repair_info["trigger_qname"] in elements


def parse(raw, kind, meta=None, *, allow_voucher_udf=False, require_consistent_encoding=False):
    trace = meta if meta is not None else {
        "template": kind, "requested_range": None, "date_strategy": None, "http_status": None, "content_type": None,
    }
    trace.update(response_bytes=trace.get("response_bytes", len(raw)), known_invalid_reference_count=0,
                 other_invalid_reference_count=0, xml_root=None, tally_status=None, lineerror=None,
                 parser_error=None, parser_line=None, parser_column=None)
    if len(raw) > MAX_XML_BYTES:
        trace["parser_error"] = "ResponseTooLarge"
        raise XmlResponseError(trace)
    decoder, detected, source = detect_encoding(raw, trace.get("http_charset"))
    bom = _matched_bom(raw)
    trace.update(detected_encoding=detected, encoding_source=source, encoding_bom=bom[2] if bom else None,
                 encoding_bom_bytes=len(bom[0]) if bom else 0)
    if capture_enabled() or require_consistent_encoding:
        trace["original_response_sha256"] = hashlib.sha256(raw).hexdigest()
    if decoder == "unsupported":
        trace["parser_error"] = "UnsupportedEncoding"
        raise XmlResponseError(trace)
    try:
        xml = raw.decode(decoder)
    except UnicodeDecodeError as error:
        trace["original_response_sha256"] = hashlib.sha256(raw).hexdigest()
        _record_decode_error(trace, raw, error)
        raise XmlResponseError(trace) from None
    except UnicodeError as error:
        trace["parser_error"] = type(error).__name__
        raise XmlResponseError(trace) from None

    trace.update(_response_tags(xml))
    trace["raw_invalid_control_count"] = sum(
        1 for char in xml if (ord(char) < 32 and char not in "\t\r\n") or ord(char) in (0xFFFE, 0xFFFF))
    _declaration_metadata(trace, xml)
    trace["encoding_conflict"] = _has_encoding_conflict(trace)
    trace["encoding_pattern"] = "consistent_with_selected_decoder"
    if require_consistent_encoding and trace["encoding_conflict"]:
        trace["parser_error"] = "EncodingConflict"
        raise XmlResponseError(trace)

    def repair(match):
        if match[1]:
            return match[1]
        reference = match[2]
        is_hex = reference.startswith("x")
        significant = (reference[1:] if is_hex else reference).lstrip("0")
        point = int(significant or "0", 16 if is_hex else 10) if len(significant) <= 7 else 0x110000
        if point == 4:
            trace["known_invalid_reference_count"] += 1
            return ""
        if not (point in (9, 10, 13) or 0x20 <= point <= 0xD7FF
                or 0xE000 <= point <= 0xFFFD or 0x10000 <= point <= 0x10FFFF):
            trace["other_invalid_reference_count"] += 1
        return match[0]

    # Ignore declarations in comments/CDATA, but reject an actual DTD before parsing.
    structural = re.sub(r"<!\[CDATA\[.*?\]\]>|<!--.*?-->|<\?.*?\?>", "", xml, flags=re.S)
    if _DTD.search(structural):
        trace["parser_error"] = "ForbiddenDtd"
        raise XmlResponseError(trace)
    prepared = _REFERENCE_OR_PROTECTED.sub(repair, xml)
    try:
        root = ET.fromstring(prepared)
    except ET.ParseError as error:
        _record_parse_error(trace, error, prepared)
        if allow_voucher_udf and error.code == UNBOUND_PREFIX:
            trace["original_response_sha256"] = trace.get("original_response_sha256") or hashlib.sha256(raw).hexdigest()
        normalized = _insert_udf_binding(prepared, trace) if allow_voucher_udf and error.code == UNBOUND_PREFIX else None
        if normalized is None:
            raise XmlResponseError(trace) from None
        trace["original_response_sha256"] = hashlib.sha256(raw).hexdigest()
        repair_info = {"prefix": "UDF", "trigger_qname": trace["namespace_failure"]["element_qname"],
                       "namespace": _UDF_COMPAT_NAMESPACE, "namespace_source": "alton_internal",
                       "initial_parser_code": error.code, "initial_line": error.position[0],
                       "initial_column": error.position[1], "applied": False}
        trace["namespace_repair"] = repair_info
        normalized_utf8 = normalized.encode("utf-8")
        if len(normalized_utf8) > MAX_XML_BYTES:
            trace["parser_error"] = "NormalizedResponseTooLarge"
            raise XmlResponseError(trace) from None
        builder = _UdfTreeBuilder()
        try:
            root = ET.fromstring(normalized, parser=ET.XMLParser(target=builder))
        except ET.ParseError as reparse_error:
            _record_parse_error(trace, reparse_error, normalized)
            raise XmlResponseError(trace) from None
        # The inserted root UDF declaration must be the only use of our reserved URI.
        # Independent, valid source namespace bindings keep their original meaning.
        if builder.compatibility_bindings != ["UDF"]:
            trace["parser_error"] = "UdfCompatibilityBindingConflict"
            raise XmlResponseError(trace) from None
        if not _validate_udf_voucher_scope(root, repair_info):
            trace["parser_error"] = "UdfCompatibilityScopeRejected"
            raise XmlResponseError(trace) from None
        repair_info.update(applied=True, strict_reparse=True)
        trace.update(normalized_response_sha256=hashlib.sha256(normalized_utf8).hexdigest(),
                     parser_error=None, parser_code=None, parser_reason=None, parser_line=None, parser_column=None)
    trace["xml_root"] = safe_tag(root.tag)
    status = root.findtext("./HEADER/STATUS")
    errors = root.findall(".//LINEERROR")
    if root.tag == "LINEERROR":
        errors.append(root)
    if status is not None:
        trace["tally_status"] = int(status.strip()) if re.fullmatch(r"-?[0-9]{1,3}", status.strip()) else "non_numeric"
    if errors:
        trace["lineerror"] = _lineerror(errors[0].text or "")
    if capture_enabled():
        trace.update(structure(root))
    if root.tag == "RESPONSE" or errors or (status is not None and status.strip() != "1"):
        trace["parser_error"] = "TallyExportRejected"
        raise XmlResponseError(trace)
    if trace["known_invalid_reference_count"] and "normalized_response_sha256" not in trace:
        trace["original_response_sha256"] = trace.get("original_response_sha256") or hashlib.sha256(raw).hexdigest()
        trace["normalized_response_sha256"] = hashlib.sha256(prepared.encode("utf-8")).hexdigest()
    if trace.get("namespace_repair", {}).get("applied"):
        _LOG.info("Tally voucher XML compatibility applied: %s", json.dumps({
            "template": kind, "namespace_repair": trace["namespace_repair"],
            "original_response_sha256": trace["original_response_sha256"],
            "normalized_response_sha256": trace["normalized_response_sha256"],
        }, sort_keys=True))
    return root
