"""Incremental Tally sync, sampling diagnostics and the Windows scheduled worker."""

import argparse
from contextlib import contextmanager
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta
import calendar
import hashlib
import json
import logging
from logging.handlers import RotatingFileHandler
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import time
from uuid import uuid4

from connector import (BOOKS_START, DATE_FORMATS, FIRST_REQUIRED_END, GUID, INGEST_URL, IST, SyncError, batches,
                       json_bytes, months, post, verify_company)
from detail_batches import (DEFAULT_DETAIL_BATCH_SIZE, DEFAULT_DETAIL_REQUEST_ENCODING, DETAIL_REQUEST_ENCODINGS,
                            DetailCache, DetailOptions, check_identities, collect_details)
from phase2_extract import (compare_voucher_audit, master_rows, powershell_details, powershell_index, row_digest,
                            same_totals, totals, voucher_audit, voucher_details, vouchers_index)
from reports import PARSERS, REPORTS, extract_report, native_response, observed_period, qualify_report, report_structure
from report_controls import basis, compare_controls
from tally_xml import XmlResponseError, local_capture

V2_URL = INGEST_URL + "-v2"
SCHEDULE = {"vouchers": 300, "masters": 900, "stock": 900, "reports": 1800, "reconcile": 86400}
LOG = logging.getLogger("tally")


def cloud(token, request):
    for _ in range(2):
        headers = {
            "Content-Type": "application/json", "X-Tally-Connector-Token": token,
            "X-Tally-Request-Id": str(uuid4()), "X-Tally-Timestamp": str(int(time.time())),
        }
        raw = post(V2_URL, json_bytes(request), headers, 40, 1024 * 1024, "ERP Tally transfer", 4)
        try:
            response = json.loads(raw)
        except (ValueError, UnicodeError):
            raise SyncError("Invalid ERP Tally response") from None
        if not isinstance(response, dict) or not isinstance(response.get("status"), str):
            raise SyncError("Invalid ERP Tally response")
        if response["status"] != "replay":
            return response
        # A network retry can reuse a nonce. Retry it with a fresh nonce and the same transfer identity.
    raise SyncError("ERP Tally replay retry could not be confirmed")


class Queue:
    def __init__(self, path):
        self.authorized_reports = frozenset()
        self.connection = sqlite3.connect(path)
        self.connection.executescript("""
          create table if not exists queued (
            scope text primary key, transfer text not null, manifest text not null,
            retries integer not null default 0, retry_at integer not null default 0);
          create table if not exists parts (
            scope text not null, number integer not null, rows text not null,
            primary key (scope, number), foreign key (scope) references queued on delete cascade);
          create table if not exists cached (scope text primary key, state text not null);
          create table if not exists schedule (job text primary key, due integer not null);
          pragma foreign_keys = on;
        """)

    def close(self):
        self.connection.close()

    def state(self, token, scope):
        try:
            result = cloud(token, {"action": "state", "scope": scope})
            if result["status"] != "ready":
                raise SyncError("ERP Tally checkpoint is unavailable")
        except SyncError:
            previous = self.connection.execute("select state from cached where scope=?", (scope,)).fetchone()
            if not previous:
                raise
            LOG.warning("Using the cached checkpoint for %s until ERP is reachable", scope)
            return json.loads(previous[0])
        with self.connection:
            self.connection.execute("insert or replace into cached values (?,?)", (scope, json.dumps(result)))
        return result

    def enqueue(self, scope, manifest, rows):
        chunks = list(batches(rows))
        manifest = {**manifest, "parts": len(chunks), "count": len(rows)}
        with self.connection:
            self.connection.execute("insert into queued (scope,transfer,manifest) values (?,?,?)",
                                    (scope, str(uuid4()), json_bytes(manifest).decode()))
            self.connection.executemany("insert into parts values (?,?,?)",
                                        ((scope, number, json_bytes(chunk).decode()) for number, chunk in enumerate(chunks, 1)))

    def pending(self, scope):
        return self.connection.execute("select 1 from queued where scope=?", (scope,)).fetchone() is not None

    def clear(self, scope):
        with self.connection:
            self.connection.execute("delete from queued where scope=?", (scope,))

    def drain(self, token, scope=None, *, force=False):
        query = "select scope,transfer,manifest,retries,retry_at from queued"
        queued = self.connection.execute(query + (" where scope=?" if scope else ""), (scope,) if scope else ()).fetchall()
        for scope_name, transfer, manifest, retries, retry_at in queued:
            report_name = scope_name.split(":")[1] if scope_name.startswith("report:") else None
            if report_name is not None and report_name not in self.authorized_reports:
                continue
            if retry_at > time.time() and not force:
                continue
            try:
                base = {"scope": scope_name, "transfer": transfer}
                result = cloud(token, {**base, "action": "begin", "manifest": json.loads(manifest)})
                if result["status"] == "staged":
                    for part, rows in self.connection.execute("select number,rows from parts where scope=? order by number", (scope_name,)):
                        result = cloud(token, {**base, "action": "part", "number": part, "rows": json.loads(rows)})
                        if result["status"] != "staged":
                            break
                    if result["status"] == "staged":
                        result = cloud(token, {**base, "action": "commit"})
                if result["status"] in ("complete", "stale", "recovery"):
                    self.clear(scope_name)
                    LOG.info("%s transfer %s: %s", scope_name, transfer, result["status"])
                    if result["status"] == "recovery":
                        LOG.warning("Voucher reconciliation evidence is required before resetting the checkpoint")
                    continue
                raise SyncError("ERP did not confirm the Tally transfer")
            except SyncError as error:
                # A permanently malformed transfer can be inspected/rebuilt with --discard-queued.
                delay = min(3600, 15 * 2 ** min(retries, 8))
                with self.connection:
                    self.connection.execute("update queued set retries=?,retry_at=? where scope=?",
                                            (retries + 1, int(time.time()) + delay, scope_name))
                LOG.warning("Queued %s for retry in %s seconds: %s", scope_name, delay, error)

    def due(self, job):
        result = self.connection.execute("select due from schedule where job=?", (job,)).fetchone()
        return not result or result[0] <= time.time()

    def next_due(self, job, seconds):
        with self.connection:
            self.connection.execute("insert or replace into schedule values (?,?)", (job, int(time.time()) + seconds))


def window_end(today):
    return max(FIRST_REQUIRED_END, date(today.year + (today.month >= 4), 3, 31))


def current_fiscal(today):
    return date(today.year - (today.month < 4), 4, 1), today


def coverage_months(first, last):
    return [(max(start, first), end) for start, end in months(last) if end >= first]


class VoucherReader:
    def __init__(self, bounds, strategy, date_format="compact-typed", detail_options=None, cache_dir=None):
        self.bounds = bounds
        self.strategy = strategy
        self.date_format = date_format
        self.detail_options = detail_options or DetailOptions()
        self.cache_dir = cache_dir
        self.cache = None

    def request_options(self):
        return {"use_variables": self.strategy != "none", "date_format": self.date_format,
                "scope_strategy": f"{self.strategy}:{self.date_format}" if self.strategy != "none" else "none"}

    def index(self, period, alter=None, **options):
        variables = period if self.strategy == "period" else self.bounds
        return vouchers_index(variables, period, alter, **self.request_options(), **options)

    def _detail_scope(self, period, incremental=False):
        mode = "incremental" if incremental else "historical"
        return f"{GUID}:{mode}:{period[0].isoformat()}:{period[1].isoformat()}"

    def _collect(self, period, expected, fetch_identity, fetch_date, probe_identity, *, incremental=False, cutoff=None):
        if self.cache_dir is not None and self.cache is None and expected:
            if not self.cache_dir.is_dir():
                raise SyncError("The private Tally detail cache directory must already exist")
            self.cache = DetailCache(self.cache_dir / "detail-cache.sqlite3")
        profile = [self.detail_options.request_encoding, cutoff, self.strategy, self.date_format,
                   [day.isoformat() for day in self.bounds]]
        return collect_details(expected, self.detail_options, fetch_identity, fetch_date, probe_identity,
                               cache=self.cache, scope=self._detail_scope(period, incremental), profile=profile)

    def discard_details(self, period, incremental=False):
        if self.cache:
            self.cache.discard(self._detail_scope(period, incremental))

    def close(self):
        if self.cache:
            self.cache.close()

    def details(self, period, expected, alter=None):
        transport = self.detail_options.request_options()

        def fetch(selected, batch, master_ids=None):
            variables = selected if self.strategy == "period" else self.bounds
            return voucher_details(variables, selected, batch, alter, **self.request_options(),
                                   master_ids=master_ids, transport=transport)

        def probe(batch):
            result = self.index(period, alter, master_ids=[identity[0] for identity in batch.values()])
            check_identities(batch, result, identity_filter=True)

        return self._collect(period, expected, lambda batch: fetch(period, batch, [i[0] for i in batch.values()]),
                             fetch, probe, cutoff=alter)

    def incremental_details(self, cutoff, expected):
        transport = self.detail_options.request_options()

        def probe(batch):
            result = powershell_index(cutoff, master_ids=[i[0] for i in batch.values()])
            check_identities(batch, result, identity_filter=True)

        return self._collect(
            self.bounds, expected,
            lambda batch: powershell_details(cutoff, self.bounds, batch, master_ids=[i[0] for i in batch.values()],
                                             transport=transport),
            lambda period, batch: powershell_details(cutoff, period, batch, period=period, transport=transport),
            probe, incremental=True, cutoff=cutoff,
        )


def check_incremental_visibility(index, bounds, evidence, coverage, today):
    counts = Counter(row[2][:7] + "-01" for row in index.values())
    closed_end = today.replace(day=1) - timedelta(days=1)
    for first, _ in coverage_months(bounds[0], min(closed_end, bounds[1])):
        month = first.isoformat()
        saved = coverage.get(month) or {}
        proof = evidence.get(month)
        if proof is None and saved.get("reconciled"):
            proof = saved.get("totals")
        expected = proof.get("count") if isinstance(proof, dict) else None
        if type(expected) is not int or expected < 0 or counts[month] != expected:
            raise SyncError(f"Tally active scope needs matching independent voucher counts for {month}; checkpoint unchanged.")
    if not any(today.replace(day=1).isoformat() <= row[2] <= today.isoformat() for row in index.values()):
        month = today.replace(day=1).isoformat()
        proof = evidence.get(month)
        if not isinstance(proof, dict) or type(proof.get("count")) is not int or proof["count"] != 0:
            raise SyncError("The active Tally scope has no current-month vouchers; checkpoint unchanged.")


def incremental(queue, token, reader, evidence, today):
    scope = "vouchers"
    if queue.pending(scope):
        return
    state = queue.state(token, scope)
    if state["recovery"]:
        LOG.warning("Tally has a reconciliation request pending")
        return
    lower = int(state["checkpoint"])
    full_index = powershell_index()
    upper = max((row[1] for row in full_index.values()), default=0)
    if not full_index:
        raise SyncError("The active Tally collection is empty; checkpoint unchanged.")
    if any(not reader.bounds[0].isoformat() <= row[2] <= reader.bounds[1].isoformat() for row in full_index.values()):
        raise SyncError("The active Tally collection extends outside the configured books; checkpoint unchanged.")
    check_incremental_visibility(full_index, reader.bounds, evidence, state.get("coverage") or {}, today)
    if upper < lower:
        recovered = cloud(token, {"action": "recovery", "scope": scope, "revision": state["revision"]})
        LOG.warning("Tally voucher watermark decreased: %s", recovered["status"])
        return
    changed = {key: row for key, row in full_index.items() if row[1] >= lower}
    if powershell_index(lower - 1) != changed:
        raise SyncError("The Tally AlterID selection differs from the active index; checkpoint unchanged.")
    rows = reader.incremental_details(lower - 1, changed) if changed else []
    if powershell_index() != full_index:
        reader.discard_details(reader.bounds, incremental=True)
        raise SyncError("Tally changed during incremental extraction. The checkpoint was retained.")
    if len(rows) != len(changed):
        raise SyncError("Tally incremental details did not cover the identified GUIDs")
    verify_company()
    if rows or upper != lower:
        queue.enqueue(scope, {"revision": state["revision"], "mode": "incremental", "upper": str(upper)}, rows)
        queue.drain(token, scope)


def merge_partition(target, master_ids, index):
    if target.keys() & index.keys() or master_ids & {value[0] for value in index.values()}:
        raise SyncError("Duplicate voucher GUID or MasterID across monthly Tally partitions.")
    target.update(index)
    master_ids.update(value[0] for value in index.values())


def index_partitions(reader, periods, failures=None):
    merged = {}
    masters = set()
    partitions = {}
    for period in periods:
        try:
            part = reader.index(period)
        except SyncError as error:
            if failures is None:
                raise
            failures[period] = error
            continue
        merge_partition(merged, masters, part)
        partitions[period] = part
    return partitions, merged


def historical_month(reader, period, index=None):
    index = reader.index(period) if index is None else index
    rows = reader.details(period, index)
    if index != reader.index(period):
        reader.discard_details(period)
        raise SyncError("Historical voucher identities changed. Retry the month.")
    return rows


def historical(queue, token, reader, selected_period, evidence):
    scope = "vouchers"
    periods = coverage_months(*selected_period)
    if queue.pending(scope):
        return
    failures = {}
    partitions, _ = index_partitions(reader, periods, failures)
    for period, index in partitions.items():
        if queue.pending(scope):
            LOG.info("Historical synchronization will resume after the queued transfer")
            return
        state = queue.state(token, scope)
        month = period[0].isoformat()
        previous = (state.get("coverage") or {}).get(month, {})
        if previous.get("reconciled"):
            continue
        try:
            rows = historical_month(reader, period, index)
        except SyncError as error:
            failures[period] = error
            continue
        figures = totals(rows)
        provided = evidence.get(month)
        proven = same_totals(figures, provided) and figures["unpriced"] == figures["unknown_status"] == 0
        if not rows and not proven:
            LOG.warning("%s returned zero vouchers without independent empty-month evidence. Coverage was not advanced.", month)
            continue
        digest = row_digest(rows)
        if previous.get("digest") == digest and not proven:
            LOG.info("%s is already published in ERP with unreconciled totals", month)
            continue
        verify_company()
        upper = max((int(row["alter_id"]) for row in rows), default=0)
        LOG.info("%s voucher count: %s. Independent evidence matched: %s", month, figures["count"], proven)
        queue.enqueue(scope, {"mode": "month", "revision": state["revision"], "upper": str(upper), "month": month, "digest": digest,
                              "evidence": {month: provided} if proven else {}}, rows)
        queue.drain(token, scope)
    for period, error in failures.items():
        LOG.warning("Historical Tally partition %s through %s was held: %s", *period, error)
    if failures:
        raise SyncError("One or more historical Tally partitions could not be validated.")


def reconcile(queue, token, reader, evidence):
    scope = "vouchers"
    if queue.pending(scope):
        return
    # A restore or deletion can only replace data after a stable, independently reconciled full extraction.
    state = queue.state(token, scope)
    all_months = coverage_months(*reader.bounds)
    if not all(period[0].isoformat() in evidence for period in all_months):
        _, current = index_partitions(reader, all_months)
        if current != index_partitions(reader, all_months)[1]:
            raise SyncError("Daily Tally identity check was unstable")
        upper = max((row[1] for row in current.values()), default=0)
        digest = hashlib.sha256("\n".join(
            f"{identifier}\t{master}\t{alteration}\t{day}"
            for identifier, (master, alteration, day) in sorted(current.items())
        ).encode()).hexdigest()
        if int(state["checkpoint"]) > upper and not state["recovery"]:
            cloud(token, {"action": "recovery", "scope": scope, "revision": state["revision"]})
        else:
            cloud(token, {"action": "audit", "scope": scope, "revision": state["revision"], "digest": digest})
        if state.get("identity_digest") != digest:
            LOG.warning("Daily identity check differs from the ERP voucher inventory (%s live vouchers). "
                        "Deletion reconciliation needs independent monthly evidence.", len(current))
        else:
            LOG.info("Daily identity check matches the ERP voucher inventory (%s vouchers)", len(current))
        return
    partitions, start_index = index_partitions(reader, all_months)
    all_rows = []
    for period in all_months:
        rows = historical_month(reader, period, partitions[period])
        month = period[0].isoformat()
        summary = totals(rows)
        if not same_totals(summary, evidence[month]) or summary["unknown_status"] or summary["unpriced"]:
            raise SyncError(f"Independent count or signed totals did not reconcile for {month}")
        all_rows.extend(rows)
    expected = {row["source_id"]: (int(row["master_id"]), int(row["alter_id"]), row["record_date"]) for row in all_rows}
    fiscal_years = {day[:4] if day[5:7] >= "04" else str(int(day[:4]) - 1) for _, _, day in expected.values()}
    if not {"2025", "2026"} <= fiscal_years:
        raise SyncError("Full reconciliation needs voucher coverage in both required financial years")
    if len(expected) != len(all_rows) or start_index != expected or index_partitions(reader, all_months)[1] != expected:
        raise SyncError("Full reconciliation identities are incomplete or changed in Tally")
    verify_company()
    upper = max((row[1] for row in expected.values()), default=0)
    if not upper:
        raise SyncError("Full reconciliation cannot publish an empty voucher collection")
    queue.enqueue(scope, {"mode": "reconcile", "revision": state["revision"], "upper": str(upper),
                          "through": reader.bounds[1].isoformat(), "evidence": evidence}, all_rows)
    queue.drain(token, scope)


def replace(queue, token, scope, extract):
    if queue.pending(scope):
        return
    state = queue.state(token, scope)
    rows, qualification = extract()
    verify_company()
    queue.enqueue(scope, {"mode": "replace", "revision": state["revision"], "qualification": qualification}, rows)
    queue.drain(token, scope)


def print_json(value, file=None):
    print(json.dumps(value, ensure_ascii=True, sort_keys=True), file=file, flush=True)


def safe_failure(error):
    if isinstance(error, XmlResponseError):
        return error.metadata
    return {"error": str(error)}


def diagnostics(reader, selection, include_details=False):
    verify_company()
    bounds = reader.bounds
    first, last = (day.isoformat() for day in selection)

    def compare(label, load):
        try:
            found = load()
            in_period = sum(first <= row[2] <= last for row in found.values())
            print_json({"probe": label, "range": [first, last], "count": len(found), "in_period": in_period,
                        "outside_period": len(found) - in_period, "status": "rows_found" if in_period else "no_in_period_rows"})
            return found
        except SyncError as error:
            print_json({"probe": label, "range": [first, last], "failure": safe_failure(error)})
            return None

    baseline = compare("powershell_unfiltered", powershell_index)
    if baseline is not None:
        histogram = {}
        for _, _, day in baseline.values():
            histogram[day[:7]] = histogram.get(day[:7], 0) + 1
        print_json({"probe": "visible_months", "voucher_counts": dict(sorted(histogram.items()))})
    compare("powershell_date_literal_no_variables", lambda: powershell_index(period=selection))
    compare("phase2_full_book_index", lambda: reader.index(bounds))
    cases = [
        ("wide_compact_typed_literal", bounds, selection, "compact-typed", "FILTER", False),
        ("selected_compact_typed_literal", selection, selection, "compact-typed", "FILTER", False),
        ("selected_display_typed_literal", selection, selection, "display-typed", "FILTER", False),
        ("selected_display_untyped_literal", selection, selection, "display-untyped", "FILTER", False),
        ("selected_display_typed_variables_only", selection, None, "display-typed", "FILTER", False),
        ("phase1_compact_typed_variable_predicate", selection, None, "compact-typed", "FILTERS", True),
    ]
    for label, variables, selected, date_format, filter_tag, use_predicate in cases:
        compare(label, lambda: vouchers_index(variables, selected, date_format=date_format, filter_tag=filter_tag,
                     template=label, diagnostic_period=selection, variable_filter=use_predicate,
                     scope_strategy=f"{'wide' if variables != selection else 'period'}:{date_format}"))
    if (selection[0].replace(day=1) == selection[0]
            and selection[1].day == calendar.monthrange(selection[1].year, selection[1].month)[1]):
        for period in coverage_months(*selection):
            info = {"probe": "month_detail" if include_details else "month_index",
                    "range": [day.isoformat() for day in period]}
            try:
                rows = historical_month(reader, period) if include_details else reader.index(period)
                print_json({**info, "count": len(rows), "status": "coverage_not_reconciled"})
            except SyncError as error:
                print_json({**info, "failure": safe_failure(error)})
    verify_company()


def alter_diagnostics(cutoff):
    verify_company()
    identities = powershell_index()
    numbers = [row[1] for row in identities.values()]
    last = max(numbers, default=0)
    threshold = last if cutoff is None else cutoff
    if not 0 <= threshold <= 999999999999999999:
        raise SyncError("Diagnostic AlterID must be a nonnegative number of up to 18 digits")
    returned = powershell_index(threshold)
    expected = {guid: row for guid, row in identities.items() if row[1] > threshold}
    stable = powershell_index() == identities
    matched = stable and returned == expected and bool(numbers)
    print_json({"probe": "powershell_alter", "vouchers": len(numbers), "minimum_alter_id": min(numbers, default=None),
                "maximum_alter_id": last, "after": threshold, "filtered_count": len(returned),
                "expected_count_at_first_read": len(expected), "stable_baseline": stable, "matches_expected": matched})
    verify_company()
    return matched


def report_diagnostics(reports, period, comparison, date_format):
    verify_company()
    for name in reports:
        observations = []
        for requested in (period, comparison) if comparison else (period,):
            try:
                shape, observed = report_structure(name, requested, date_format)
            except SyncError as error:
                failure = safe_failure(error)
                shape = {"report": REPORTS[name], "xml_root": failure.get("xml_root"), "element_frequencies": {}, "parent_child": [],
                         "period_fields": [], "amount_fields": [], "row_count": None, "xml_parse": "failed",
                         "report_parse": "unavailable"}
                print_json({"report": REPORTS[name], "failure": failure}, file=sys.stderr)
                observed = (None, None)
            print_json(shape)
            observations.append(observed)
        if comparison:
            print_json({"report": REPORTS[name], "comparison": {
                "first_explicit_period_matches": observations[0] == tuple(day.isoformat() for day in period),
                "second_explicit_period_matches": observations[1] == tuple(day.isoformat() for day in comparison),
            }})
    verify_company()


def validate_historical_partitions(reader, selection, output, evidence=None, private=False, audits=None):
    merged = {}
    masters = set()
    results = []
    evidence = evidence or {}
    for period in coverage_months(*selection):
        first, last = (day.isoformat() for day in period)
        result = {"period": [first, last], "coverage_reconciled": False, "parsed": False}
        try:
            index = reader.index(period)
            rows = historical_month(reader, period, index)
            merge_partition(merged, masters, index)
            amounts = totals(rows)
            expected = evidence.get(first)
            matched = same_totals(amounts, expected) and amounts["unpriced"] == amounts["unknown_status"] == 0
            groups = defaultdict(list)
            for row in rows:
                groups[row["category"]].append(row)
            result.update(parsed=True, voucher_count=len(rows), identities_unique=True,
                          detail_matches_index=True, independently_reconciled=matched)
            if private:
                result["posting_controls"] = amounts
                result["voucher_audit"] = voucher_audit(rows, index, groups)
                result["by_voucher_type"] = result["voucher_audit"]["by_voucher_type"]
                if audits is not None:
                    result["voucher_audit_comparison"] = (
                        compare_voucher_audit(result["voucher_audit"], audits[first])
                        if first in audits else {"matched": False, "status": "independent_month_controls_missing"}
                    )
            else:
                result["voucher_type_count"] = len(groups)
        except SyncError as error:
            result["failure"] = safe_failure(error)
        output(result)
        results.append(result)
    return results


def local_reconciliation(args, reader, period):
    if not args.local_output or args.local_output.exists():
        raise SyncError("A new --local-output file in a private directory is required")
    if not args.local_output.parent.is_dir():
        raise SyncError("The private output directory must already exist")
    controls = load_config(args.ui_controls)
    months_evidence = controls.get("voucher_months", {})
    report_evidence = controls.get("reports", {})
    audits = controls.get("voucher_audit")
    if (not isinstance(months_evidence, dict) or not isinstance(report_evidence, dict)
            or (audits is not None and not isinstance(audits, dict))):
        raise SyncError("UI reconciliation controls must be keyed by month or report")
    verify_company()
    vouchers = validate_historical_partitions(reader, period, lambda _: None, months_evidence, private=True, audits=audits)
    requested = [day.isoformat() for day in period]
    report_results = {}
    candidates = {}
    reports_to_check = () if getattr(args, "vouchers_only", False) else args.report or REPORTS
    for name in reports_to_check:
        result = {"period_basis": basis(name), "verified": False}
        try:
            root, raw = native_response(name, period, args.date_format)
            parsed = PARSERS[name](root)
            digest = hashlib.sha256(raw).hexdigest()
            result.update(observed_period=observed_period(root), sha256=digest,
                          extracted_rows=[{"row": number, "label": label, "fields": fields}
                                          for number, (label, fields) in enumerate(parsed, 1)])
            entered = report_evidence.get(name)
            grouped = bool(parsed and "dsp_period" in parsed[0][1])
            if entered is not None:
                if not isinstance(entered, dict):
                    raise SyncError("The UI reconciliation entry must be an object")
                if entered.get("sha256") != digest:
                    raise SyncError("The report changed since the UI snapshot review. Review the new fingerprint.")
                result["control_comparison"] = compare_controls(name, parsed, entered, grouped)
                proof = {**entered, "report": name, "sha256": digest, "requested_period": requested,
                         "period_basis": basis(name), "ui_totals_reconciled": True}
                rows, qualifier = qualify_report(root, raw, name, period, proof)
                if rows and all(item["matched"] for item in result["control_comparison"]):
                    # Even when XML has explicit dates, only return a candidate based on completed UI checks.
                    ui_period = entered.get("observed_as_of") == requested[1] if basis(name) == "as_of" else (
                        entered.get("observed_period") == requested)
                    if ui_period:
                        candidates[f"report:{name}:{requested[0]}:{requested[1]}"] = proof
                        result["verified"] = qualifier["status"] == "verified"
        except SyncError as error:
            result["failure"] = safe_failure(error)
        report_results[name] = result
    verify_company()
    payload = {"requested_period": requested, "voucher_partitions": vouchers,
               "reports": report_results, "attestations": candidates}
    fd = os.open(args.local_output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        json.dump(payload, stream, indent=2, ensure_ascii=True)
        stream.write("\n")
    unqualified = [name for name, result in report_results.items() if not result["verified"]]
    print_json({"local_reconciliation": "written", "voucher_partitions": len(vouchers),
                "reports_compared": len(report_results), "report_attestations": len(candidates),
                "unqualified_reports": unqualified})
    voucher_failed = any(not month["parsed"] or "failure" in month
                         or (audits is not None and not month.get("voucher_audit_comparison", {}).get("matched"))
                         or (months_evidence and not month["independently_reconciled"]) for month in vouchers)
    report_failed = any("failure" in result for result in report_results.values()) or (report_evidence and unqualified)
    return 2 if voucher_failed or report_failed else 0


def credential(path):
    if os.name != "nt":
        raise SyncError("The scheduled connector credential uses Windows DPAPI")
    env = {**os.environ, "ALTON_TALLY_DPAPI_FILE": str(path.resolve())}
    command = ("$ErrorActionPreference='Stop'; "
               "$s=(Get-Content -Raw -LiteralPath $env:ALTON_TALLY_DPAPI_FILE).Trim() | ConvertTo-SecureString; "
               "$p=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); "
               "try {[Console]::Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($p))} "
               "finally {[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($p)}")
    try:
        result = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command],
                                env=env, capture_output=True, text=True, check=True, timeout=20)
    except (subprocess.SubprocessError, OSError):
        raise SyncError("The task account could not decrypt the connector credential") from None
    token = result.stdout.strip()
    if not re.fullmatch(r"[a-f0-9]{64}", token):
        raise SyncError("Invalid connector credential")
    return token


@contextmanager
def lock(path):
    with path.open("a+b") as handle:
        handle.seek(0)
        if os.name == "nt":
            import msvcrt
            try:
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError:
                raise SyncError("Another Tally connector instance is active") from None
        else:
            import fcntl
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                raise SyncError("Another Tally connector instance is active") from None
        yield


def load_config(path):
    if path is None or not path.exists():
        return {}
    try:
        result = json.loads(path.read_text(encoding="utf-8-sig"), parse_float=str)
        if not isinstance(result, dict):
            raise ValueError
        return result
    except (OSError, ValueError, UnicodeError):
        raise SyncError("Invalid Tally evidence or report config file") from None


def configure_log(directory):
    handler = RotatingFileHandler(directory / "connector.log", maxBytes=2 * 1024 * 1024, backupCount=5, encoding="utf-8")
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s",
                        handlers=[logging.StreamHandler(), handler])


def run_jobs(args, queue, token, today, reader):
    bounds = reader.bounds
    selected = args.from_date or bounds[0], args.to_date or bounds[1]
    evidence_file = args.evidence or args.state_dir / "evidence.json"
    evidence = load_config(evidence_file)
    report_file = load_config(args.report_config or args.state_dir / "reports.json")
    authorization = report_file.get("authorized_report_transfers", [])
    if not isinstance(authorization, list) or any(not isinstance(name, str) or name not in REPORTS for name in authorization):
        raise SyncError("Report transfer authorization must be a list of supported report names")
    queue.authorized_reports = frozenset(authorization)
    if args.job == "health":
        verify_company()
        print("Voucher checkpoint:", queue.state(token, "vouchers"), flush=True)
        print("Pending transfers:", queue.connection.execute("select scope,retries,retry_at from queued").fetchall(), flush=True)
        return False
    verify_company()
    queue.drain(token)
    if args.job == "historical":
        if not bounds[0] <= selected[0] <= selected[1] <= bounds[1]:
            raise SyncError("Requested history falls outside the book window")
        if selected[0].day != 1 or selected[1].day != calendar.monthrange(selected[1].year, selected[1].month)[1]:
            raise SyncError("Historical synchronization requires complete calendar months")
        historical(queue, token, reader, selected, evidence)
        return queue.pending("vouchers")

    def sync_reports():
        if not queue.authorized_reports:
            return
        periods = report_file.get("periods", [])
        configured = [(date.fromisoformat(item[0]), date.fromisoformat(item[1])) for item in periods]
        current_start, _ = current_fiscal(today)
        closed_years = [(date(year, 4, 1), date(year + 1, 3, 31)) for year in range(BOOKS_START.year, current_start.year)]
        attestation = report_file.get("attestations", {})
        failed = False
        for first, last in dict.fromkeys([current_fiscal(today), *closed_years, *configured]):
            if first > last or first < BOOKS_START:
                raise SyncError("Invalid configured Tally report period")
            for report in REPORTS:
                if report not in queue.authorized_reports:
                    continue
                scope = f"report:{report}:{first}:{last}"
                try:
                    replace(queue, token, scope, lambda: extract_report(report, (first, last), attestation.get(scope),
                                                                        args.date_format))
                except SyncError as error:
                    LOG.warning("%s: %s", scope, error)
                    failed = True
        if failed:
            raise SyncError("One or more native Tally reports could not be exported")

    jobs = {
        "vouchers": lambda: incremental(queue, token, reader, evidence, today),
        "masters": lambda: replace(queue, token, "masters", lambda: master_rows("masters", current_fiscal(today))),
        "stock": lambda: replace(queue, token, "stock", lambda: master_rows("stock", current_fiscal(today))),
        "reports": sync_reports,
        "reconcile": lambda: reconcile(queue, token, reader, evidence),
    }
    failed = False
    for job in jobs if args.job in ("scheduled", "all") else (args.job,):
        if args.job == "scheduled" and not queue.due(job):
            continue
        try:
            jobs[job]()
            queue.next_due(job, SCHEDULE[job])
        except SyncError as error:
            failed = True
            LOG.error("%s: %s", job, error)
            queue.next_due(job, min(SCHEDULE[job], 300))
    return failed


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--job", required=True, choices=(*SCHEDULE, "scheduled", "all", "historical", "diagnose-history",
                                                        "diagnose-reports", "diagnose-alter", "validate-history",
                                                        "reconcile-local", "health"))
    parser.add_argument("--from", dest="from_date", type=date.fromisoformat)
    parser.add_argument("--to", dest="to_date", type=date.fromisoformat)
    parser.add_argument("--state-dir", type=Path)
    parser.add_argument("--credential", type=Path)
    parser.add_argument("--evidence", type=Path)
    parser.add_argument("--report-config", type=Path)
    parser.add_argument("--date-variables", choices=("wide", "period", "none"), default="wide",
                        help="How to accompany the explicit TDL voucher dates with Tally date variables")
    parser.add_argument("--date-format", choices=DATE_FORMATS, default="compact-typed")
    parser.add_argument("--detail-partition", choices=("auto", "identity", "date"), default="auto")
    parser.add_argument("--detail-batch-size", type=int, default=DEFAULT_DETAIL_BATCH_SIZE)
    parser.add_argument("--detail-response-mib", type=int, default=8,
                        help="Maximum MiB per detail response. Use 16 for the Alton deployment")
    parser.add_argument("--detail-request-encoding", choices=DETAIL_REQUEST_ENCODINGS,
                        default=DEFAULT_DETAIL_REQUEST_ENCODING,
                        help="Full details only. Auto retries a strict UTF-8 decoding failure once using UTF-16")
    parser.add_argument("--detail-cache-dir", type=Path, help="Existing private directory for a resumable detail cache")
    parser.add_argument("--after", type=int, help="Exclusive AlterID for the local diagnose-alter command")
    parser.add_argument("--compare-from", type=date.fromisoformat)
    parser.add_argument("--compare-to", type=date.fromisoformat)
    parser.add_argument("--report", choices=REPORTS, action="append")
    parser.add_argument("--month-details", action="store_true")
    parser.add_argument("--local-output", type=Path, help="New private JSON file for reconcile-local financial values")
    parser.add_argument("--ui-controls", type=Path, help="Independent Tally UI controls for reconcile-local")
    parser.add_argument("--vouchers-only", action="store_true", help="Skip native reports during local voucher reconciliation")
    parser.add_argument("--diagnostic-dir", type=Path, help="Save sanitized local request XML and structural response metadata")
    parser.add_argument("--discard-queued", help="Discard an old queued scope after inspecting the operator log")
    args = parser.parse_args(argv)
    if args.vouchers_only and (args.job != "reconcile-local" or args.report):
        parser.error("--vouchers-only requires reconcile-local without --report")
    today = datetime.now(IST).date()
    bounds = BOOKS_START, window_end(today)
    selected = args.from_date or (BOOKS_START if args.job in ("diagnose-history", "validate-history") else current_fiscal(today)[0]), args.to_date or today
    reader = None
    try:
        detail_options = DetailOptions(args.detail_batch_size, args.detail_response_mib * 1024 * 1024,
                                       args.detail_request_encoding, args.detail_partition)
        reader = VoucherReader(bounds, args.date_variables, args.date_format, detail_options, args.detail_cache_dir)
        diagnostic = args.job.startswith("diagnose-") or args.job in ("validate-history", "reconcile-local") or (
            args.job == "health" and not args.state_dir)
        if args.diagnostic_dir and not diagnostic:
            raise SyncError("Diagnostic files are available only for loopback-only jobs")
        if diagnostic:
            if not bounds[0] <= selected[0] <= selected[1] <= bounds[1]:
                raise SyncError("Requested diagnostic dates fall outside the book window")
            comparison = None
            if args.compare_from or args.compare_to:
                if args.job != "diagnose-reports" or not (args.compare_from and args.compare_to
                        and bounds[0] <= args.compare_from <= args.compare_to <= bounds[1]):
                    raise SyncError("Report comparison requires a second valid date range")
                comparison = (args.compare_from, args.compare_to)
                if comparison == selected:
                    raise SyncError("Comparison must use different report periods")
            with local_capture(args.diagnostic_dir):
                if args.job == "diagnose-alter":
                    return 0 if alter_diagnostics(args.after) else 2
                if args.job == "health":
                    verify_company()
                    print("Local Tally company and endpoint verified", flush=True)
                elif args.job == "diagnose-reports":
                    report_diagnostics(args.report or REPORTS, selected, comparison, args.date_format)
                elif args.job == "validate-history":
                    verify_company()
                    evidence = load_config(args.evidence)
                    results = validate_historical_partitions(reader, selected, print_json, evidence)
                    verify_company()
                    print_json({"historical_partitions": len(results), "all_parsed": all(m["parsed"] for m in results),
                                "parsed_voucher_count": sum(m.get("voucher_count", 0) for m in results),
                                "independently_reconciled": all(m.get("independently_reconciled") for m in results)})
                    return 0 if all(m["parsed"] and (not args.evidence or m["independently_reconciled"]) for m in results) else 2
                elif args.job == "reconcile-local":
                    return local_reconciliation(args, reader, selected)
                else:
                    diagnostics(reader, selected, args.month_details)
            return 0
        if not args.state_dir:
            raise SyncError("A protected Windows state directory is required")
        if not args.state_dir.is_dir():
            raise SyncError("Install the protected state directory before running the connector")
        if args.from_date and args.to_date and not bounds[0] <= args.from_date <= args.to_date <= bounds[1]:
            raise SyncError("Requested history dates fall outside the book window")
        with lock(args.state_dir / "connector.lock"):
            reader.cache_dir = args.detail_cache_dir or args.state_dir
            configure_log(args.state_dir)
            queue = Queue(args.state_dir / "queue.sqlite3")
            try:
                if args.discard_queued:
                    queue.clear(args.discard_queued)
                    return 0
                token = credential(args.credential or args.state_dir / "credential.dpapi")
                return int(bool(run_jobs(args, queue, token, today, reader)))
            finally:
                queue.close()
    except XmlResponseError as error:
        print_json(error.metadata, file=sys.stderr)
        return 1
    except (SyncError, OSError, sqlite3.Error, ValueError, KeyboardInterrupt) as error:
        print(f"Tally connector stopped: {type(error).__name__}: {error}", file=sys.stderr)
        return 1
    finally:
        if reader is not None:
            reader.close()
