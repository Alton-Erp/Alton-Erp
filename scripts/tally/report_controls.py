"""Exact local comparisons against independently observed Tally UI controls."""

from decimal import Decimal, localcontext
import re

from tally_xml import SyncError
from phase2_extract import display_amount

AS_OF_REPORTS = {"balance_sheet", "stock_summary", "bills_receivable", "bills_payable"}
DSP_KEYS = ("dsp_debit", "dsp_credit", "dsp_closing")
REPORT_CONTROLS = {
    "profit_loss": {"net_profit_or_loss": ("amount", "main_amount", "sub_amount", "credit", "debit")},
    "balance_sheet": {
        "assets": ("assets", "amount", "main_amount", "sub_amount"),
        "liabilities": ("liabilities", "amount", "main_amount", "sub_amount"),
    },
    "trial_balance": {"debit": ("debit", "closing_debit"), "credit": ("credit", "closing_credit")},
    "stock_summary": {"stock_quantity": ("quantity",), "stock_valuation": ("value",)},
    "bills_receivable": {"receivables": ("outstanding",)},
    "bills_payable": {"payables": ("outstanding",)},
    "sales_register": {"sales_total": ("amount", *DSP_KEYS)},
    "purchase_register": {"purchase_total": ("amount", *DSP_KEYS)},
    "cash_flow": {
        "cash_inflow": ("inflow", *DSP_KEYS), "cash_outflow": ("outflow", *DSP_KEYS), "cash_net": ("net", *DSP_KEYS),
    },
}
_NUMBER = re.compile(r"[+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)")
_QUANTITY = re.compile(r"([+-]?[0-9][0-9,.]*|[+-]?\.[0-9]+)(?:\s+(.+))?")


def basis(report):
    return "as_of" if report in AS_OF_REPORTS else "period"


def decimal_control(value):
    if not isinstance(value, str) or len(value) > 100 or not _NUMBER.fullmatch(value):
        raise SyncError("UI controls require signed decimal strings")
    return Decimal(value)


def selected_rows(rows, selection):
    if selection == "all":
        return [fields for _, fields in rows]
    if (not isinstance(selection, list) or not selection
            or any(type(item) is not int or not 1 <= item <= len(rows) for item in selection)
            or len(selection) != len(set(selection))):
        raise SyncError("UI controls require unique one-based row numbers or all")
    return [rows[index - 1][1] for index in selection]


def compare_control(rows, control):
    field = control.get("field")
    values = [row.get(field) for row in selected_rows(rows, control.get("rows"))]
    if not values:
        raise SyncError("UI control has no extracted rows")
    expected = control.get("expected")
    if control.get("empty") is True:
        if expected is not None or field not in DSP_KEYS:
            raise SyncError("Only DSP columns may use an explicit verified blank")
        return all(value is None for value in values), None
    unit = control.get("unit")
    if field == "quantity" and not isinstance(unit, str):
        raise SyncError("Stock quantity controls require an explicit unit")
    multiplier = control.get("multiplier", 1)
    if type(multiplier) is not int or multiplier not in (-1, 1):
        raise SyncError("UI sign comparisons must use a multiplier of 1 or -1")
    seen = 0
    with localcontext() as context:
        context.prec = 140
        total = Decimal(0)
        for value in values:
            if value is None and control.get("exclude_blank") is True:
                continue
            if field == "quantity":
                matched = _QUANTITY.fullmatch(value or "")
                if not matched or (matched[2] or "").casefold() != unit.casefold():
                    raise SyncError("Stock quantity is unavailable or units differ within the selected rows")
                value = display_amount(matched[1])
            total += decimal_control(value) * multiplier
            seen += 1
        target = decimal_control(expected)
    return seen > 0 and total == target, str(total) if seen else None


def compare_controls(report, rows, attestation, grouped=False):
    allowed = dict(REPORT_CONTROLS[report])
    if grouped:
        allowed.update({f"column_{field}": (field,) for field in DSP_KEYS})
    controls = attestation.get("controls")
    if not isinstance(controls, list) or len(controls) > 128:
        raise SyncError("Report UI controls are missing or invalid")
    metrics = set()
    results = []
    primary_fields = {}
    for control in controls:
        if not isinstance(control, dict) or not isinstance(control.get("metric"), str):
            raise SyncError("A report UI control is invalid")
        metric = control["metric"]
        field = control.get("field")
        if metric not in allowed or field not in allowed[metric]:
            raise SyncError("A report UI control does not identify a field for this report")
        unit_key = control.get("unit") if metric == "stock_quantity" else None
        if unit_key is not None and not isinstance(unit_key, str):
            raise SyncError("A stock unit is invalid")
        key = metric, unit_key.casefold() if unit_key is not None else None
        if key in metrics:
            raise SyncError("Duplicate report UI control")
        if metric.startswith("column_") and (control.get("rows") != "all" or control.get("multiplier", 1) != 1):
            raise SyncError("DSP column controls must compare the entire raw signed column")
        if control.get("empty") is True and not metric.startswith("column_"):
            raise SyncError("A financial total cannot be reconciled to a blank column")
        metrics.add(key)
        if metric in REPORT_CONTROLS[report]:
            primary_fields[metric] = field
        matched, actual = compare_control(rows, control)
        results.append({"metric": metric, "field": field, "unit": unit_key, "matched": matched, "actual": actual})
    # Verify each stock unit, not a mixed-unit physical quantity total.
    if report == "stock_summary":
        required_units = set()
        for _, row in rows:
            if row.get("quantity") is None:
                continue
            quantity = _QUANTITY.fullmatch(row["quantity"])
            if not quantity:
                raise SyncError("A stock quantity format needs manual review")
            required_units.add((quantity[2] or "").casefold())
        if required_units != {unit for metric, unit in metrics if metric == "stock_quantity"}:
            raise SyncError("Stock quantity controls must cover every observed unit")
    if set(allowed) != {metric for metric, _ in metrics}:
        raise SyncError("Independent UI controls do not cover all required report totals")
    if grouped:
        meanings = attestation.get("column_meanings")
        if not isinstance(meanings, dict) or set(meanings) != set(DSP_KEYS) or any(
            not isinstance(label, str) or not 1 <= len(label.strip()) <= 128 or not label.isprintable()
            for label in meanings.values()
        ):
            raise SyncError("Independently record the meaning of each DSP amount column")
        if report == "cash_flow" and len(set(primary_fields.values())) != 3:
            raise SyncError("Map inflow, outflow and net to independently confirmed cash-flow columns")
    return results


def evidence_matches(report, rows, requested, observed, digest, attestation, grouped=False):
    if (not rows or not isinstance(attestation, dict) or attestation.get("report") != report
            or attestation.get("sha256") != digest or attestation.get("ui_totals_reconciled") is not True
            or attestation.get("requested_period") != list(requested) or attestation.get("period_basis") != basis(report)):
        return False
    if any(actual is not None and actual != expected for actual, expected in zip(observed, requested)):
        return False
    if basis(report) == "as_of":
        if attestation.get("observed_as_of") != requested[1]:
            return False
    elif attestation.get("observed_period") != list(requested):
        return False
    try:
        return all(entry["matched"] for entry in compare_controls(report, rows, attestation, grouped))
    except SyncError:
        return False
