"""Allowlisted Phase 2 Tally collection exports and accounting normalization."""

from collections import Counter
from datetime import date, datetime
from decimal import Decimal, localcontext
import hashlib
import re

from connector import SyncError, collection_nodes, export_envelope, flag, json_bytes, name_of, request_xml, value
from detail_batches import check_identities

MASTER_TYPES = {
    "group": ("Group", "GUID,Name,Parent,IsRevenue,IsDeemedPositive"),
    "ledger": ("Ledger", "GUID,Name,Parent,OpeningBalance,ClosingBalance,TaxType,GSTRegistrationType,GSTIN,"
                        "IncomeTaxNumber,PANNumber,IsBillWiseOn"),
    "voucher_type": ("Voucher Type", "GUID,Name,Parent,NumberingMethod,IsActive"),
    "cost_centre": ("Cost Centre", "GUID,Name,Parent,Category"),
    "cost_category": ("Cost Category", "GUID,Name,AllocateRevenue,AllocateNonRevenue"),
}
STOCK_TYPES = {
    "stock_item": ("Stock Item", "GUID,Name,Parent,BaseUnits,AdditionalUnits,OpeningBalance,ClosingBalance,"
                                 "ClosingValue,GSTApplicable,HSNCode,GodownAllocations.*,BatchAllocations.*"),
    "stock_group": ("Stock Group", "GUID,Name,Parent"),
    "unit": ("Unit", "GUID,Name,OriginalName,Symbol,FormalName,BaseUnits,AdditionalUnits,Conversion"),
    "godown": ("Godown", "GUID,Name,Parent"),
}
INDEX = ("Voucher", "GUID,MasterID,AlterID,Date")
POWERSHELL_VOUCHER = (
    "Voucher", "GUID,MasterID,AlterID,Date,VoucherTypeName,VoucherNumber,IsCancelled,IsOptional",
)
LEDGER_TAGS = ("ALLLEDGERENTRIES", "LEDGERENTRIES")
INVENTORY_TAGS = ("ALLINVENTORYENTRIES", "INVENTORYENTRIES")
MOVEMENT_TAGS = ("INVENTORYENTRIESIN", "INVENTORYENTRIESOUT")
CHILDREN = {
    "bill_allocations": ("BILLALLOCATIONS",),
    "batch_allocations": ("BATCHALLOCATIONS",),
    "godown_allocations": ("GODOWNALLOCATIONS",),
    "accounting_allocations": ("ACCOUNTINGALLOCATIONS",),
    "cost_categories": ("CATEGORYALLOCATIONS",),
    "cost_centres": ("COSTCENTREALLOCATIONS",),
    "gst_rates": ("RATEDETAILS", "GSTRATEDETAILS"),
    "tds_allocations": ("TDSALLOCATIONS", "TDSDETAILS"),
}
VOUCHER = (
    "Voucher",
    "GUID,MasterID,AlterID,Date,VoucherNumber,VoucherTypeName,VoucherTypeGUID,PartyLedgerName,Narration,"
    "Reference,ReferenceDate,IsCancelled,IsOptional,IsInvoice,GSTRegistrationType,GSTNatureOfReturn,"
    "GSTClass,PlaceOfSupply,TDSNatureOfPayment,TDSSection,AllLedgerEntries.*,LedgerEntries.*,"
    "AllInventoryEntries.*,InventoryEntries.*,InventoryEntriesIn.*,InventoryEntriesOut.*",
)

DECIMAL = re.compile(r"[+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)")
DISPLAY_DECIMAL = re.compile(r"([+-]?[0-9][0-9,.]*)(?:\s*(Dr|Cr))?", re.IGNORECASE)
NUMBER_FIELDS = {"amount", "closing_value", "rate_of_tax", "taxable_amount", "tax_amount"}
LINE_FIELDS = {
    key.lower(): key for key in (
        "NAME", "LEDGERNAME", "STOCKITEMNAME", "AMOUNT", "ISDEEMEDPOSITIVE", "ACTUALQTY", "BILLEDQTY",
        "RATE", "GODOWNNAME", "DESTINATIONGODOWNNAME", "BATCHNAME", "BILLTYPE", "BILLCREDITPERIOD",
        "CREDITPERIOD", "DUEDATE", "CATEGORY", "GSTDUTYHEAD", "GSTRATE", "GSTCLASS", "TDSNATUREOFPAYMENT",
        "TDSSECTION", "TAXABLEAMOUNT", "TAXAMOUNT", "RATEOFTAX", "CLOSINGBALANCE", "CLOSINGVALUE",
    )
}
LINE_FIELDS.update({
    "ledger": "LEDGERNAME", "item": "STOCKITEMNAME", "actual_quantity": "ACTUALQTY",
    "billed_quantity": "BILLEDQTY", "due_date": "DUEDATE", "godown": "GODOWNNAME",
    "destination_godown": "DESTINATIONGODOWNNAME", "batch": "BATCHNAME", "closing_value": "CLOSINGVALUE",
    "rate_of_tax": "RATEOFTAX", "taxable_amount": "TAXABLEAMOUNT", "tax_amount": "TAXAMOUNT",
})
for duplicates in ("ledgername", "stockitemname", "actualqty", "billedqty", "duedate", "godownname",
                   "destinationgodownname", "batchname", "closingvalue", "rateoftax", "taxableamount", "taxamount"):
    del LINE_FIELDS[duplicates]
TAX_FIELDS = {
    "gst_registration_type": "GSTREGISTRATIONTYPE", "gst_nature": "GSTNATUREOFRETURN",
    "gst_class": "GSTCLASS", "place_of_supply": "PLACEOFSUPPLY",
    "tds_nature": "TDSNATUREOFPAYMENT", "tds_section": "TDSSECTION",
}


def decimal_text(raw):
    if raw is None:
        return None
    if not DECIMAL.fullmatch(raw) or len(raw) > 100:
        raise SyncError("Unexpected Tally signed decimal representation")
    return raw


def display_amount(raw):
    """Normalize report numeric cells while preserving explicit debit/credit signs."""
    if raw is None:
        return None
    if DECIMAL.fullmatch(raw):
        return decimal_text(raw)
    match = DISPLAY_DECIMAL.fullmatch(raw)
    if not match:
        raise SyncError("Unexpected Tally report amount representation")
    number, side = match.groups()
    if "," in number and not re.fullmatch(r"[+-]?[0-9]{1,3}(?:,[0-9]{2})*,[0-9]{3}(?:\.[0-9]+)?|[+-]?[0-9]{1,3}(?:,[0-9]{3})+(?:\.[0-9]+)?", number):
        raise SyncError("Unexpected Tally grouping in a report amount")
    clean = decimal_text(number.replace(",", ""))
    if side and not clean.startswith(("-", "+")) and side.lower() == "dr" and Decimal(clean):
        return "-" + clean
    return clean


def date_text(raw):
    if not raw:
        return None
    for fmt in ("%Y%m%d", "%Y-%m-%d", "%d-%b-%Y", "%d-%m-%Y", "%d/%m/%Y", "%d-%b-%y"):
        try:
            return datetime.strptime(raw, fmt).date().isoformat()
        except ValueError:
            pass
    return None


def collection(kind, spec, variables=None, selection=None, alter=None, *, use_variables=True,
               date_format="compact-typed", filter_tag=None, variable_filter=True,
               template=None, scope_strategy=None, diagnostic_period=None, master_ids=None, transport=None):
    filter_tag = filter_tag or ("FILTER" if kind == "voucher" else "FILTERS")
    body = export_envelope(kind, variables, collection_spec=spec, selection=selection, extra_filter=alter,
                           use_variables=use_variables, date_format=date_format, filter_tag=filter_tag,
                           variable_filter=variable_filter, master_ids=master_ids)
    root, _ = request_xml(body, template or f"phase2_{kind}_{'detail' if spec == VOUCHER else 'index' if spec == INDEX else 'master'}",
                          scope_strategy or (date_format if variables and use_variables else "none"),
                          diagnostic_period or selection or variables, variable_period=variables if use_variables else None,
                          allow_voucher_udf=kind == "voucher", **(transport or {}))
    return collection_nodes(root, kind, spec[0])


def powershell_request(cutoff=None, period=None, *, details=False, master_ids=None):
    if cutoff is not None and period is not None and not details:
        raise SyncError("Run the PowerShell AlterID and date probes separately")
    return export_envelope(
        "voucher", collection_spec=VOUCHER if details else POWERSHELL_VOUCHER, selection=period,
        extra_filter=(cutoff, None) if cutoff is not None else None, use_variables=False,
        collection_name="ERPVoucherCollection", filter_tag="FILTER", master_ids=master_ids,
        filter_name="ERPAlterFilter" if cutoff is not None else "ERPDateFilter",
    )


def powershell_index(cutoff=None, period=None, *, master_ids=None):
    template = "powershell_alter" if cutoff is not None else "powershell_date" if period else "powershell_unfiltered"
    root, _ = request_xml(powershell_request(cutoff, period, master_ids=master_ids), template, "none", period,
                          allow_voucher_udf=True)
    return voucher_identities(collection_nodes(root, "voucher"), selection=period,
                              alter=(cutoff, None) if cutoff is not None else None)


def powershell_details(cutoff, selection, expected, *, period=None, master_ids=None, transport=None):
    root, _ = request_xml(powershell_request(cutoff, period, details=True, master_ids=master_ids),
                          "powershell_alter_detail", "none", period or selection,
                          allow_voucher_udf=True, **(transport or {}))
    return match_details(collection_nodes(root, "voucher"), selection, expected, identity_filter=master_ids is not None)


def identity(node):
    fields = (value(node, "GUID"), value(node, "MASTERID"), value(node, "ALTERID"), date_text(value(node, "DATE")))
    guid, master, alteration, day = fields
    if (not guid or not re.fullmatch(r"[a-zA-Z0-9_.:-]{1,128}", guid) or not master or not alteration or not day
            or not re.fullmatch(r"[0-9]{1,18}", master)
            or not re.fullmatch(r"[0-9]{1,18}", alteration) or int(master) < 1):
        raise SyncError("Voucher identity, MasterID, AlterID or date is invalid")
    return guid.lower(), int(master), int(alteration), day


def voucher_identities(nodes, selection=None, alter=None):
    records = {}
    masters = set()
    for node in nodes:
        guid, master, change, day = identity(node)
        if guid in records or master in masters:
            raise SyncError("Duplicate voucher GUID or MasterID in Tally export")
        if selection and not selection[0] <= date.fromisoformat(day) <= selection[1]:
            raise SyncError("Voucher returned outside the explicit date window")
        if alter and (change <= alter[0] or (alter[1] is not None and change > alter[1])):
            raise SyncError("Voucher returned outside the requested AlterID window")
        records[guid] = (master, change, day)
        masters.add(master)
    return records


def vouchers_index(variables, selection=None, alter=None, *, use_variables=True, **options):
    nodes = collection("voucher", INDEX, variables, selection, alter, use_variables=use_variables, **options)
    return voucher_identities(nodes, selection, alter)


def nested(node, alternatives):
    for tag in alternatives:
        found = node.findall(tag + ".LIST")
        if found:
            return found
    return []


def normalize_line(node, depth=0):
    if depth > 5:
        raise SyncError("Unexpected Tally allocation depth")
    result = {}
    for field, tag in LINE_FIELDS.items():
        raw = value(node, tag)
        if raw is not None:
            result[field] = decimal_text(raw) if field in NUMBER_FIELDS else raw
    for label, tags in CHILDREN.items():
        children = nested(node, tags)
        if children:
            result[label] = [normalize_line(child, depth + 1) for child in children]
    return result


def voucher_extensions(voucher):
    # Record source paths and qualified names as structured data, never as a raw XML blob.
    retained = {"BANKALLOCATIONS", "BANKALLOCATIONS.LIST", "BILLALLOCATIONS.LIST",
                "RATEDETAILS.LIST", "GSTRATEDETAILS.LIST", "TDSALLOCATIONS.LIST", "TDSDETAILS.LIST"}
    result = []
    stack = [(voucher, (), False)]
    while stack:
        node, path, parent_retained = stack.pop()
        selected = parent_retained or node.tag.startswith("{") or node.tag in retained
        attributes = list(node.attrib.items()) if selected else [
            (key, value) for key, value in node.attrib.items() if key.startswith("{")
        ]
        if selected or attributes:
            result.append({"path": list(path), "tag": node.tag, "attributes": [[key, value] for key, value in attributes],
                           "text": node.text if selected else None, "tail": node.tail if selected else None})
        stack.extend((child, (*path, index), selected) for index, child in reversed(list(enumerate(node))))
    return result


def voucher_record(node, selection):
    guid, master, alteration, day = identity(node)
    if not selection[0] <= date.fromisoformat(day) <= selection[1]:
        raise SyncError("Voucher detail returned outside the explicit date window")
    category = value(node, "VOUCHERTYPENAME")
    if not category:
        raise SyncError("Tally voucher type is missing")
    details = {
        "party": value(node, "PARTYLEDGERNAME"), "narration": value(node, "NARRATION"),
        "cancelled": flag(node, "ISCANCELLED"), "optional": flag(node, "ISOPTIONAL"),
        "ledger_entries": [normalize_line(line) for line in nested(node, LEDGER_TAGS)],
    }
    movement = [
        {**normalize_line(line), "movement": direction}
        for tag, direction in zip(MOVEMENT_TAGS, ("In", "Out"))
        for line in nested(node, (tag,))
    ]
    details["inventory_entries"] = movement or [normalize_line(line) for line in nested(node, INVENTORY_TAGS)]
    details["voucher_type_id"] = (value(node, "VOUCHERTYPEGUID") or "").lower() or None
    details["reference"] = value(node, "REFERENCE")
    details["reference_date"] = date_text(value(node, "REFERENCEDATE"))
    details["is_invoice"] = flag(node, "ISINVOICE")
    details["tax"] = {key: raw for key, tag in TAX_FIELDS.items() if (raw := value(node, tag))}
    if any(line.get(key) for line in details["ledger_entries"] + details["inventory_entries"]
           for key in ("gst_rates", "tds_allocations", "gstclass", "tdsnatureofpayment", "tdssection")):
        details["tax"]["allocations_present"] = True
    extensions = voucher_extensions(node)
    if extensions:
        details["source_extensions"] = extensions
    return {
        "kind": "voucher", "source_id": guid, "name": value(node, "VOUCHERNUMBER") or "Unnumbered", "category": category,
        "record_date": day, "master_id": str(master), "alter_id": str(alteration), "details": details,
    }


def match_details(nodes, selection, expected, *, identity_filter=False):
    returned = voucher_identities(nodes, selection)
    check_identities(expected, returned, identity_filter=identity_filter)
    rows = [voucher_record(node, selection) for node in nodes]
    return sorted(rows, key=lambda row: row["source_id"])


def voucher_details(variables, selection, expected, alter=None, *, use_variables=True, **options):
    return match_details(collection("voucher", VOUCHER, variables, selection, alter,
                                    use_variables=use_variables, **options), selection, expected,
                         identity_filter=options.get("master_ids") is not None)


def totals(rows):
    with localcontext() as context:
        context.prec = 120
        negative = positive = Decimal(0)
        unpriced = unknown_status = 0
        for row in rows:
            details = row["details"]
            if details["optional"] is None or details["cancelled"] is None:
                unknown_status += 1
            if details["optional"] is not False or details["cancelled"] is not False:
                continue
            # Only canonical top-level ledger lines enter reconciliation totals.
            for entry in details["ledger_entries"]:
                raw = entry.get("amount")
                if raw is None:
                    unpriced += 1
                    continue
                amount = Decimal(raw)
                negative += min(amount, 0)
                positive += max(amount, 0)
        return {"count": len(rows), "negative": str(negative), "positive": str(positive),
                "unpriced": unpriced, "unknown_status": unknown_status}


def same_totals(observed, reference):
    if not isinstance(reference, dict) or set(observed) != set(reference):
        return False
    try:
        return all(Decimal(str(observed[key])) == Decimal(str(reference[key])) for key in observed)
    except ArithmeticError:
        return False


def voucher_audit(rows, index, by_type):
    """Private controls for posted amounts, voucher status and allocation populations."""
    def line_controls(lines):
        with localcontext() as context:
            context.prec = 120
            amounts = [Decimal(entry["amount"]) for entry in lines if "amount" in entry]
            return {"count": len(lines), "negative": str(sum((a for a in amounts if a < 0), Decimal(0))),
                    "positive": str(sum((a for a in amounts if a > 0), Decimal(0))),
                    "unpriced": len(lines) - len(amounts)}

    allocation_lines = {}
    for family in ("ledger_entries", "inventory_entries"):
        lines = [entry for row in rows for entry in row["details"][family]]
        allocation_lines[family] = lines
        stack = list(lines)
        while stack:
            line = stack.pop()
            for category in CHILDREN:
                children = line.get(category, [])
                if children:
                    allocation_lines.setdefault(f"{family}.{category}", []).extend(children)
                    stack.extend(children)

    return {
        "identities": [{"guid": guid, "master_id": identity[0], "date": identity[2]}
                       for guid, identity in sorted(index.items())],
        "by_voucher_type": {
            name: {**totals(group),
                   "cancelled": sum(row["details"]["cancelled"] is True for row in group),
                   "optional": sum(row["details"]["optional"] is True for row in group)}
            for name, group in sorted(by_type.items())
        },
        "allocation_controls": {name: line_controls(lines) for name, lines in sorted(allocation_lines.items())},
    }


def compare_voucher_audit(observed, reference):
    if not isinstance(reference, dict) or set(reference) != set(observed):
        raise SyncError("Provide independent identities, by_voucher_type and allocation_controls for the voucher audit")

    def identities(rows):
        if not isinstance(rows, list):
            raise SyncError("Independent voucher identities must be a list")
        result = set()
        guids, masters = set(), set()
        for row in rows:
            if not isinstance(row, dict) or set(row) != {"guid", "master_id", "date"}:
                raise SyncError("Independent voucher identities require GUID, MasterID and date")
            guid, master, day = row["guid"], row["master_id"], row["date"]
            if (not isinstance(guid, str) or not re.fullmatch(r"[a-zA-Z0-9_.:-]{1,128}", guid)
                    or type(master) is not int or not 1 <= master <= 999999999999999999
                    or not isinstance(day, str) or date_text(day) != day):
                raise SyncError("Invalid independent voucher identity")
            guid = guid.lower()
            if guid in guids or master in masters:
                raise SyncError("Duplicate GUID or MasterID in independent voucher controls")
            guids.add(guid)
            masters.add(master)
            result.add((guid, master, day))
        return result

    actual, expected = identities(observed["identities"]), identities(reference["identities"])

    def differences(section):
        actual_values, expected_values = observed[section], reference[section]
        if not isinstance(expected_values, dict):
            raise SyncError("Independent voucher totals must be keyed by voucher type or allocation family")
        return [key for key in sorted(actual_values.keys() | expected_values.keys())
                if key not in actual_values or not same_totals(actual_values[key], expected_values.get(key))]

    missing, unexpected = sorted(expected - actual), sorted(actual - expected)
    differing_types = differences("by_voucher_type")
    differing_allocations = differences("allocation_controls")
    return {"matched": not (missing or unexpected or differing_types or differing_allocations),
            "missing_identities": missing, "unexpected_identities": unexpected,
            "differing_voucher_types": differing_types, "differing_allocation_controls": differing_allocations}


def row_digest(rows):
    return hashlib.sha256(json_bytes(sorted(rows, key=lambda row: row["source_id"]))).hexdigest()


def hierarchy(name, parents):
    visited = set()
    while name and name.casefold() not in visited:
        normalized = name.casefold()
        visited.add(normalized)
        yield normalized
        name = parents.get(normalized)


def master_rows(scope, period):
    specs = MASTER_TYPES if scope == "masters" else STOCK_TYPES
    collections = {kind: collection(kind, spec, period) for kind, spec in specs.items()}
    if any(not collections[kind] for kind in (("group", "ledger", "voucher_type") if scope == "masters"
                                             else ("stock_item", "stock_group"))):
        raise SyncError("A required Tally master collection is empty")
    group_parents = {name_of(n).casefold(): value(n, "PARENT") for n in collections.get("group", []) if name_of(n)}
    voucher_parents = {name_of(n).casefold(): value(n, "PARENT") for n in collections.get("voucher_type", []) if name_of(n)}
    rows = []
    seen = Counter()
    for kind, nodes in collections.items():
        for node in nodes:
            name = name_of(node) or value(node, "ORIGINALNAME") or value(node, "SYMBOL")
            if not name:
                raise SyncError("Tally master has no identity label")
            guid = value(node, "GUID")
            source_id = f"{kind}:{(guid or hashlib.sha256(name.casefold().encode()).hexdigest()).lower()}"
            parent = value(node, "PARENT")
            details = {
                key.lower(): raw for key in (
                    "OPENINGBALANCE", "CLOSINGBALANCE", "CLOSINGVALUE", "BASEUNITS", "ADDITIONALUNITS",
                    "GSTREGISTRATIONTYPE", "GSTIN", "TAXTYPE", "ISBILLWISEON", "NUMBERINGMETHOD", "CATEGORY",
                    "FORMALNAME", "SYMBOL", "CONVERSION", "HSNCODE", "ALLOCATEREVENUE", "ALLOCATENONREVENUE",
                ) if (raw := value(node, key)) is not None
            }
            details["guid"] = guid.lower() if guid else None
            if kind == "ledger":
                ancestry = set(hierarchy(parent, group_parents))
                if ancestry & {"bank accounts", "bank od a/c", "bank occ a/c", "cash-in-hand"}:
                    details["family"] = "bank_cash"
                elif ancestry & {"direct expenses", "indirect expenses"}:
                    details["family"] = "expense"
                elif ancestry & {"duties & taxes"}:
                    details["family"] = "tax"
            elif kind == "voucher_type":
                recognized = {"sales", "purchase", "credit note", "debit note", "receipt", "payment", "contra", "journal"}
                family = next((label for label in hierarchy(name, voucher_parents) if label in recognized), None)
                if family:
                    details["family"] = family
            row = {"source_id": source_id, "kind": kind, "name": name, "category": parent, "record_date": None,
                   "master_id": None, "alter_id": None, "details": details}
            if scope == "stock" and kind == "stock_item":
                for line in nested(node, ("GODOWNALLOCATIONS", "BATCHALLOCATIONS")):
                    balance = normalize_line(line)
                    if not balance.get("godown") or "closingbalance" not in balance:
                        continue
                    digest = hashlib.sha256(json_bytes([source_id, balance.get("godown"), balance.get("batch")])).hexdigest()
                    rows.append({**row, "source_id": f"stock_balance:{digest}", "kind": "stock_balance",
                                 "category": balance["godown"], "details": balance})
            rows.append(row)
            seen[kind] += 1
    return rows, dict(seen)
