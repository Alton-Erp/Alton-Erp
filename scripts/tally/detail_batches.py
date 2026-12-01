"""Bounded voucher detail collection and a private resumable cache."""

from dataclasses import dataclass
from datetime import date
import hashlib
import json
import logging
import sqlite3
import time

from tally_xml import MAX_XML_BYTES, UNBOUND_PREFIX, SyncError, XmlResponseError


LOG = logging.getLogger("tally.details")
_SPLIT_ERRORS = {"UnicodeDecodeError", "ResponseTooLarge", "NormalizedResponseTooLarge",
                 "HttpTimeout", "IncompleteHttpResponse"}
_CACHE_TTL_SECONDS = 24 * 60 * 60
DETAIL_SCHEMA = 4
DEFAULT_DETAIL_BATCH_SIZE = 12
DEFAULT_DETAIL_REQUEST_ENCODING = "utf-16"
DETAIL_REQUEST_ENCODINGS = ("utf-16", "utf-8", "auto")


@dataclass(frozen=True)
class DetailOptions:
    batch_size: int = DEFAULT_DETAIL_BATCH_SIZE
    response_limit: int = 8 * 1024 * 1024
    request_encoding: str = DEFAULT_DETAIL_REQUEST_ENCODING
    partition: str = "auto"

    def __post_init__(self):
        if not 1 <= self.batch_size <= 64 or not 1 <= self.response_limit <= MAX_XML_BYTES:
            raise SyncError("Detail batches allow at most 64 vouchers and 64 MiB per response")
        if self.request_encoding not in DETAIL_REQUEST_ENCODINGS or self.partition not in ("auto", "identity", "date"):
            raise SyncError("Unsupported Tally detail extraction settings")

    def request_options(self):
        return {"request_encoding": self.request_encoding, "response_limit": self.response_limit,
                "require_consistent_encoding": True, "timeout": 45, "attempts": 1}


class MasterFilterIgnored(SyncError):
    pass


def check_identities(expected, returned, *, identity_filter=False):
    if returned == expected:
        return
    if identity_filter and returned.keys() > expected.keys() and all(
        returned[key] == value for key, value in expected.items()
    ):
        raise MasterFilterIgnored("Tally returned additional records for the MasterID predicate")
    if expected.keys() - returned.keys():
        raise SyncError("Voucher identities changed during extraction. The Tally detail response is missing requested records.")
    if returned.keys() - expected.keys():
        raise SyncError("Voucher identities changed during extraction. The Tally detail response contains unexpected records.")
    raise SyncError("Voucher identities changed during extraction. Retry the window.")


def record_identity(row):
    return int(row["master_id"]), int(row["alter_id"]), row["record_date"]


class DetailCache:
    def __init__(self, path):
        self.snapshots = {}
        self.connection = sqlite3.connect(path)
        self.connection.executescript("""
            pragma foreign_keys = on;
            pragma secure_delete = on;
            create table if not exists detail_runs (
                scope text primary key, snapshot text not null, created integer not null
            );
            create table if not exists detail_rows (
                scope text not null references detail_runs on delete cascade,
                guid text not null, payload text not null, primary key (scope, guid)
            );
        """)

    def close(self):
        self.connection.close()

    def discard(self, scope):
        snapshot = self.snapshots.pop(scope, None)
        with self.connection:
            self.connection.execute("delete from detail_runs where scope = ? and snapshot = ?", (scope, snapshot))

    def load(self, scope, profile, expected):
        encoded = json.dumps([DETAIL_SCHEMA, profile, sorted(expected.items())], separators=(",", ":"))
        snapshot = hashlib.sha256(encoded.encode("utf-8")).hexdigest()
        with self.connection:
            self.connection.execute("delete from detail_runs where created < ?", (int(time.time()) - _CACHE_TTL_SECONDS,))
            self.connection.execute("delete from detail_runs where scope = ? and snapshot <> ?", (scope, snapshot))
            self.connection.execute("insert or ignore into detail_runs values (?, ?, ?)", (scope, snapshot, int(time.time())))
        self.snapshots[scope] = snapshot
        result = {}
        for guid, payload in self.connection.execute(
            "select r.guid, r.payload from detail_rows r join detail_runs s on s.scope = r.scope "
            "where r.scope = ? and s.snapshot = ?", (scope, snapshot)
        ):
            try:
                row = json.loads(payload)
                if row["source_id"] != guid or expected.get(guid) != record_identity(row):
                    raise ValueError
            except (KeyError, ValueError, TypeError):
                self.discard(scope)
                raise SyncError("Tally detail cache has invalid identities. The checkpoint was retained.") from None
            result[guid] = row
        return result

    def save(self, scope, rows):
        with self.connection:
            self.connection.execute("begin immediate")
            current = self.connection.execute("select snapshot from detail_runs where scope = ?", (scope,)).fetchone()
            if current is None or current[0] != self.snapshots.get(scope):
                raise SyncError("Another Tally extraction replaced this cached detail scope")
            self.connection.executemany("insert or replace into detail_rows values (?, ?, ?)", (
                (scope, row["source_id"], json.dumps(row, ensure_ascii=False, separators=(",", ":")))
                for row in rows
            ))


def _date_groups(expected, limit):
    by_day = {}
    for guid, identity in sorted(expected.items(), key=lambda item: item[1][2]):
        by_day.setdefault(identity[2], {})[guid] = identity
    pending = []
    size = 0
    for day in by_day.values():
        if pending and size + len(day) > limit:
            yield pending
            pending = []
            size = 0
        pending.append(day)
        size += len(day)
    if pending:
        yield pending


def _isolatable_namespace_failure(info):
    return (info.get("http_status") == 200 and info.get("tally_status") == 1
            and info.get("xml_root") == "ENVELOPE" and info.get("encoding_conflict") is False
            and bool(info.get("namespace_failure"))
            and (info.get("parser_code") == UNBOUND_PREFIX
                 or info.get("parser_error") == "UdfCompatibilityScopeRejected"))


def collect_details(expected, options, fetch_identity, fetch_date, probe_identity, *, cache=None, scope="", profile=()):
    if not expected:
        return []
    rows = cache.load(scope, profile, expected) if cache else {}
    if len(rows) == len(expected):
        return [rows[key] for key in sorted(rows)]

    def store(batch, fetched):
        returned = {}
        for row in fetched:
            guid = row["source_id"]
            if guid in returned:
                raise SyncError("Duplicate voucher GUID within a detail batch")
            returned[guid] = record_identity(row)
        check_identities(batch, returned)
        if cache:
            cache.save(scope, fetched)
        rows.update((row["source_id"], row) for row in fetched)

    def run(parts, strategy, blocked):
        batch = {guid: identity for part in parts for guid, identity in part.items()}
        if batch.keys() <= rows.keys():
            return
        days = sorted({identity[2] for identity in batch.values()})
        period = (date.fromisoformat(days[0]), date.fromisoformat(days[-1]))
        try:
            fetched = fetch_identity(batch) if strategy == "identity" else fetch_date(period, batch)
            store(batch, fetched)
        except XmlResponseError as error:
            info = error.metadata
            if (info.get("parser_error") not in _SPLIT_ERRORS and info.get("http_status") not in (408, 504)
                    and not _isolatable_namespace_failure(info)):
                raise
            if len(parts) > 1:
                center = len(parts) // 2
                LOG.info("Reducing a Tally %s detail batch of %s vouchers after %s",
                         strategy, len(batch), info.get("parser_error", "HTTP timeout"))
                run(parts[:center], strategy, blocked)
                run(parts[center:], strategy, blocked)
                return
            failure = {**info, "isolated_range": days if len(days) <= 2 else [days[0], days[-1]],
                       "affected_batch_vouchers": len(batch), "detail_partition": strategy}
            if len(batch) == 1:
                failure["isolated_master_id"] = next(iter(batch.values()))[0]
            blocked.append(failure)

    strategy = options.partition
    if strategy == "auto":
        sample = next(iter(sorted(expected)))
        try:
            probe_identity({sample: expected[sample]})
        except MasterFilterIgnored:
            strategy = "date"
        except XmlResponseError as error:
            info = error.metadata
            if info.get("parser_error") == "TallyExportRejected" and (info.get("lineerror") or {}).get("category") == "tdl_formula":
                strategy = "date"
            else:
                raise
        else:
            strategy = "identity"
    blocked = []
    if strategy == "identity":
        pending = [{key: expected[key]} for key in sorted(expected, key=lambda key: expected[key]) if key not in rows]
        try:
            for start in range(0, len(pending), options.batch_size):
                run(pending[start:start + options.batch_size], "identity", blocked)
        except MasterFilterIgnored:
            if options.partition != "auto":
                raise
            strategy = "date"
            blocked.clear()
    if strategy == "date":
        for pending_days in _date_groups(expected, options.batch_size):
            run(pending_days, "date", blocked)
    if blocked:
        namespace_qnames = set()
        for info in blocked:
            if _isolatable_namespace_failure(info):
                namespace_qnames.update(
                    entry["qname"] for entry in info["namespace_failure"].get("unbound", [])
                )
                repair = info.get("namespace_repair", {})
                namespace_qnames.update(repair.get("unrecognized_udf_elements", []))
                namespace_qnames.update(repair.get("out_of_scope_udf_qnames", []))
        raise XmlResponseError({**blocked[0], "blocked_partitions": len(blocked),
                               "blocked_namespace_qnames": sorted(namespace_qnames)[:24],
                               "validated_detail_count": len(rows), "expected_detail_count": len(expected),
                               "scope_complete": False})
    check_identities(expected, {guid: record_identity(row) for guid, row in rows.items()})
    return [rows[key] for key in sorted(rows)]
