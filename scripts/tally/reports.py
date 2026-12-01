"""Native XML reports. Response evidence is required to qualify the requested period."""

from dataclasses import dataclass
import hashlib
import re
import xml.etree.ElementTree as ET

from connector import COMPANY, SyncError, add_date_variables, json_bytes, parse_xml, request_xml
from phase2_extract import date_text, display_amount
from report_controls import AS_OF_REPORTS, evidence_matches
from tally_xml import structure

REPORTS = {
    "profit_loss": "Profit and Loss", "balance_sheet": "Balance Sheet", "trial_balance": "Trial Balance",
    "stock_summary": "Stock Summary", "bills_receivable": "Bills Receivable", "bills_payable": "Bills Payable",
    "sales_register": "Sales Register", "purchase_register": "Purchase Register", "cash_flow": "Cash Flow",
}
DSP_REPORTS = {"sales_register", "purchase_register", "cash_flow"}
DSP_FIELDS = {
    "dsp_debit": ("DSPDRAMT", "DSPDRAMTA"),
    "dsp_credit": ("DSPCRAMT", "DSPCRAMTA"),
    "dsp_closing": ("DSPCLAMT", "DSPCLAMTA"),
}
_DATE_WORDS = set("""
    jan january feb february mar march apr april may jun june jul july aug august sep sept september
    oct october nov november dec december from to as on
""".split())


@dataclass(frozen=True)
class Field:
    key: str
    tags: tuple
    kind: str = "amount"


def native_request(report, period, date_format="compact-typed"):
    root = ET.Element("ENVELOPE")
    header = ET.SubElement(root, "HEADER")
    for tag, text in (("VERSION", "1"), ("TALLYREQUEST", "Export"), ("TYPE", "Data"), ("ID", REPORTS[report])):
        ET.SubElement(header, tag).text = text
    variables = ET.SubElement(ET.SubElement(ET.SubElement(root, "BODY"), "DESC"), "STATICVARIABLES")
    for tag, text in (("SVCURRENTCOMPANY", COMPANY), ("SVEXPORTFORMAT", "$$SysName:XML")):
        ET.SubElement(variables, tag).text = text
    add_date_variables(variables, period, date_format)
    return ET.tostring(root, encoding="utf-8")


def leaf(node, tags):
    for tag in tags:
        for match in node.iter(tag):
            if len(match) == 0 and match.text and match.text.strip():
                return match.text.strip()
    return None


def name(node):
    candidate = leaf(node, ("DSPDISPNAME", "DSPDISPLAYNAME", "NAME", "PARTYNAME", "LEDGERNAME",
                            "STOCKITEMNAME", "DSPSHOWNAME", "DISPLAYNAME", "BILLREF", "MONTHNAME"))
    if candidate:
        return candidate
    return node.text.strip() if node.text and node.text.strip() else None


def pairs(root, name_tags, value_tags):
    for parent in root.iter():
        pending = None
        for node in parent:
            if node.tag in name_tags:
                pending = name(node)
            elif node.tag in value_tags and pending:
                yield pending, node
                pending = None


def value_rows(root, row_tags, name_tags):
    for node in root.iter():
        if node.tag.removesuffix(".LIST") in row_tags and (label := leaf(node, name_tags)):
            yield label, node


def records(items, fields, evidence_fields=()):
    result = []
    for label, node in items:
        row = {}
        for field in fields:
            raw = leaf(node, field.tags)
            if field.kind == "date":
                row[field.key] = date_text(raw)
                if raw is not None and row[field.key] is None:
                    raise SyncError("Native report contains an unsupported date field")
            elif field.kind == "amount":
                row[field.key] = display_amount(raw)
            else:
                row[field.key] = raw
        if any(row[field.key] is not None for field in fields if field.kind == "amount" or field.key in evidence_fields):
            result.append((label, row))
    return result


def profit_loss(root):
    return records(pairs(root, ("DSPACCNAME",), ("PLAMT",)), (
        Field("amount", ("PLAMTA", "PLAMT")), Field("debit", ("PLDRAMTA", "DSPDRAMTA")),
        Field("credit", ("PLCRAMTA", "DSPCRAMTA")), Field("main_amount", ("PLMAINAMT", "PLMAINAMTA")),
        Field("sub_amount", ("PLSUBAMT", "PLSUBAMTA")),
    ))


def balance_sheet(root):
    return records(pairs(root, ("BSNAME",), ("BSAMT",)), (
        Field("amount", ("BSAMTA", "BSAMT")), Field("assets", ("BSASSETAMT", "BSASSETAMTA")),
        Field("liabilities", ("BSLIABAMT", "BSLIABAMTA")), Field("main_amount", ("BSMAINAMT", "BSMAINAMTA")),
        Field("sub_amount", ("BSSUBAMT", "BSSUBAMTA")),
    ))


def trial_balance(root):
    return records(pairs(root, ("DSPACCNAME",), ("DSPACCINFO",)), (
        Field("opening_debit", ("DSPOPDRAMTA",)), Field("opening_credit", ("DSPOPCRAMTA",)),
        Field("debit", ("DSPDRAMTA", "DSPTRDRAMTA")), Field("credit", ("DSPCRAMTA", "DSPTRCRAMTA")),
        Field("closing_debit", ("DSPCLDRAMTA",)), Field("closing_credit", ("DSPCLCRAMTA",)),
    ))


def stock_summary(root):
    fields = (Field("quantity", ("DSPCLQTY", "DSPCLQTYA", "CLOSINGBALANCE", "CLOSINGQTY"), "text"),
              Field("rate", ("DSPCLRATE", "DSPCLRATEA", "CLOSINGRATE"), "text"),
              Field("value", ("DSPCLAMT", "DSPCLAMTA", "CLOSINGVALUE", "CLOSINGAMOUNT")),
              Field("godown", ("GODOWNNAME", "GODOWN"), "text"))
    return records(pairs(root, ("DSPACCNAME", "DSPSTKNAME"), ("DSPSTKINFO", "DSPACCINFO")), fields, ("quantity",)) or records(
        value_rows(root, ("STOCKITEM", "STOCKROW", "STOCKSUMMARYROW"), ("STOCKITEMNAME", "NAME")), fields, ("quantity",))


def bill_blocks(root):
    # Native bill-wise exports can place the identity and amounts in adjacent siblings.
    fields = {"BILLCL", "BILLFINAL", "BILLOP", "BILLPDC", "BILLDUE"}
    for parent in root.iter():
        row = None
        for node in parent:
            if node.tag == "BILLFIXED":
                if row is not None and (label := leaf(row, ("BILLREF",))):
                    yield label, row
                row = ET.Element("BILL")
                row.append(node)
            elif row is not None and node.tag in fields:
                row.append(node)
        if row is not None and (label := leaf(row, ("BILLREF",))):
            yield label, row


def bills(root, candidates):
    fields = (Field("party", ("PARTYNAME", "LEDGERNAME", "DSPBILLPARTY", "BILLPARTY"), "text"),
              Field("reference", ("BILLREF", "BILLNAME", "REFERENCE", "REF"), "text"),
              Field("bill_date", ("BILLDATE", "DSPBILLDATE", "DATE"), "date"),
              Field("due_date", ("DUEDATE", "DSPBILLDUEDATE", "BILLDUEDATE", "BILLDUE"), "date"),
              Field("original", ("ORIGINALAMOUNT", "DSPBILLAMT", "BILLOP"), "amount"),
              Field("outstanding", ("OUTSTANDINGAMOUNT", "PENDINGAMOUNT", "DSPBILLOPAMT", "BILLPENDINGAMOUNT",
                                    "BILLCL", "BILLFINAL")))
    return records(value_rows(root, candidates, ("BILLREF", "BILLNAME", "REFERENCE", "NAME", "PARTYNAME")), fields) or (
        records(bill_blocks(root), fields) or records(pairs(root, ("DSPBILLNAME",), ("DSPBILLINFO",)), fields)
    )


def bills_receivable(root):
    return bills(root, ("BILL", "BILLDETAIL", "RECEIVABLE", "BILLRECEIVABLE"))


def bills_payable(root):
    return bills(root, ("BILL", "BILLDETAIL", "PAYABLE", "BILLPAYABLE"))


def register(root, tag):
    fields = (Field("date", ("DATE", "VOUCHERDATE", "DSPVCHDATE"), "date"),
              Field("voucher_number", ("VOUCHERNUMBER", "DSPVCHNUMBER"), "text"),
              Field("party", ("PARTYLEDGERNAME", "PARTYNAME", "DSPVCHPARTY"), "text"),
              Field("amount", ("AMOUNT", "NETAMOUNT", "TOTALAMOUNT", "DSPVCHAMT")),
              Field("taxable", ("TAXABLEAMOUNT",)), Field("tax", ("TAXAMOUNT", "GSTAMOUNT")))
    return records(value_rows(root, ("VOUCHER", "REGISTERROW", tag),
                              ("VOUCHERNUMBER", "PARTYLEDGERNAME", "NAME", "MONTHNAME")), fields) or records(
        pairs(root, ("DSPACCNAME", "DSPVCHNAME", "DSPMONTHNAME"), ("DSPACCINFO", "DSPVCHINFO", "DSPMONTHINFO")), fields)


def safe_period_text(raw):
    text = " ".join((raw or "").split())
    if (not 1 <= len(text) <= 80 or not re.fullmatch(r"[A-Za-z0-9 /.,–—-]+", text)
            or any(word.lower() not in _DATE_WORDS for word in re.findall(r"[A-Za-z]+", text))):
        return None
    return text


def dsp_explicit_range(text):
    parts = re.split(r"\s+(?:to|[-–—])\s+", text.removeprefix("From "), flags=re.I)
    if len(parts) == 2 and (start := date_text(parts[0])) and (end := date_text(parts[1])):
        return start, end
    return None


def dsp_period_rows(root):
    if next(root.iter("DSPPERIOD"), None) is None:
        return None
    rows = []
    labels = set()
    parents = [node for node in root.iter() if any(child.tag in ("DSPPERIOD", "DSPACCINFO") for child in node)]
    for parent in parents:
        label = None
        for node in parent:
            if node.tag == "DSPPERIOD":
                if label is not None or len(node) or not (label := safe_period_text(node.text)):
                    raise SyncError("DSPPERIOD labels are missing, unsupported or ambiguous")
            elif node.tag == "DSPACCINFO":
                if label is None or label.casefold() in labels:
                    raise SyncError("DSPACCINFO is unpaired or uses a duplicate DSPPERIOD")
                row = {"dsp_period": label}
                for key, (container, amount) in DSP_FIELDS.items():
                    wrappers = node.findall(container)
                    leaves = wrappers[0].findall(amount) if wrappers else []
                    if len(wrappers) > 1 or len(leaves) > 1 or (wrappers and len(leaves) != 1) or any(len(x) for x in leaves):
                        raise SyncError("DSP amount group has an ambiguous or unsupported field")
                    text = (leaves[0].text or "").strip() if leaves else ""
                    if re.search(r"[A-Za-z]", text):
                        raise SyncError("DSP amount uses a label or side notation requiring independent verification")
                    row[key] = display_amount(text or None)
                if not any(row[key] is not None for key in DSP_FIELDS):
                    raise SyncError("DSPACCINFO group has no observed numeric fields")
                rows.append((label, row))
                labels.add(label.casefold())
                label = None
        if label is not None:
            raise SyncError("DSPPERIOD is missing its amount group")
    return rows


def sales_register(root):
    rows = dsp_period_rows(root)
    return register(root, "SALESROW") if rows is None else rows


def purchase_register(root):
    rows = dsp_period_rows(root)
    return register(root, "PURCHASEROW") if rows is None else rows


def cash_flow(root):
    period_rows = dsp_period_rows(root)
    if period_rows is not None:
        return period_rows
    fields = (Field("inflow", ("INFLOW", "CASHINFLOW", "DSPIRECEIPTAMT", "DSPRECEIPTAMTA")),
              Field("outflow", ("OUTFLOW", "CASHOUTFLOW", "DSPPAYMENTAMT", "DSPPAYMENTAMTA")),
              Field("net", ("NETAMOUNT", "NETFLOW", "AMOUNT", "DSPNETAMTA")))
    return records(pairs(root, ("DSPACCNAME", "CASHFLOWNAME", "DSPMONTHNAME"),
                         ("DSPACCINFO", "CASHFLOWAMT", "DSPMONTHINFO")), fields) or records(
        value_rows(root, ("CASHFLOWROW", "FLOWROW"), ("NAME", "MONTHNAME", "PARTICULARS")), fields)


PARSERS = {key: globals()[key] for key in REPORTS}
PERIOD_WRAPPERS = {"ENVELOPE", "BODY", "DATA", "REPORT", "REPORTPERIOD", "PERIOD", "REPORTHEADER", "HEADER"}
PERIOD_TAGS = (("REPORTFROMDATE", "FROMDATE", "PERIODFROM", "DSPFROMDATE"),
               ("REPORTTODATE", "TODATE", "PERIODTO", "DSPTODATE"))


def observed_period(root):
    # Request variables echoed under DESC/STATICVARIABLES cannot independently qualify a report.
    def metadata(node):
        if node.tag in PERIOD_WRAPPERS:
            yield node
            for child in node:
                yield from metadata(child)

    found = []
    for tags in PERIOD_TAGS:
        values = set()
        for node in metadata(root):
            for tag in tags:
                for date_node in node.findall(tag):
                    values.add(date_text(date_node.text.strip()) if date_node.text else None)
        found.append(next(iter(values)) if len(values) == 1 else None)
    return tuple(found)


def parse_report(raw, report, period, attestation=None):
    return qualify_report(parse_xml(raw, report), raw, report, period, attestation)


def qualify_report(root, raw, report, period, attestation=None):
    requested = tuple(day.isoformat() for day in period)
    observed = observed_period(root)
    digest = hashlib.sha256(raw).hexdigest()
    parsed = PARSERS[report](root)
    grouped = bool(parsed and "dsp_period" in parsed[0][1])
    ui_verified = evidence_matches(report, parsed, requested, observed, digest, attestation, grouped)
    # DSPPERIOD rows establish a layout only. Column meanings and values need report-specific controls.
    period_verified = ui_verified or (not grouped and observed == requested)
    # Phase 2 routes by the requested period key, including applicable as-of reports.
    if ui_verified:
        observed = requested
    row_dates = [fields.get("date") for _, fields in parsed if fields.get("date")]
    explicit_ranges = [split for _, fields in parsed if grouped and (split := dsp_explicit_range(fields["dsp_period"]))]
    verified = (period_verified and bool(parsed) and all(requested[0] <= day <= requested[1] for day in row_dates)
                and all(requested[0] <= start <= end <= requested[1] for start, end in explicit_ranges))
    qualifier = {"status": "verified" if verified else "unavailable", "observed_from": observed[0],
                 "observed_to": observed[1], "sha256": digest,
                 "period_basis": "as_of" if report in AS_OF_REPORTS else "period",
                 "as_of": requested[1] if verified and report in AS_OF_REPORTS else None,
                 "reason": None if verified else ("unrecognized_rows" if not parsed else "unverified_period_or_totals")}
    rows = []
    if verified:
        for number, (label, details) in enumerate(parsed):
            identifier = hashlib.sha256(json_bytes([number, label])).hexdigest()
            if grouped:
                details = {**details, **{f"{key}_meaning": value for key, value in attestation["column_meanings"].items()}}
            rows.append({"source_id": identifier, "kind": "report", "name": label, "category": REPORTS[report],
                         "record_date": details.get("date") or details.get("bill_date"),
                         "master_id": None, "alter_id": None, "details": details})
    return rows, qualifier


def native_response(report, period, date_format):
    return request_xml(native_request(report, period, date_format), f"native_{report}", date_format,
                       period, variable_period=period)


def extract_report(report, period, attestation=None, date_format="compact-typed"):
    root, raw = native_response(report, period, date_format)
    return qualify_report(root, raw, report, period, attestation)


def report_structure(report, period, date_format="compact-typed"):
    root, _ = native_response(report, period, date_format)
    result = {"report": REPORTS[report], **structure(root), "xml_parse": "ok"}
    if report in DSP_REPORTS:
        result["dsp_period_texts"] = [
            safe_period_text(node.text) if len(node) == 0 else None for node in root.iter("DSPPERIOD")
        ]
    try:
        rows = PARSERS[report](root)
    except SyncError:
        result.update(row_count=None, report_parse="unsupported_field_format")
    else:
        result.update(row_count=len(rows), report_parse="recognized" if rows else "unrecognized_rows")
    return result, observed_period(root)
