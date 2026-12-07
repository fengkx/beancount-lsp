"""
Modified from https://github.com/Lencerf/vscode-beancount/blob/c6f5c274b17d927a23b884c061cdec1bdab6be6f/pythonFiles/beancheck.py
LICENSE: https://github.com/Lencerf/vscode-beancount/blob/master/LICENSE

```
MIT License

Copyright (c) 2023 Lencerf

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

"""

""" load beancount file and print errors
"""
import argparse
import ast
import bisect
from collections import defaultdict
import copy
import datetime
from decimal import Decimal
import gc
import glob
import importlib
import inspect
import itertools
import json
import os
import re
import sys
import traceback

# Shadow workspace files are revisioned outside Beancount's cache lifecycle.
os.environ["BEANCOUNT_DISABLE_LOAD_CACHE"] = "1"

from beancount import loader
from beancount.core import account as account_mod
from beancount.core import amount as amount_mod
from beancount.core import convert, data, flags, getters, interpolate, position
from beancount.core.data import (
    Balance,
    Close,
    Commodity,
    Custom,
    Document,
    Note,
    Open,
    Pad,
    Posting,
    Price,
    Transaction,
)
from beancount.core.inventory import Inventory
from beancount.ops import balance as balance_ops
from beancount.ops import documents as documents_ops
from beancount.ops import pad as pad_ops
from beancount.ops import validation as validation_ops
from beancount.parser import booking, booking_full
from beancount.parser import options as options_mod
from beancount.parser import parser as beancount_parser
from beancount.utils import encryption

reverse_flag_map = {
    flag_value: flag_name[5:]
    for flag_name, flag_value in flags.__dict__.items()
    if flag_name.startswith("FLAG_")
}

_ZERO = Decimal(0)
_STRUCTURAL_TYPES = (Open, Close, Commodity, Document, Custom)
_BOOK_HAS_INITIAL_BALANCES = (
    "initial_balances" in inspect.signature(booking_full._book).parameters
)
_PLUGINS_PRE = (
    getattr(loader, "PLUGINS_PRE", None)
    if hasattr(loader, "PLUGINS_PRE")
    else getattr(loader, "DEFAULT_PLUGINS_PRE", [])
)
_PLUGINS_AUTO = getattr(loader, "PLUGINS_AUTO", [])
_PLUGINS_POST = (
    getattr(loader, "PLUGINS_POST", None)
    if hasattr(loader, "PLUGINS_POST")
    else getattr(loader, "DEFAULT_PLUGINS_POST", [])
)
_RENAMED_MODULES = getattr(loader, "RENAMED_MODULES", {})
_ALLOW_AFTER_CLOSE = getattr(validation_ops, "ALLOW_AFTER_CLOSE", (Document, Note))
_BUILTIN_OPS_PLUGINS = frozenset(
    {
        "beancount.ops.documents",
        "beancount.ops.pad",
        "beancount.ops.balance",
    }
)


class _CowInventoryMap(dict):
    """Copy-on-write mapping of account -> Inventory for O(1) checkpoint resume."""

    __slots__ = ("_base", "_owned")

    def __init__(self, base):
        super().__init__()
        self._base = base
        self._owned = set()

    def __getitem__(self, key):
        if key in self._owned:
            return super().__getitem__(key)
        base_inv = self._base.get(key)
        inv = base_inv.__copy__() if base_inv is not None else Inventory()
        super().__setitem__(key, inv)
        self._owned.add(key)
        return inv

    def get(self, key, default=None):
        if key in self._owned:
            return super().__getitem__(key)
        base_inv = self._base.get(key)
        if base_inv is not None:
            return base_inv
        return default

    def __contains__(self, key):
        return key in self._owned or key in self._base

    def __setitem__(self, key, value):
        self._owned.add(key)
        super().__setitem__(key, value)

    def keys_union(self):
        if not self._owned:
            return self._base.keys()
        return self._base.keys() | self._owned

    def snapshot_dict(self):
        out = {k: v.__copy__() for k, v in self._base.items() if k not in self._owned}
        for k in self._owned:
            out[k] = super().__getitem__(k).__copy__()
        return out

    def commit_snapshot(self):
        """Freeze current state into an immutable snapshot dict with ZERO extra copies!

        Caller MUST NOT mutate this _CowInventoryMap after calling commit_snapshot().
        """
        out = dict(self._base)
        for k in self._owned:
            inv = super().__getitem__(k)
            if inv is not None and not inv.is_empty():
                out[k] = inv
            else:
                out.pop(k, None)
        return out


class _ParsedFileRecord:
    """Immutable cached parse output for a single file plus precomputed metadata."""

    __slots__ = (
        "raw_result",
        "stat_sig",
        "version",
        "non_price_entries",
        "price_entries",
        "price_currencies",
        "min_non_price_date",
        "max_non_price_date",
        "options_fingerprint",
        "raw_includes",
    )

    def __init__(self, raw_result, stat_sig, version):
        self.raw_result = raw_result
        self.stat_sig = stat_sig
        self.version = version
        entries, _, options = raw_result
        non_price = []
        prices = []
        price_currencies = set()
        min_date = None
        max_date = None
        for entry in entries:
            if isinstance(entry, Price):
                prices.append(entry)
                price_currencies.add(entry.currency)
                amt = entry.amount
                if amt is not None:
                    price_currencies.add(amt.currency)
            else:
                non_price.append(entry)
                d = entry.date
                if min_date is None or d < min_date:
                    min_date = d
                if max_date is None or d > max_date:
                    max_date = d
        self.non_price_entries = tuple(non_price)
        self.price_entries = tuple(prices)
        self.price_currencies = frozenset(price_currencies)
        self.min_non_price_date = min_date
        self.max_non_price_date = max_date
        self.options_fingerprint = _compute_options_fingerprint(options)
        self.raw_includes = tuple(options.get("include") or ())


def _freeze_value(value):
    if isinstance(value, (str, int, float, bool, Decimal, type(None))):
        return value
    if isinstance(value, list):
        return tuple(_freeze_value(item) for item in value)
    if isinstance(value, tuple):
        return tuple(_freeze_value(item) for item in value)
    if isinstance(value, set):
        return frozenset(_freeze_value(item) for item in value)
    if isinstance(value, dict):
        return tuple(sorted((k, _freeze_value(v)) for k, v in value.items()))
    return repr(value)


def _compute_options_fingerprint(options):
    items = []
    for key, value in options.items():
        if key in ("dcontext", "filename", "input_hash", "include"):
            continue
        items.append((key, _freeze_value(value)))
    items.sort(key=lambda pair: pair[0])
    return tuple(items)


_incremental_parse_cache = {}
_incremental_parse_cache_roots = set()
_incremental_parse_cache_original = None
_incremental_parse_cache_wrapper = None
_incremental_parse_cache_hits = 0
_incremental_parse_cache_misses = 0
_incremental_parse_version_counter = 0
_auto_stat_cache_enabled = False


def _is_path_within(path, root):
    try:
        return os.path.commonpath((path, root)) == root
    except ValueError:
        return False


def _file_stat_sig(filename):
    try:
        st = os.stat(filename)
        return (st.st_ino, st.st_mtime_ns, st.st_size)
    except OSError:
        return None


def _clone_parsed_entry(entry):
    t = type(entry)
    if t is Transaction:
        meta = entry.meta
        new_meta = dict(meta) if isinstance(meta, dict) else meta
        postings = entry.postings
        if postings:
            new_postings = [
                Posting(
                    p.account,
                    p.units,
                    p.cost,
                    p.price,
                    p.flag,
                    dict(p.meta) if isinstance(p.meta, dict) else p.meta,
                )
                for p in postings
            ]
        else:
            new_postings = []
        tags = set(entry.tags) if isinstance(entry.tags, set) else entry.tags
        links = set(entry.links) if isinstance(entry.links, set) else entry.links
        return Transaction(
            new_meta,
            entry.date,
            entry.flag,
            entry.payee,
            entry.narration,
            tags,
            links,
            new_postings,
        )
    if t is Price:
        meta = entry.meta
        return Price(
            dict(meta) if isinstance(meta, dict) else meta,
            entry.date,
            entry.currency,
            entry.amount,
        )
    if t is Open:
        meta = entry.meta
        currencies = entry.currencies
        return Open(
            dict(meta) if isinstance(meta, dict) else meta,
            entry.date,
            entry.account,
            list(currencies) if isinstance(currencies, list) else currencies,
            entry.booking,
        )
    if t is Custom:
        return copy.deepcopy(entry)
    fields = getattr(entry, "_fields", None)
    if fields is not None and hasattr(entry, "_replace"):
        replacements = {}
        for field_name, val in zip(fields, entry):
            if isinstance(val, dict):
                if type(val).__name__ != "ImmutableDictWithDefault":
                    replacements[field_name] = dict(val)
            elif isinstance(val, list):
                replacements[field_name] = list(val)
            elif isinstance(val, set):
                replacements[field_name] = set(val)
        if replacements:
            return entry._replace(**replacements)
        return entry
    meta = getattr(entry, "meta", None)
    if isinstance(meta, dict):
        return entry._replace(meta=dict(meta))
    return entry


def _clone_options_map(options):
    cloned = {}
    for key, value in options.items():
        if isinstance(value, list):
            cloned[key] = list(value)
        elif isinstance(value, set):
            cloned[key] = set(value)
        elif isinstance(value, dict):
            cloned[key] = dict(value)
        elif key == "dcontext":
            cloned[key] = copy.deepcopy(value)
        else:
            cloned[key] = value
    return cloned


def _clone_errors(errors):
    if not errors:
        return []
    return copy.deepcopy(errors)


def _clone_parse_result(result):
    entries, errors, options = result
    return (
        [_clone_parsed_entry(entry) for entry in entries],
        _clone_errors(errors),
        _clone_options_map(options),
    )


def _incremental_parse_cache_key(file, args, kwargs):
    if not isinstance(file, (str, os.PathLike)):
        return None
    if args or any(key != "encoding" for key in kwargs):
        return None

    filename = os.path.normcase(os.path.abspath(os.fspath(file)))
    if not _auto_stat_cache_enabled:
        if not any(
            _is_path_within(filename, root) for root in _incremental_parse_cache_roots
        ):
            return None
    return filename, kwargs.get("encoding")


def _get_or_parse_cached_record(filename, encoding=None, require_stat_check=False):
    """Fetch a cached _ParsedFileRecord without cloning, updating hit/miss stats."""
    global _incremental_parse_cache_hits
    global _incremental_parse_cache_misses
    global _incremental_parse_version_counter

    normalized = os.path.normcase(os.path.abspath(os.fspath(filename)))
    key = (normalized, encoding)
    use_stat = require_stat_check or _auto_stat_cache_enabled
    stat_sig = _file_stat_sig(normalized) if use_stat else None

    record = _incremental_parse_cache.get(key)
    if record is not None and (not use_stat or record.stat_sig == stat_sig):
        _incremental_parse_cache_hits += 1
        return record

    parse_fn = _incremental_parse_cache_original or beancount_parser.parse_file
    if encoding is None:
        raw_result = parse_fn(filename)
    else:
        raw_result = parse_fn(filename, encoding=encoding)
    _incremental_parse_version_counter += 1
    record = _ParsedFileRecord(raw_result, stat_sig, _incremental_parse_version_counter)
    _incremental_parse_cache[key] = record
    _incremental_parse_cache_misses += 1
    return record


def install_incremental_parse_cache(root=None, stat_validate=False):
    """Cache independent parser output while leaving all semantic passes global."""
    global _incremental_parse_cache_original
    global _incremental_parse_cache_wrapper
    global _auto_stat_cache_enabled

    if stat_validate:
        _auto_stat_cache_enabled = True
    if root is not None:
        normalized_root = os.path.normcase(os.path.abspath(os.fspath(root)))
        _incremental_parse_cache_roots.add(normalized_root)
    if _incremental_parse_cache_original is not None:
        beancount_parser.parse_file = _incremental_parse_cache_wrapper
        return

    _incremental_parse_cache_original = beancount_parser.parse_file

    def cached_parse_file(file, *args, **kwargs):
        global _incremental_parse_cache_hits
        global _incremental_parse_cache_misses
        global _incremental_parse_version_counter

        key = _incremental_parse_cache_key(file, args, kwargs)
        if key is None:
            return _incremental_parse_cache_original(file, *args, **kwargs)

        filename, encoding = key
        stat_sig = _file_stat_sig(filename) if _auto_stat_cache_enabled else None
        record = _incremental_parse_cache.get(key)
        if record is None or (_auto_stat_cache_enabled and record.stat_sig != stat_sig):
            raw_result = _incremental_parse_cache_original(file, *args, **kwargs)
            _incremental_parse_version_counter += 1
            record = _ParsedFileRecord(
                raw_result, stat_sig, _incremental_parse_version_counter
            )
            _incremental_parse_cache[key] = record
            _incremental_parse_cache_misses += 1
        else:
            _incremental_parse_cache_hits += 1
        # Booking and plugins receive fresh containers so they cannot mutate the
        # canonical parser cache retained for later evaluations.
        return _clone_parse_result(record.raw_result)

    _incremental_parse_cache_wrapper = cached_parse_file
    beancount_parser.parse_file = cached_parse_file


def invalidate_incremental_parse_cache(paths):
    normalized_paths = {
        os.path.normcase(os.path.abspath(os.fspath(path))) for path in paths
    }
    for key in list(_incremental_parse_cache):
        if key[0] in normalized_paths:
            del _incremental_parse_cache[key]
    _engine.on_files_invalidated(normalized_paths)


def clear_incremental_parse_cache():
    global _incremental_parse_cache_hits, _incremental_parse_cache_misses

    _incremental_parse_cache.clear()
    _incremental_parse_cache_hits = 0
    _incremental_parse_cache_misses = 0
    _engine.clear()


def get_incremental_parse_cache_stats():
    return {
        "entries": len(_incremental_parse_cache),
        "hits": _incremental_parse_cache_hits,
        "misses": _incremental_parse_cache_misses,
    }


def get_flag_metadata(thing):
    help = getattr(thing, "narration", "")
    if help == "":
        help = getattr(thing, "payee", getattr(thing, "account", r"¯\_(ツ)_/¯"))
    return {
        "file": thing.meta["filename"],
        "line": thing.meta["lineno"],
        "message": "{thing} has flag {flag} ({help})".format(
            thing=thing.__class__.__name__,
            flag=reverse_flag_map.get(thing.flag) or thing.flag,
            help=help,
        ),
        "flag": thing.flag,
    }


def _account_score(item):
    values = item[1].values()
    return sum(abs(v) for v in values)


def _pad_ref_from_meta(meta):
    if not meta:
        return None, None
    pad_meta = meta.get("__pad__")
    if isinstance(pad_meta, dict):
        filename = pad_meta.get("filename")
        lineno = pad_meta.get("lineno")
        if filename and lineno:
            return filename, lineno
    filename = meta.get("filename")
    lineno = meta.get("lineno")
    if filename and lineno:
        return filename, lineno
    return None, None


def _account_ancestors(account_name):
    """Yield account_name and each parent prefix down to root."""
    yield account_name
    idx = account_name.rfind(":")
    while idx > 0:
        account_name = account_name[:idx]
        yield account_name
        idx = account_name.rfind(":")


def _compute_cost_balances_from_inventories(own_inventories):
    """Compute own and inclusive-of-subaccounts cost balances directly without realize()."""
    own_cost_by_account = {}
    total_cost_by_account = {}

    for acct_name, inv in own_inventories.items():
        if inv is None or inv.is_empty():
            continue
        own_cost = inv.reduce(convert.get_cost)
        own_cost_by_account[acct_name] = own_cost
        for ancestor in _account_ancestors(acct_name):
            total_inv = total_cost_by_account.get(ancestor)
            if total_inv is None:
                total_cost_by_account[ancestor] = own_cost.__copy__()
            else:
                total_inv.add_inventory(own_cost)

    return own_cost_by_account, total_cost_by_account


def _accumulate_inventories_from_entries(entries):
    """Accumulate per-account Inventory directly from Transaction postings."""
    inventories = defaultdict(Inventory)
    for entry in entries:
        if isinstance(entry, Transaction):
            for posting in entry.postings:
                inventories[posting.account].add_position(posting)
    return inventories


_SYNTHETIC_FILENAME_RE = re.compile(r"^<[^/<>]+>$")
_CHECK_COMMODITY_ERROR_RE = re.compile(
    r"^Missing Commodity directive for '(.+)' in '(.+)'$"
)
_PRICE_CONTEXT = "Price Directive Context"


def _location_from_meta(meta):
    if not isinstance(meta, dict):
        return None
    filename = meta.get("filename")
    lineno = meta.get("lineno")
    if not filename or not isinstance(lineno, int) or lineno < 1:
        return None
    return filename, lineno


def _collect_commodity_locations(entries, extra_price_entries=None):
    locations = {}

    def record(context, currency, meta, fallback_meta=None):
        if not context or not currency or (context, currency) in locations:
            return
        location = _location_from_meta(meta) or _location_from_meta(fallback_meta)
        if location:
            locations[(context, currency)] = location

    for entry in entries:
        if isinstance(entry, Open):
            for currency in entry.currencies or ():
                record(entry.account, currency, entry.meta)
        elif isinstance(entry, Transaction):
            for posting in entry.postings:
                for amount in (posting.units, posting.cost, posting.price):
                    record(
                        posting.account,
                        getattr(amount, "currency", None),
                        posting.meta,
                        entry.meta,
                    )
        elif isinstance(entry, Balance):
            record(entry.account, entry.amount.currency, entry.meta)
        elif isinstance(entry, Price):
            record(_PRICE_CONTEXT, entry.currency, entry.meta)
            record(_PRICE_CONTEXT, entry.amount.currency, entry.meta)

    if extra_price_entries:
        for entry in extra_price_entries:
            record(_PRICE_CONTEXT, entry.currency, entry.meta)
            record(_PRICE_CONTEXT, entry.amount.currency, entry.meta)

    return locations


def get_error_metadata(error, commodity_locations, fallback_file):
    source = getattr(error, "source", None) or {}
    filename = source.get("filename")
    lineno = source.get("lineno")
    if filename and not _SYNTHETIC_FILENAME_RE.fullmatch(filename):
        return {
            "file": filename,
            "line": lineno if isinstance(lineno, int) and lineno > 0 else 1,
            "message": error.message,
        }

    entry_location = _location_from_meta(
        getattr(getattr(error, "entry", None), "meta", None)
    )
    if entry_location:
        return {
            "file": entry_location[0],
            "line": entry_location[1],
            "message": error.message,
        }

    if filename == "<check_commodity>":
        match = _CHECK_COMMODITY_ERROR_RE.fullmatch(error.message)
        if match:
            currency, context = match.groups()
            location = commodity_locations.get((context, currency))
            if location:
                return {
                    "file": location[0],
                    "line": location[1],
                    "message": error.message,
                }

    return {"file": fallback_file, "line": 1, "message": error.message}


def _book_v2_with_initial_balances(entries, options_map, methods, initial_balances):
    """Beancount v2 compatible booking_full._book accepting initial_balances."""
    new_entries = []
    errors = []
    balances = initial_balances
    for entry in entries:
        if isinstance(entry, Transaction):
            refer_groups, cat_errors = booking_full.categorize_by_currency(
                entry, balances
            )
            if cat_errors:
                errors.extend(cat_errors)
                continue
            posting_groups = booking_full.replace_currencies(
                entry.postings, refer_groups
            )
            tolerances = interpolate.infer_tolerances(entry.postings, options_map)
            repl_postings = []
            for currency, group_postings in posting_groups:
                booked_postings, booking_errors = booking_full.book_reductions(
                    entry, group_postings, balances, methods
                )
                if booking_errors:
                    errors.extend(booking_errors)
                    continue
                inter_postings, interpolation_errors, _ = booking_full.interpolate_group(
                    booked_postings, balances, currency, tolerances
                )
                if interpolation_errors:
                    errors.extend(interpolation_errors)
                repl_postings.extend(inter_postings)

            meta = entry.meta.copy()
            meta[interpolate.AUTOMATIC_TOLERANCES] = tolerances
            entry = entry._replace(postings=repl_postings, meta=meta)
            for posting in repl_postings:
                balances[posting.account].add_position(posting)
        new_entries.append(entry)
    return new_entries, errors, balances


def _book_chunk(entries, options_map, booking_methods, balances):
    """Book a chronological chunk of entries updating balances in place."""
    if _BOOK_HAS_INITIAL_BALANCES:
        booked, booking_errors, balances = booking_full._book(
            entries, options_map, booking_methods, initial_balances=balances
        )
    else:
        booked, booking_errors, balances = _book_v2_with_initial_balances(
            entries, options_map, booking_methods, balances
        )
    missing_errors = booking.validate_missing_eliminated(booked, options_map)
    if missing_errors:
        booking_errors = booking_errors + missing_errors
    return booked, booking_errors, balances


def _get_effective_plugins(options_map):
    mode = options_map.get("plugin_processing_mode", "default")
    if mode == "raw":
        raw_plugins = list(options_map.get("plugin", ()))
    else:
        raw_plugins = list(
            itertools.chain(
                _PLUGINS_PRE,
                options_map.get("plugin", ()),
                _PLUGINS_AUTO,
                _PLUGINS_POST,
            )
        )
    resolved = []
    for name, config in raw_plugins:
        resolved.append((_RENAMED_MODULES.get(name, name), config))
    return resolved


def _split_plugin_pipeline(plugins, options_map):
    """Classify the effective plugin list into builtin_only, two_stage, or fallback.

    Returns:
      ("builtin_only", has_pre_docs, (), post_ops)
      ("two_stage", has_pre_docs, middle_plugins, post_ops)
      ("fallback", False, (), ())
    """
    if options_map.get("documents"):
        return "fallback", False, (), ()

    # Split leading documents op, middle arbitrary user/auto plugins, and trailing pad/balance ops.
    idx = 0
    n = len(plugins)
    has_pre_docs = False
    while idx < n and plugins[idx][0] == "beancount.ops.documents":
        has_pre_docs = True
        idx += 1

    post_start = n
    while post_start > idx and plugins[post_start - 1][0] in (
        "beancount.ops.pad",
        "beancount.ops.balance",
    ):
        post_start -= 1

    middle = tuple(plugins[idx:post_start])
    post_ops = tuple(plugins[post_start:])

    # If a builtin op appears inside `middle` (e.g. raw mode with pad before a user plugin),
    # fall back to stock run_transformations to preserve exact ordering.
    for name, _ in middle:
        if name in _BUILTIN_OPS_PLUGINS:
            return "fallback", False, (), ()

    if not middle:
        return "builtin_only", has_pre_docs, (), post_ops
    return "two_stage", has_pre_docs, middle, post_ops


class _MutationTracker:
    """Tracks in-place mutations made by arbitrary user plugins during Stage 2."""

    __slots__ = ("active", "log")

    def __init__(self):
        self.active = False
        self.log = []

    def begin(self):
        self.log.clear()
        self.active = True

    def end(self):
        self.active = False

    def restore_all(self):
        """Restore all mutated tracked containers back to their pre-Stage-2 snapshots."""
        for obj in self.log:
            obj._restore()
        self.log.clear()


class _TrackedDict(dict):
    """Dict subclass with zero read overhead that records first in-place write during Stage 2."""

    __slots__ = ("_tracker", "_orig")

    def __init__(self, initial, tracker):
        super().__init__(initial)
        self._tracker = tracker
        self._orig = None

    def _record(self):
        tracker = self._tracker
        if self._orig is None and tracker.active:
            self._orig = dict(self)
            tracker.log.append(self)

    def _restore(self):
        orig = self._orig
        if orig is not None:
            dict.clear(self)
            dict.update(self, orig)
            self._orig = None

    def __setitem__(self, k, v):
        self._record()
        super().__setitem__(k, v)

    def __delitem__(self, k):
        self._record()
        super().__delitem__(k)

    def pop(self, *args):
        self._record()
        return super().pop(*args)

    def popitem(self):
        self._record()
        return super().popitem()

    def clear(self):
        self._record()
        super().clear()

    def update(self, *args, **kwargs):
        self._record()
        super().update(*args, **kwargs)

    def setdefault(self, k, default=None):
        if k not in self:
            self._record()
        return super().setdefault(k, default)

    def __ior__(self, other):
        self._record()
        return super().__ior__(other)

    def __copy__(self):
        return dict(self)

    def __deepcopy__(self, memo):
        res = {}
        memo[id(self)] = res
        for k, v in self.items():
            res[copy.deepcopy(k, memo)] = copy.deepcopy(v, memo)
        return res


class _TrackedList(list):
    """List subclass with zero read overhead that records first in-place write during Stage 2."""

    __slots__ = ("_tracker", "_orig")

    def __init__(self, iterable, tracker):
        super().__init__(iterable)
        self._tracker = tracker
        self._orig = None

    def _record(self):
        tracker = self._tracker
        if self._orig is None and tracker.active:
            self._orig = list(self)
            tracker.log.append(self)

    def _restore(self):
        orig = self._orig
        if orig is not None:
            list.__setitem__(self, slice(None), orig)
            self._orig = None

    def __setitem__(self, i, v):
        self._record()
        super().__setitem__(i, v)

    def __delitem__(self, i):
        self._record()
        super().__delitem__(i)

    def append(self, v):
        self._record()
        super().append(v)

    def extend(self, v):
        self._record()
        super().extend(v)

    def insert(self, i, v):
        self._record()
        super().insert(i, v)

    def pop(self, *args):
        self._record()
        return super().pop(*args)

    def remove(self, v):
        self._record()
        super().remove(v)

    def clear(self):
        self._record()
        super().clear()

    def sort(self, *args, **kwargs):
        self._record()
        super().sort(*args, **kwargs)

    def reverse(self):
        self._record()
        super().reverse()

    def __iadd__(self, v):
        self._record()
        return super().__iadd__(v)

    def __imul__(self, n):
        self._record()
        return super().__imul__(n)

    def __copy__(self):
        return list(self)

    def __deepcopy__(self, memo):
        res = []
        memo[id(self)] = res
        for item in self:
            res.append(copy.deepcopy(item, memo))
        return res


class _PluginInputList(list):
    """Outer entries list passed to plugins; detects any in-place list mutation."""

    __slots__ = ("_mutated",)

    def __init__(self, iterable=()):
        super().__init__(iterable)
        self._mutated = False

    def __setitem__(self, i, v):
        self._mutated = True
        super().__setitem__(i, v)

    def __delitem__(self, i):
        self._mutated = True
        super().__delitem__(i)

    def append(self, v):
        self._mutated = True
        super().append(v)

    def extend(self, v):
        self._mutated = True
        super().extend(v)

    def insert(self, i, v):
        self._mutated = True
        super().insert(i, v)

    def pop(self, *args):
        self._mutated = True
        return super().pop(*args)

    def remove(self, v):
        self._mutated = True
        super().remove(v)

    def clear(self):
        self._mutated = True
        super().clear()

    def sort(self, *args, **kwargs):
        self._mutated = True
        super().sort(*args, **kwargs)

    def reverse(self):
        self._mutated = True
        super().reverse()

    def __iadd__(self, v):
        self._mutated = True
        return super().__iadd__(v)

    def __imul__(self, n):
        self._mutated = True
        return super().__imul__(n)

    def __copy__(self):
        return list(self)

    def __deepcopy__(self, memo):
        res = []
        memo[id(self)] = res
        for item in self:
            res.append(copy.deepcopy(item, memo))
        return res


_MUTABLE_META_TYPES = (dict, list, set)


def _is_mutable_container(v):
    if isinstance(v, _MUTABLE_META_TYPES):
        # Beancount attaches an immutable dict subclass (`ImmutableDictWithDefault`)
        # under Transaction.meta['__tolerances__']; it cannot be mutated in place.
        if type(v).__name__ == "ImmutableDictWithDefault":
            return False
        return True
    return False


def _dict_has_mutable_value(d):
    for v in d.values():
        if _is_mutable_container(v):
            return True
    return False


def _list_has_mutable_value(seq):
    for v in seq:
        if _is_mutable_container(v):
            return True
    return False


def _wrap_tracked_entry(entry, tracker):
    """Wrap entry's mutable containers (meta, postings, posting.meta, Open.currencies) for write tracking.

    Returns (wrapped_entry, always_clone) where always_clone is True if the entry
    contains any untracked mutable container (e.g. Custom.values, dict/list in meta,
    or a mutable non-meta field on another directive) so Stage 2 defensively clones it.
    """
    t = type(entry)
    meta = entry.meta
    if t is Price:
        if isinstance(meta, dict):
            if _dict_has_mutable_value(meta):
                return entry, True
            return Price(_TrackedDict(meta, tracker), entry.date, entry.currency, entry.amount), False
        return entry, False

    if t is Transaction:
        if isinstance(entry.tags, set) or isinstance(entry.links, set):
            return entry, True
        if isinstance(meta, dict):
            if _dict_has_mutable_value(meta):
                return entry, True
            new_meta = _TrackedDict(meta, tracker)
        else:
            new_meta = meta
        postings = entry.postings
        if postings:
            new_postings = _TrackedList((), tracker)
            append = list.append
            for p in postings:
                pm = p.meta
                if isinstance(pm, dict):
                    if _dict_has_mutable_value(pm):
                        return entry, True
                    pm = _TrackedDict(pm, tracker)
                append(
                    new_postings,
                    Posting(p.account, p.units, p.cost, p.price, p.flag, pm),
                )
        else:
            new_postings = _TrackedList((), tracker)
        return (
            Transaction(
                new_meta,
                entry.date,
                entry.flag,
                entry.payee,
                entry.narration,
                entry.tags,
                entry.links,
                new_postings,
            ),
            False,
        )

    if t is Open:
        if isinstance(meta, dict):
            if _dict_has_mutable_value(meta):
                return entry, True
            new_meta = _TrackedDict(meta, tracker)
        else:
            new_meta = meta
        currencies = entry.currencies
        if isinstance(currencies, list):
            if _list_has_mutable_value(currencies):
                return entry, True
            new_currencies = _TrackedList(currencies, tracker)
        elif _is_mutable_container(currencies):
            return entry, True
        else:
            new_currencies = currencies
        return (
            Open(new_meta, entry.date, entry.account, new_currencies, entry.booking),
            False,
        )

    if t is Custom:
        return entry, True

    fields = getattr(entry, "_fields", None)
    if fields is None or not hasattr(entry, "_replace"):
        return entry, True

    for field_name, val in zip(fields, entry):
        if field_name == "meta":
            continue
        if _is_mutable_container(val):
            return entry, True

    if isinstance(meta, dict):
        if _dict_has_mutable_value(meta):
            return entry, True
        return entry._replace(meta=_TrackedDict(meta, tracker)), False
    return entry, False


def _clone_entry_deep_mutable(entry):
    """Defensively clone an entry that may contain nested mutable containers."""
    t = type(entry)
    if t is Custom:
        return copy.deepcopy(entry)
    cloned = _clone_parsed_entry(entry)
    if isinstance(cloned.meta, dict) and _dict_has_mutable_value(cloned.meta):
        cloned = cloned._replace(meta=copy.deepcopy(cloned.meta))
    if t is Transaction and cloned.postings:
        for idx, p in enumerate(cloned.postings):
            if isinstance(p.meta, dict) and _dict_has_mutable_value(p.meta):
                cloned.postings[idx] = Posting(
                    p.account,
                    p.units,
                    p.cost,
                    p.price,
                    p.flag,
                    copy.deepcopy(p.meta),
                )
    elif t is Open and isinstance(cloned.currencies, list) and _list_has_mutable_value(cloned.currencies):
        cloned = cloned._replace(currencies=copy.deepcopy(cloned.currencies))
    elif t not in (Transaction, Price, Open):
        fields = getattr(cloned, "_fields", None)
        if fields is not None and hasattr(cloned, "_replace"):
            deep_replacements = {}
            for field_name, val in zip(fields, cloned):
                if field_name == "meta":
                    continue
                if _is_mutable_container(val):
                    deep_replacements[field_name] = copy.deepcopy(val)
            if deep_replacements:
                cloned = cloned._replace(**deep_replacements)
    return cloned


def _run_user_plugins_native(entries, options_map, middle_plugins, tracker=None):
    """Execute arbitrary user/auto plugins with exact stock loader.run_transformations semantics."""
    errors = []
    saved_pythonpath = list(sys.path)
    try:
        if "pythonpath" in options_map:
            sys.path[0:0] = options_map["pythonpath"]

        for plugin_name, plugin_config in middle_plugins:
            try:
                module = importlib.import_module(plugin_name)
                if not hasattr(module, "__plugins__"):
                    continue
            except ImportError:
                formatted_traceback = traceback.format_exc().replace("\n", "\n  ")
                errors.append(
                    loader.LoadError(
                        data.new_metadata("<load>", 0),
                        'Error importing "{}": {}'.format(
                            plugin_name, formatted_traceback
                        ),
                    )
                )
                continue

            if not isinstance(entries, _PluginInputList):
                entries = _PluginInputList(entries)
            entries._mutated = False
            prev_entries_obj = entries
            mut_before = len(tracker.log) if tracker is not None else -1
            all_unchanged = True

            for function_name in module.__plugins__:
                if isinstance(function_name, str):
                    callback = getattr(module, function_name)
                else:
                    callback = function_name
                args = () if plugin_config is None else (plugin_config,)
                try:
                    entries, plugin_errors = callback(entries, options_map, *args)
                    errors.extend(plugin_errors)
                except Exception as exc:
                    if isinstance(exc, SystemExit):
                        raise
                    all_unchanged = False
                    formatted_traceback = traceback.format_exc().replace("\n", "\n  ")
                    errors.append(
                        loader.LoadError(
                            data.new_metadata("<load>", 0),
                            'Error applying plugin "{}": {}'.format(
                                plugin_name, formatted_traceback
                            ),
                        )
                    )
                    continue

                if (
                    entries is not prev_entries_obj
                    or prev_entries_obj._mutated
                    or (tracker is not None and len(tracker.log) != mut_before)
                ):
                    all_unchanged = False

            if not all_unchanged:
                entries.sort(key=data.entry_sortkey)
    finally:
        sys.path[:] = saved_pythonpath

    return entries, errors


def _entry_needs_always_clone(entry):
    """True if entry was left unwrapped because it has untracked or nested mutable containers."""
    t = type(entry)
    if t is Custom:
        return True
    meta = getattr(entry, "meta", None)
    if isinstance(meta, dict) and not isinstance(meta, _TrackedDict):
        return True
    if t is Transaction:
        return (
            not isinstance(entry.postings, _TrackedList)
            or isinstance(entry.tags, set)
            or isinstance(entry.links, set)
        )
    if t is Price:
        return False
    if t is Open:
        currencies = entry.currencies
        if isinstance(currencies, list):
            return not isinstance(currencies, _TrackedList)
        return _is_mutable_container(currencies)
    fields = getattr(entry, "_fields", None)
    if fields is None:
        return True
    for field_name, val in zip(fields, entry):
        if field_name == "meta":
            continue
        if _is_mutable_container(val):
            return True
    return False


def _build_tracked_merged(booked_non_price, tracked_prices, tracker):
    """Wrap booked_non_price and merge-sort with tracked_prices once."""
    merged = []
    any_always_clone = False
    for e in booked_non_price:
        wrapped, ac = _wrap_tracked_entry(e, tracker)
        merged.append(wrapped)
        if ac:
            any_always_clone = True
    if tracked_prices:
        merged.extend(tracked_prices)
        merged.sort(key=data.entry_sortkey)
    dates = [e.date for e in merged]
    if any_always_clone or any(_entry_needs_always_clone(p) for p in tracked_prices):
        ac_indices = tuple(
            idx for idx, e in enumerate(merged) if _entry_needs_always_clone(e)
        )
    else:
        ac_indices = ()
    return merged, dates, ac_indices


def _run_stage2_tracked(
    tracked_merged_entries, always_clone_indices, options_map, middle_plugins, tracker
):
    """Run Stage 2 native user plugins on tracked entries with zero-clone fast path.

    If any plugin mutates a cached entry's meta/postings in place, detach only the
    mutated entries for Stage 3 and roll back the cached containers in `finally`.
    """
    plugin_input = _PluginInputList(tracked_merged_entries)
    if always_clone_indices:
        for idx in always_clone_indices:
            plugin_input[idx] = _clone_entry_deep_mutable(plugin_input[idx])

    post_options_map = _clone_options_map(options_map)
    tracker.begin()
    try:
        post_plugin_entries, middle_plugin_errors = _run_user_plugins_native(
            plugin_input, post_options_map, middle_plugins, tracker=tracker
        )
        tracker.end()

        if tracker.log:
            dirty_container_ids = {id(obj) for obj in tracker.log}
            for i, e in enumerate(post_plugin_entries):
                t = type(e)
                is_dirty = id(e.meta) in dirty_container_ids
                if not is_dirty:
                    if t is Transaction:
                        ps = e.postings
                        if id(ps) in dirty_container_ids:
                            is_dirty = True
                        else:
                            for p in ps:
                                if id(p.meta) in dirty_container_ids:
                                    is_dirty = True
                                    break
                    elif t is Open:
                        if id(e.currencies) in dirty_container_ids:
                            is_dirty = True
                if is_dirty:
                    post_plugin_entries[i] = _clone_entry_deep_mutable(e)
            tracker.restore_all()
    except BaseException:
        tracker.end()
        if tracker.log:
            tracker.restore_all()
        raise

    return post_plugin_entries, middle_plugin_errors, post_options_map


def _diff_entry_lists_exact(old_entries, new_entries):
    """Compare two sorted entry lists preserving Decimal precision.

    Returns (changed, structural_changed, dirty_date).
    """
    lo = 0
    old_len = len(old_entries)
    new_len = len(new_entries)
    min_len = min(old_len, new_len)
    while lo < min_len and _entry_equal_exact(old_entries[lo], new_entries[lo]):
        lo += 1
    if lo == old_len and lo == new_len:
        return False, False, None

    hi_old = old_len - 1
    hi_new = new_len - 1
    while (
        hi_old >= lo
        and hi_new >= lo
        and _entry_equal_exact(old_entries[hi_old], new_entries[hi_new])
    ):
        hi_old -= 1
        hi_new -= 1

    dirty_date = None
    for idx in range(lo, hi_old + 1):
        e = old_entries[idx]
        if isinstance(e, _STRUCTURAL_TYPES):
            return True, True, None
        if dirty_date is None or e.date < dirty_date:
            dirty_date = e.date
    for idx in range(lo, hi_new + 1):
        e = new_entries[idx]
        if isinstance(e, _STRUCTURAL_TYPES):
            return True, True, None
        if dirty_date is None or e.date < dirty_date:
            dirty_date = e.date

    return True, False, dirty_date


def _build_children_map(account_names):
    """Map every account name to tuple of itself and all known subaccounts."""
    children = defaultdict(list)
    for acct in account_names:
        for ancestor in _account_ancestors(acct):
            children[ancestor].append(acct)
    return {acct: tuple(subs) for acct, subs in children.items()}


_EMPTY_INVENTORY = Inventory()


def _run_pad_full(entries, options_map, cp_dates=None):
    """Run exact Beancount pad algorithm on non-Price entries, returning per-pad fulfillment info."""
    pad_errors = []
    pads = [entry for entry in entries if isinstance(entry, Pad)]
    pad_running_snaps = {d: {} for d in cp_dates} if cp_dates else None
    if not pads:
        return list(entries), pad_errors, {
            "straddling": (),
            "pad_fulfill_dates": {},
            "pad_running_snaps": pad_running_snaps,
        }

    pad_dict = defaultdict(list)
    for p in pads:
        pad_dict[p.account].append(p)

    # Index postings/pads/balances by account in a single pass (already sorted!).
    by_account = defaultdict(list)
    for entry in entries:
        if isinstance(entry, Transaction):
            for posting in entry.postings:
                by_account[posting.account].append((entry, posting))
        elif isinstance(entry, (Pad, Balance)):
            by_account[entry.account].append((entry, None))

    all_accounts = set(by_account.keys()) | set(pad_dict.keys())
    children_map = _build_children_map(all_accounts)

    new_entries = {id(p): [] for p in pads}
    pad_fulfill_dates = {}  # id(pad) -> max fulfilling balance date
    num_cps = len(cp_dates) if cp_dates else 0

    for account_, _ in sorted(pad_dict.items()):
        active_pad = None
        items = []
        for sub_acct in children_map.get(account_, (account_,)):
            items.extend(by_account.get(sub_acct, ()))
        items.sort(key=lambda item: data.entry_sortkey(item[0]))

        padded_lots = set()
        pad_balance = Inventory()
        c_idx = 0
        last_snap = _EMPTY_INVENTORY
        dirty_since_snap = False
        for entry, posting in items:
            if num_cps:
                while c_idx < num_cps and entry.date >= cp_dates[c_idx]:
                    if dirty_since_snap:
                        last_snap = (
                            pad_balance.__copy__()
                            if not pad_balance.is_empty()
                            else _EMPTY_INVENTORY
                        )
                        dirty_since_snap = False
                    pad_running_snaps[cp_dates[c_idx]][account_] = last_snap
                    c_idx += 1
            if posting is not None:
                pad_balance.add_position(posting)
                dirty_since_snap = True
            elif isinstance(entry, Pad):
                if entry.account == account_:
                    active_pad = entry
                    padded_lots = set()
            elif isinstance(entry, Balance):
                check_amount = entry.amount
                balance_amount = pad_balance.get_currency_units(check_amount.currency)
                diff_amount = amount_mod.sub(balance_amount, check_amount)
                tolerance = balance_ops.get_balance_tolerance(entry, options_map)
                if abs(diff_amount.number) > tolerance:
                    if active_pad and (check_amount.currency not in padded_lots):
                        for position_ in pad_balance.get_positions():
                            if (
                                position_.units.currency == check_amount.currency
                                and position_.cost is not None
                            ):
                                pad_errors.append(
                                    pad_ops.PadError(
                                        entry.meta,
                                        (
                                            "Attempt to pad an entry with cost for "
                                            "balance: {}".format(pad_balance)
                                        ),
                                        active_pad,
                                    )
                                )
                        diff_position = position.Position.from_amounts(
                            amount_mod.Amount(
                                check_amount.number - balance_amount.number,
                                check_amount.currency,
                            )
                        )
                        narration = (
                            "(Padding inserted for Balance of {} for difference {})"
                        ).format(check_amount, diff_position)
                        new_entry = Transaction(
                            active_pad.meta.copy(),
                            active_pad.date,
                            flags.FLAG_PADDING,
                            None,
                            narration,
                            data.EMPTY_SET,
                            data.EMPTY_SET,
                            [
                                data.Posting(
                                    active_pad.account,
                                    diff_position.units,
                                    diff_position.cost,
                                    None,
                                    None,
                                    entry.meta,
                                ),
                                data.Posting(
                                    active_pad.source_account,
                                    (-diff_position).units,
                                    (-diff_position).cost,
                                    None,
                                    None,
                                    entry.meta,
                                ),
                            ],
                        )
                        pad_id = id(active_pad)
                        new_entries[pad_id].append(new_entry)
                        prev_max = pad_fulfill_dates.get(pad_id)
                        if prev_max is None or entry.date > prev_max:
                            pad_fulfill_dates[pad_id] = entry.date
                        pos, _ = pad_balance.add_position(diff_position)
                        dirty_since_snap = True
                        if pos is not None and pos.is_negative_at_cost():
                            raise ValueError(
                                "Position held at cost goes negative: {}".format(pos)
                            )
                padded_lots.add(check_amount.currency)

        if num_cps:
            while c_idx < num_cps:
                if dirty_since_snap:
                    last_snap = (
                        pad_balance.__copy__()
                        if not pad_balance.is_empty()
                        else _EMPTY_INVENTORY
                    )
                    dirty_since_snap = False
                pad_running_snaps[cp_dates[c_idx]][account_] = last_snap
                c_idx += 1

    padded_entries = []
    straddling_info = []  # (pad.date, pad.account, max_fulfill_date)
    for entry in entries:
        padded_entries.append(entry)
        if isinstance(entry, Pad):
            entry_list = new_entries[id(entry)]
            if entry_list:
                padded_entries.extend(entry_list)
                max_bal_date = pad_fulfill_dates.get(id(entry))
                if max_bal_date is not None and max_bal_date > entry.date:
                    straddling_info.append((entry.date, entry.account, max_bal_date))
            else:
                pad_errors.append(pad_ops.PadError(entry.meta, "Unused Pad entry", entry))

    padded_entries.sort(key=data.entry_sortkey)
    return padded_entries, pad_errors, {
        "straddling": tuple(straddling_info),
        "pad_fulfill_dates": pad_fulfill_dates,
        "pad_running_snaps": pad_running_snaps,
    }


def _run_pad_suffix(
    suffix_entries,
    options_map,
    pre_pad_balances,
    pad_running_balances,
    all_known_accounts,
    known_children_map=None,
    cp_dates=None,
):
    """Run exact pad algorithm on suffix_entries where no Pad < cp.date is affected."""
    pads = [entry for entry in suffix_entries if isinstance(entry, Pad)]
    pad_running_snaps = (
        {d: dict(pad_running_balances or {}) for d in cp_dates} if cp_dates else None
    )
    if not pads:
        # Even if there are no pads in the suffix, accounts that had pads before cp.date
        # still need their pad_running_balances updated across cp_dates if checkpoints are requested!
        if cp_dates and pad_running_balances:
            # Update running balances for previously padded accounts touched in suffix_entries.
            by_acct = defaultdict(list)
            for entry in suffix_entries:
                if isinstance(entry, Transaction):
                    for posting in entry.postings:
                        by_acct[posting.account].append((entry, posting))
            cm = known_children_map if known_children_map is not None else _build_children_map(all_known_accounts)
            num_cps = len(cp_dates)
            for acct_name, base_snap in pad_running_balances.items():
                items = []
                for sub_acct in cm.get(acct_name, (acct_name,)):
                    items.extend(by_acct.get(sub_acct, ()))
                if not items:
                    continue
                items.sort(key=lambda item: data.entry_sortkey(item[0]))
                pb = base_snap.__copy__()
                c_idx = 0
                last_snap = base_snap
                dirty = False
                for entry, posting in items:
                    while c_idx < num_cps and entry.date >= cp_dates[c_idx]:
                        if dirty:
                            last_snap = pb.__copy__() if not pb.is_empty() else _EMPTY_INVENTORY
                            dirty = False
                        pad_running_snaps[cp_dates[c_idx]][acct_name] = last_snap
                        c_idx += 1
                    pb.add_position(posting)
                    dirty = True
                while c_idx < num_cps:
                    if dirty:
                        last_snap = pb.__copy__() if not pb.is_empty() else _EMPTY_INVENTORY
                        dirty = False
                    pad_running_snaps[cp_dates[c_idx]][acct_name] = last_snap
                    c_idx += 1
        return list(suffix_entries), [], {
            "straddling": (),
            "pad_running_snaps": pad_running_snaps,
        }

    pad_errors = []
    pad_dict = defaultdict(list)
    for p in pads:
        pad_dict[p.account].append(p)

    by_account = defaultdict(list)
    new_accounts = set()
    for entry in suffix_entries:
        if isinstance(entry, Transaction):
            for posting in entry.postings:
                by_account[posting.account].append((entry, posting))
                if posting.account not in all_known_accounts:
                    new_accounts.add(posting.account)
        elif isinstance(entry, (Pad, Balance)):
            by_account[entry.account].append((entry, None))
            if entry.account not in all_known_accounts:
                new_accounts.add(entry.account)

    if known_children_map is not None and not new_accounts:
        children_map = known_children_map
    else:
        children_map = _build_children_map(all_known_accounts | new_accounts)
    new_entries = {id(p): [] for p in pads}
    pad_fulfill_dates = {}
    num_cps = len(cp_dates) if cp_dates else 0

    accounts_to_track = set(pad_dict.keys())
    if num_cps and pad_running_balances:
        accounts_to_track.update(pad_running_balances.keys())

    for account_ in sorted(accounts_to_track):
        has_suffix_pad = account_ in pad_dict
        active_pad = None
        items = []
        for sub_acct in children_map.get(account_, (account_,)):
            items.extend(by_account.get(sub_acct, ()))

        if not has_suffix_pad and not items:
            continue

        # Use exact chronological running pad_balance snapshot if available (bit-for-bit identical
        # Decimal addition order to stock beancount.ops.pad.pad!).
        running_snap = (
            pad_running_balances.get(account_)
            if pad_running_balances is not None
            else None
        )
        if running_snap is not None:
            pad_balance = running_snap.__copy__()
        else:
            pad_balance = Inventory()
            for sub_acct in children_map.get(account_, (account_,)):
                base_inv = pre_pad_balances.get(sub_acct)
                if base_inv is not None and not base_inv.is_empty():
                    pad_balance.add_inventory(base_inv)

        items.sort(key=lambda item: data.entry_sortkey(item[0]))
        padded_lots = set()
        c_idx = 0
        last_snap = running_snap if running_snap is not None else (
            pad_balance.__copy__() if not pad_balance.is_empty() else _EMPTY_INVENTORY
        )
        dirty = False

        for entry, posting in items:
            if num_cps:
                while c_idx < num_cps and entry.date >= cp_dates[c_idx]:
                    if dirty:
                        last_snap = (
                            pad_balance.__copy__()
                            if not pad_balance.is_empty()
                            else _EMPTY_INVENTORY
                        )
                        dirty = False
                    pad_running_snaps[cp_dates[c_idx]][account_] = last_snap
                    c_idx += 1
            if posting is not None:
                pad_balance.add_position(posting)
                dirty = True
            elif has_suffix_pad and isinstance(entry, Pad):
                if entry.account == account_:
                    active_pad = entry
                    padded_lots = set()
            elif has_suffix_pad and isinstance(entry, Balance):
                check_amount = entry.amount
                balance_amount = pad_balance.get_currency_units(check_amount.currency)
                diff_amount = amount_mod.sub(balance_amount, check_amount)
                tolerance = balance_ops.get_balance_tolerance(entry, options_map)
                if abs(diff_amount.number) > tolerance:
                    if active_pad and (check_amount.currency not in padded_lots):
                        for position_ in pad_balance.get_positions():
                            if (
                                position_.units.currency == check_amount.currency
                                and position_.cost is not None
                            ):
                                pad_errors.append(
                                    pad_ops.PadError(
                                        entry.meta,
                                        (
                                            "Attempt to pad an entry with cost for "
                                            "balance: {}".format(pad_balance)
                                        ),
                                        active_pad,
                                    )
                                )
                        diff_position = position.Position.from_amounts(
                            amount_mod.Amount(
                                check_amount.number - balance_amount.number,
                                check_amount.currency,
                            )
                        )
                        narration = (
                            "(Padding inserted for Balance of {} for difference {})"
                        ).format(check_amount, diff_position)
                        new_entry = Transaction(
                            active_pad.meta.copy(),
                            active_pad.date,
                            flags.FLAG_PADDING,
                            None,
                            narration,
                            data.EMPTY_SET,
                            data.EMPTY_SET,
                            [
                                data.Posting(
                                    active_pad.account,
                                    diff_position.units,
                                    diff_position.cost,
                                    None,
                                    None,
                                    entry.meta,
                                ),
                                data.Posting(
                                    active_pad.source_account,
                                    (-diff_position).units,
                                    (-diff_position).cost,
                                    None,
                                    None,
                                    entry.meta,
                                ),
                            ],
                        )
                        pad_id = id(active_pad)
                        new_entries[pad_id].append(new_entry)
                        prev_max = pad_fulfill_dates.get(pad_id)
                        if prev_max is None or entry.date > prev_max:
                            pad_fulfill_dates[pad_id] = entry.date
                        pos, _ = pad_balance.add_position(diff_position)
                        dirty = True
                        if pos is not None and pos.is_negative_at_cost():
                            raise ValueError(
                                "Position held at cost goes negative: {}".format(pos)
                            )
                padded_lots.add(check_amount.currency)

        if num_cps:
            while c_idx < num_cps:
                if dirty:
                    last_snap = (
                        pad_balance.__copy__()
                        if not pad_balance.is_empty()
                        else _EMPTY_INVENTORY
                    )
                    dirty = False
                pad_running_snaps[cp_dates[c_idx]][account_] = last_snap
                c_idx += 1

    padded_entries = []
    straddling_info = []
    inserted_any = False
    for entry in suffix_entries:
        padded_entries.append(entry)
        if isinstance(entry, Pad):
            entry_list = new_entries[id(entry)]
            if entry_list:
                padded_entries.extend(entry_list)
                inserted_any = True
                max_bal_date = pad_fulfill_dates.get(id(entry))
                if max_bal_date is not None and max_bal_date > entry.date:
                    straddling_info.append((entry.date, entry.account, max_bal_date))
            else:
                pad_errors.append(pad_ops.PadError(entry.meta, "Unused Pad entry", entry))

    if inserted_any:
        padded_entries.sort(key=data.entry_sortkey)
    return padded_entries, pad_errors, {
        "straddling": tuple(straddling_info),
        "pad_running_snaps": pad_running_snaps,
    }


def _run_balance_chunk(entries, options_map, balances, open_close_map, children_map):
    """Run exact Beancount balance.check on chronological chunk, updating balances."""
    new_entries = []
    check_errors = []
    BalanceError = balance_ops.BalanceError

    for entry in entries:
        if isinstance(entry, Transaction):
            for posting in entry.postings:
                balances[posting.account].add_position(posting)
            new_entries.append(entry)
        elif isinstance(entry, Balance):
            expected_amount = entry.amount
            open_entry = None
            oc = open_close_map.get(entry.account)
            if oc is None:
                check_errors.append(
                    BalanceError(
                        entry.meta,
                        "Invalid reference to unknown account '{}'".format(
                            entry.account
                        ),
                        entry,
                    )
                )
            else:
                open_entry = oc[0]

            if (
                expected_amount is not None
                and open_entry
                and open_entry.currencies
                and expected_amount.currency not in open_entry.currencies
            ):
                check_errors.append(
                    BalanceError(
                        entry.meta,
                        "Invalid currency '{}' for Balance directive: ".format(
                            expected_amount.currency
                        ),
                        entry,
                    )
                )

            currency = expected_amount.currency
            total_number = _ZERO
            sub_accounts = children_map.get(entry.account)
            if sub_accounts is not None:
                for sub_acct in sub_accounts:
                    inv = balances.get(sub_acct)
                    if inv is not None:
                        total_number += inv.get_currency_units(currency).number
            else:
                inv = balances.get(entry.account)
                if inv is not None:
                    total_number += inv.get_currency_units(currency).number

            balance_amount = amount_mod.Amount(total_number, currency)
            diff_amount = amount_mod.sub(balance_amount, expected_amount)
            tolerance = balance_ops.get_balance_tolerance(entry, options_map)

            if abs(diff_amount.number) > tolerance:
                check_errors.append(
                    BalanceError(
                        entry.meta,
                        (
                            "Balance failed for '{}': expected {} != accumulated {} ({} {})"
                        ).format(
                            entry.account,
                            expected_amount,
                            balance_amount,
                            abs(diff_amount.number),
                            ("too much" if diff_amount.number > 0 else "too little"),
                        ),
                        entry,
                    )
                )
                entry = entry._replace(meta=entry.meta.copy(), diff_amount=diff_amount)
            new_entries.append(entry)
        else:
            new_entries.append(entry)

    return new_entries, check_errors


def _validate_active_accounts_chunk(entries, active_set, opened_accounts):
    """Run active-account scan on chunk; returns (error_pairs, updated active_set/opened)."""
    error_pairs = []
    for entry in entries:
        if isinstance(entry, Open):
            active_set.add(entry.account)
            opened_accounts.add(entry.account)
        elif isinstance(entry, Close):
            active_set.discard(entry.account)
        else:
            for acct in getters.get_entry_accounts(entry):
                if acct not in active_set:
                    if isinstance(entry, _ALLOW_AFTER_CLOSE) and acct in opened_accounts:
                        continue
                    error_pairs.append((acct, entry))
    return error_pairs


def _finalize_active_account_errors(error_pairs, all_opened_accounts):
    ValidationError = validation_ops.ValidationError
    errors = []
    for acct, entry in error_pairs:
        if acct in all_opened_accounts:
            message = "Invalid reference to inactive account '{}'".format(acct)
        else:
            message = "Invalid reference to unknown account '{}'".format(acct)
        errors.append(ValidationError(entry.meta, message, entry))
    return errors


def _validate_currency_constraints_chunk(entries, open_currencies_map):
    if not open_currencies_map:
        return []
    ValidationError = validation_ops.ValidationError
    errors = []
    for entry in entries:
        if not isinstance(entry, Transaction):
            continue
        for posting in entry.postings:
            valid_currencies = open_currencies_map.get(posting.account)
            if valid_currencies and posting.units.currency not in valid_currencies:
                errors.append(
                    ValidationError(
                        entry.meta,
                        "Invalid currency {} for account '{}'".format(
                            posting.units.currency, posting.account
                        ),
                        entry,
                    )
                )
    return errors


def _validate_duplicate_balances_chunk(entries, seen_balances):
    ValidationError = validation_ops.ValidationError
    errors = []
    for entry in entries:
        if not isinstance(entry, Balance):
            continue
        key = (entry.account, entry.amount.currency, entry.date)
        previous_entry = seen_balances.get(key)
        if previous_entry is not None:
            if entry.amount != previous_entry.amount:
                errors.append(
                    ValidationError(
                        entry.meta,
                        "Duplicate balance assertion with different amounts",
                        entry,
                    )
                )
        else:
            seen_balances[key] = entry
    return errors


def _extract_entry_summary_chunk(entries, pad_entries_lookup):
    """Extract flags, pad txns, accounts (open/close), commodities, tags, links, payees, narrations."""
    flagged = []
    padding_txns = []
    commodities = set()
    tags = set()
    links = set()
    payees = set()
    narrations = set()
    opens = {}
    closes = {}

    for entry in entries:
        if isinstance(entry, Pad):
            meta = entry.meta or {}
            filename = meta.get("filename")
            lineno = meta.get("lineno")
            if filename and lineno:
                normalized = os.path.normpath(filename)
                pad_entries_lookup[(normalized, lineno)] = entry
                pad_entries_lookup[(os.path.basename(normalized), lineno)] = entry
        if hasattr(entry, "flag") and entry.flag == "!":
            flagged.append(get_flag_metadata(entry))
        if isinstance(entry, Transaction):
            if entry.payee is not None:
                payees.add(f"{entry.payee}")
            if entry.narration.startswith("(Padding inserted"):
                padding_txns.append(entry)
            else:
                if entry.narration is not None:
                    narrations.add(f"{entry.narration}")
                if entry.tags:
                    tags.update(entry.tags)
                if entry.links:
                    links.update(entry.links)
            for posting in entry.postings:
                if posting.units is not None:
                    commodities.add(posting.units.currency)
                if hasattr(posting, "flag") and posting.flag == "!":
                    flagged.append(get_flag_metadata(posting))
        elif isinstance(entry, Open):
            opens[entry.account] = (
                entry.date.__str__(),
                entry.currencies if entry.currencies else [],
            )
        elif isinstance(entry, Close):
            closes[entry.account] = entry.date.__str__()

    pad_amounts = _compute_pad_amounts(padding_txns, pad_entries_lookup)
    return {
        "flags": flagged,
        "pad_amounts": pad_amounts,
        "commodities": commodities,
        "tags": tags,
        "links": links,
        "payees": payees,
        "narrations": narrations,
        "opens": opens,
        "closes": closes,
    }


def _compute_pad_amounts(padding_transactions, pad_entries):
    pad_amounts = defaultdict(lambda: defaultdict(dict))
    for entry in padding_transactions:
        filename, lineno = _pad_ref_from_meta(entry.meta or {})
        if not filename or not lineno:
            for posting in entry.postings:
                filename, lineno = _pad_ref_from_meta(posting.meta or {})
                if filename and lineno:
                    break
        if not filename or not lineno:
            continue
        filename = os.path.normpath(filename)
        pad_entry = pad_entries.get((filename, lineno))
        if not pad_entry:
            pad_entry = pad_entries.get((os.path.basename(filename), lineno))
        target_account = pad_entry.account if pad_entry else None
        totals = pad_amounts[filename][lineno]
        per_account_totals = defaultdict(dict) if not target_account else None
        for posting in entry.postings:
            if posting.units is None:
                continue
            currency = posting.units.currency
            number = posting.units.number
            if number is None:
                continue
            if target_account:
                if posting.account != target_account:
                    continue
                totals[currency] = totals.get(currency, _ZERO) + number
            else:
                account_totals = per_account_totals[posting.account]
                account_totals[currency] = account_totals.get(currency, _ZERO) + number

        if not target_account and per_account_totals:
            _, chosen_totals = max(per_account_totals.items(), key=_account_score)
            for currency, number in chosen_totals.items():
                totals[currency] = totals.get(currency, _ZERO) + number
    return {fn: {ln: dict(cmap) for ln, cmap in lmap.items()} for fn, lmap in pad_amounts.items()}


def _merge_pad_amounts(base_pads, extra_pads):
    if not extra_pads:
        return base_pads
    if not base_pads:
        return extra_pads
    merged = {
        fn: {ln: dict(cmap) for ln, cmap in lmap.items()}
        for fn, lmap in base_pads.items()
    }
    for fn, lmap in extra_pads.items():
        target_lmap = merged.setdefault(fn, {})
        for ln, cmap in lmap.items():
            target_cmap = target_lmap.setdefault(ln, {})
            for currency, number in cmap.items():
                target_cmap[currency] = target_cmap.get(currency, _ZERO) + number
    return merged


def _format_pad_output(pad_amounts):
    pad_output = {}
    for filename, line_map in pad_amounts.items():
        file_out = {}
        for lineno, currency_map in line_map.items():
            amounts = []
            for currency, number in currency_map.items():
                if number == 0:
                    continue
                amounts.append({"number": str(number), "currency": currency})
            if amounts:
                file_out[str(lineno)] = amounts
        if file_out:
            pad_output[filename] = file_out
    return pad_output


class _BookingCheckpoint:
    """Chronological snapshot of booking state right before boundary `date`."""

    __slots__ = ("date", "booking_balances", "booking_errors", "prefix_count")

    def __init__(self, date, booking_balances, booking_errors, prefix_count):
        self.date = date
        self.booking_balances = booking_balances
        self.booking_errors = booking_errors
        self.prefix_count = prefix_count


class _PostCheckpoint:
    """Chronological snapshot of post-plugin ops (pad/balance/validation/balances) before `date`."""

    __slots__ = (
        "date",
        "post_input_prefix_count",
        "stage_states",
        "final_balances",
        "own_cost_by_account",
        "total_cost_by_account",
        "formatted_accounts",
        "formatted_pads",
        "active_accounts",
        "opened_accounts",
        "active_error_pairs",
        "currency_errors",
        "dup_balance_seen",
        "dup_balance_errors",
        "txn_balance_errors",
        "summary",
        "pad_entries_lookup",
        "unfulfilled_pads",
        "final_prefix_entries_count",
    )

    def __init__(
        self,
        date,
        post_input_prefix_count,
        stage_states,
        final_balances,
        own_cost_by_account,
        total_cost_by_account,
        formatted_accounts,
        formatted_pads,
        active_accounts,
        opened_accounts,
        active_error_pairs,
        currency_errors,
        dup_balance_seen,
        dup_balance_errors,
        txn_balance_errors,
        summary,
        pad_entries_lookup,
        unfulfilled_pads,
        final_prefix_entries_count,
    ):
        self.date = date
        self.post_input_prefix_count = post_input_prefix_count
        self.stage_states = stage_states
        self.final_balances = final_balances
        self.own_cost_by_account = own_cost_by_account
        self.total_cost_by_account = total_cost_by_account
        self.formatted_accounts = formatted_accounts
        self.formatted_pads = formatted_pads
        self.active_accounts = active_accounts
        self.opened_accounts = opened_accounts
        self.active_error_pairs = active_error_pairs
        self.currency_errors = currency_errors
        self.dup_balance_seen = dup_balance_seen
        self.dup_balance_errors = dup_balance_errors
        self.txn_balance_errors = txn_balance_errors
        self.summary = summary
        self.pad_entries_lookup = pad_entries_lookup
        self.unfulfilled_pads = unfulfilled_pads
        self.final_prefix_entries_count = final_prefix_entries_count


class _PostResult:
    """Complete result & checkpoint set produced by Stage 3 (pad/balance/validation/balances)."""

    __slots__ = (
        "final_entries",
        "post_op_errors",
        "validation_errors",
        "static_validation_errors",
        "open_close_map",
        "open_currencies_map",
        "children_map",
        "all_known_accounts",
        "non_price_straddling_pads",
        "checkpoints",
        "checkpoint_dates",
        "accounts",
        "pad_output",
        "flags",
        "commodities",
        "tags",
        "links",
        "payees",
        "narrations",
        "post_options_fingerprint",
    )

    def __init__(self):
        self.final_entries = []
        self.post_op_errors = []
        self.validation_errors = []
        self.static_validation_errors = []
        self.open_close_map = {}
        self.open_currencies_map = {}
        self.children_map = {}
        self.all_known_accounts = frozenset()
        self.non_price_straddling_pads = ()
        self.checkpoints = []
        self.checkpoint_dates = []
        self.accounts = {}
        self.pad_output = {}
        self.flags = []
        self.commodities = set()
        self.tags = set()
        self.links = set()
        self.payees = set()
        self.narrations = set()
        self.post_options_fingerprint = None


def _decimal_equal_exact(a, b):
    """Compare Decimals preserving exponent/precision (e.g. Decimal('1.0') != Decimal('1.00'))."""
    if a is b:
        return True
    if type(a) is not type(b):
        return False
    if isinstance(a, Decimal):
        return a.as_tuple() == b.as_tuple()
    return a == b


def _amount_equal_exact(a, b):
    if a is b:
        return True
    if a is None or b is None:
        return a is b
    if a != b:
        return False
    return _decimal_equal_exact(a.number, b.number)


def _cost_equal_exact(a, b):
    if a is b:
        return True
    if a is None or b is None:
        return a is b
    if type(a) is not type(b) or a != b:
        return False
    if hasattr(a, "number_per"):
        # CostSpec
        return _decimal_equal_exact(a.number_per, b.number_per) and _decimal_equal_exact(
            a.number_total, b.number_total
        )
    if hasattr(a, "number"):
        # Cost
        return _decimal_equal_exact(a.number, b.number)
    return True


def _value_equal_exact(a, b):
    if a is b:
        return True
    ta = type(a)
    tb = type(b)
    if ta is not tb:
        # Treat _TrackedDict/dict and _TrackedList/list as equivalent container types.
        if not (
            (isinstance(a, dict) and isinstance(b, dict))
            or (isinstance(a, list) and isinstance(b, list))
        ):
            return False
    if isinstance(a, Decimal):
        return a.as_tuple() == b.as_tuple()
    if isinstance(a, amount_mod.Amount):
        return a == b and _decimal_equal_exact(a.number, b.number)
    if isinstance(a, dict):
        if len(a) != len(b):
            return False
        for k, va in a.items():
            if k not in b or not _value_equal_exact(va, b[k]):
                return False
        return True
    if isinstance(a, (tuple, list)):
        if len(a) != len(b):
            return False
        for va, vb in zip(a, b):
            if not _value_equal_exact(va, vb):
                return False
        return True
    if isinstance(a, (set, frozenset)):
        if a != b:
            return False
        if any(isinstance(x, (Decimal, amount_mod.Amount)) for x in a):
            return sorted(repr(x) for x in a) == sorted(repr(x) for x in b)
        return True
    return a == b


def _entry_equal_exact(a, b):
    """Compare two parsed Beancount entries while preserving Decimal scale/precision."""
    if a is b:
        return True
    if type(a) is not type(b):
        return False
    if a != b:
        return False
    if isinstance(a, Transaction):
        if not _value_equal_exact(a.meta, b.meta):
            return False
        for pa, pb in zip(a.postings, b.postings):
            if not _amount_equal_exact(pa.units, pb.units):
                return False
            if not _cost_equal_exact(pa.cost, pb.cost):
                return False
            if not _amount_equal_exact(pa.price, pb.price):
                return False
            if not _value_equal_exact(pa.meta, pb.meta):
                return False
        return True
    if isinstance(a, Balance):
        return (
            _amount_equal_exact(a.amount, b.amount)
            and _decimal_equal_exact(a.tolerance, b.tolerance)
            and _value_equal_exact(a.meta, b.meta)
        )
    if isinstance(a, Price):
        return _amount_equal_exact(a.amount, b.amount) and _value_equal_exact(
            a.meta, b.meta
        )
    if isinstance(a, Custom):
        return _value_equal_exact(a.values, b.values) and _value_equal_exact(
            a.meta, b.meta
        )
    return _value_equal_exact(a.meta, b.meta)


def _verify_document_files_with_snapshot(doc_entries, options_map):
    """Run verify_document_files_exist and return (errors, exists_snapshot)."""
    if not doc_entries:
        return [], ()
    _, doc_errors = documents_ops.verify_document_files_exist(doc_entries, options_map)
    missing_ids = {id(err.entry) for err in doc_errors}
    exists_snapshot = tuple(id(e) not in missing_ids for e in doc_entries)
    return doc_errors, exists_snapshot


class _LedgerState:
    """Cached state of the most recent evaluation for incremental reuse."""

    __slots__ = (
        "entry_file",
        "file_order",
        "file_versions",
        "file_records",
        "load_errors",
        "options_map",
        "plugins",
        "pipeline_mode",
        "has_pre_docs",
        "middle_plugins",
        "post_ops",
        "all_plugins_incremental",
        "booking_methods",
        "booked_non_price",
        "booking_errors",
        "booking_checkpoints",
        "booking_checkpoint_dates",
        "sorted_price_entries",
        "stage2_tracker",
        "tracked_prices",
        "tracked_price_dates",
        "tracked_merged_entries",
        "tracked_merged_dates",
        "always_clone_indices",
        "post_input_non_price",
        "post_result",
        "document_entries",
        "document_exists_snapshot",
        "booking_errors_count",
        "checkpoints",
        "checkpoint_dates",
        "final_entries",
        "final_errors",
        "final_options",
        "full_output_cache",
        "diag_output_cache",
        "txn_index",
    )

    def __init__(self):
        self.entry_file = None
        self.file_order = ()
        self.file_versions = ()
        self.file_records = {}
        self.load_errors = []
        self.options_map = None
        self.plugins = ()
        self.pipeline_mode = "fallback"
        self.has_pre_docs = False
        self.middle_plugins = ()
        self.post_ops = ()
        self.all_plugins_incremental = False
        self.booking_methods = None
        self.booked_non_price = []
        self.booking_errors = []
        self.booking_checkpoints = []
        self.booking_checkpoint_dates = []
        self.sorted_price_entries = []
        self.stage2_tracker = None
        self.tracked_prices = []
        self.tracked_price_dates = []
        self.tracked_merged_entries = []
        self.tracked_merged_dates = []
        self.always_clone_indices = ()
        self.post_input_non_price = []
        self.post_result = None
        self.document_entries = ()
        self.document_exists_snapshot = ()
        self.booking_errors_count = 0
        self.checkpoints = []
        self.checkpoint_dates = []
        self.final_entries = []
        self.final_errors = []
        self.final_options = None
        self.full_output_cache = {}  # payee_narration bool -> output dict
        self.diag_output_cache = None
        self.txn_index = None


class IncrementalLedgerEngine:
    """Checkpointed incremental Beancount evaluation engine."""

    _CHECKPOINT_STRIDE = 400
    _TAIL_CHECKPOINT_STRIDE = 50
    _TAIL_WINDOW = 400

    def __init__(self):
        self._state = None

    def clear(self):
        self._state = None

    def on_files_invalidated(self, _normalized_paths):
        # File version checks in _can_reuse_identical already detect invalidated
        # files; keep prev.full_output_cache / diag_output_cache intact so
        # _resume_price_or_comment_only can reuse them in O(1).
        return

    def _is_enabled(self):
        return (
            _incremental_parse_cache_wrapper is not None
            and beancount_parser.parse_file is _incremental_parse_cache_wrapper
        )

    def _resolve_files(self, entry_file):
        """Mirror loader._parse_recursive BFS traversal using cached file records."""
        source_stack = [(os.path.abspath(entry_file), True)]
        filenames_seen = set()
        file_order = []
        file_records = {}
        load_errors = []
        encrypted_found = False

        while source_stack:
            source, is_file = source_stack.pop(0)
            if not is_file:
                encrypted_found = True
                break
            if encryption.is_encrypted_file(source):
                encrypted_found = True
                break

            filename = os.path.normpath(source)
            if filename in filenames_seen:
                load_errors.append(
                    loader.LoadError(
                        data.new_metadata("<load>", 0),
                        'Duplicate filename parsed: "{}"'.format(filename),
                        None,
                    )
                )
                continue
            if not os.path.exists(filename):
                load_errors.append(
                    loader.LoadError(
                        data.new_metadata("<load>", 0),
                        'File "{}" does not exist'.format(filename),
                        None,
                    )
                )
                continue

            filenames_seen.add(filename)
            record = _get_or_parse_cached_record(filename, encoding=None)
            file_order.append(filename)
            file_records[filename] = record

            cwd = os.path.dirname(filename)
            include_expanded = []
            for include_filename in record.raw_includes:
                search_path = include_filename
                if not os.path.isabs(include_filename):
                    search_path = os.path.join(cwd, include_filename)
                matched = glob.glob(search_path, recursive=True)
                if matched:
                    include_expanded.extend(matched)
                else:
                    load_errors.append(
                        loader.LoadError(
                            data.new_metadata("<load>", 0),
                            'File glob "{}" does not match any files'.format(
                                include_filename
                            ),
                            None,
                        )
                    )
            for include_filename in include_expanded:
                if not os.path.isabs(include_filename):
                    include_filename = os.path.join(cwd, include_filename)
                source_stack.append((os.path.normpath(include_filename), True))

        return encrypted_found, tuple(file_order), file_records, load_errors

    def _aggregate_options(self, file_order, file_records):
        if not file_order:
            opts = options_mod.OPTIONS_DEFAULTS.copy()
            opts["include"] = []
            return opts
        top_opts = _clone_options_map(file_records[file_order[0]].raw_result[2])
        other_opts = [
            _clone_options_map(file_records[fn].raw_result[2])
            for fn in file_order[1:]
        ]
        top_opts["include"] = sorted(file_order)
        try:
            aggregated = loader.aggregate_options_map(top_opts, other_opts)
            return top_opts if aggregated is None else aggregated
        except TypeError:
            # Beancount v2 accepts a single src_options_map dict and mutates in-place.
            for omap in other_opts:
                aggregated = loader.aggregate_options_map(top_opts, omap)
                if aggregated is not None:
                    top_opts = aggregated
            return top_opts

    def _can_reuse_identical(self, prev, entry_file, file_order, file_versions, load_errors):
        if prev is None or prev.entry_file != entry_file:
            return False
        # Only reuse final cached outputs when there are no arbitrary user plugins
        # and no configured `documents` directories (external-state plugins must run).
        if prev.pipeline_mode != "builtin_only":
            return False
        if prev.file_order != file_order or prev.file_versions != file_versions:
            return False
        if len(prev.load_errors) != len(load_errors):
            return False
        for a, b in zip(prev.load_errors, load_errors):
            if a.message != b.message:
                return False
        if prev.document_entries:
            cur_doc_exists = tuple(
                os.path.exists(e.filename) for e in prev.document_entries
            )
            if cur_doc_exists != prev.document_exists_snapshot:
                return False
        return True

    def _compute_file_diff(self, prev, file_order, file_records):
        """Compare previous and current file records; return (can_incremental, dirty_date, price_only)."""
        if prev is None or prev.pipeline_mode not in ("builtin_only", "two_stage"):
            return False, None, False
        if prev.pipeline_mode == "builtin_only" and not prev.checkpoints:
            return False, None, False
        if prev.options_map and prev.options_map.get("documents"):
            return False, None, False
        # Preserve exact include order: entries with identical (date, type, lineno)
        # across files depend on stable-sort load order (e.g. FIFO lot booking).
        if prev.file_order != file_order:
            return False, None, False

        prev_records = prev.file_records
        changed_files = set()
        for fn in file_order:
            rec = file_records[fn]
            prev_rec = prev_records[fn]
            if prev_rec.version != rec.version:
                if prev_rec.options_fingerprint != rec.options_fingerprint:
                    return False, None, False
                changed_files.add(fn)

        if not changed_files:
            return True, None, True

        dirty_date = None
        any_non_price_changed = False
        for fn in changed_files:
            old_entries = prev_records[fn].non_price_entries
            new_entries = file_records[fn].non_price_entries
            # Trim matching prefix and suffix using Decimal-precision-aware comparison
            # (since Decimal('1.0') == Decimal('1.00') in Python, but Beancount derives
            # balancing tolerances from the Decimal exponent).
            lo = 0
            old_len = len(old_entries)
            new_len = len(new_entries)
            min_len = min(old_len, new_len)
            while lo < min_len and _entry_equal_exact(old_entries[lo], new_entries[lo]):
                lo += 1
            if lo == old_len and lo == new_len:
                continue
            hi_old = old_len - 1
            hi_new = new_len - 1
            while (
                hi_old >= lo
                and hi_new >= lo
                and _entry_equal_exact(old_entries[hi_old], new_entries[hi_new])
            ):
                hi_old -= 1
                hi_new -= 1

            for idx in range(lo, hi_old + 1):
                e = old_entries[idx]
                if isinstance(e, _STRUCTURAL_TYPES):
                    return False, None, False
                any_non_price_changed = True
                if dirty_date is None or e.date < dirty_date:
                    dirty_date = e.date
            for idx in range(lo, hi_new + 1):
                e = new_entries[idx]
                if isinstance(e, _STRUCTURAL_TYPES):
                    return False, None, False
                any_non_price_changed = True
                if dirty_date is None or e.date < dirty_date:
                    dirty_date = e.date

        if not any_non_price_changed:
            return True, None, True
        return True, dirty_date, False

    def _select_checkpoint_dates(self, sorted_entries):
        """Choose strict date-boundary checkpoint dates spaced across the ledger + tail."""
        n = len(sorted_entries)
        if n < 200:
            return []
        dates = []
        tail_start = max(0, n - self._TAIL_WINDOW)
        last_idx = 0
        for i in range(1, n):
            d_prev = sorted_entries[i - 1].date
            d_cur = sorted_entries[i].date
            if d_cur == d_prev:
                continue
            stride = (
                self._TAIL_CHECKPOINT_STRIDE
                if i >= tail_start
                else self._CHECKPOINT_STRIDE
            )
            if i - last_idx >= stride:
                dates.append(d_cur)
                last_idx = i
        return dates

    def _gather_all_parse_errors(self, file_order, file_records, load_errors):
        errors = list(load_errors)
        for fn in file_order:
            errs = file_records[fn].raw_result[1]
            if errs:
                errors.extend(errs)
        return errors

    def _gather_sorted_prices(self, file_order, file_records):
        prices = []
        for fn in file_order:
            pe = file_records[fn].price_entries
            if pe:
                prices.extend(pe)
        prices.sort(key=data.entry_sortkey)
        return prices

    def _build_booking_full(self, file_order, file_records, options_map):
        """Stage 1 full build: book all non-Price entries and capture booking checkpoints."""
        raw_non_price = []
        for fn in file_order:
            for e in file_records[fn].non_price_entries:
                raw_non_price.append(_clone_parsed_entry(e))
        raw_non_price.sort(key=data.entry_sortkey)

        booking_methods = defaultdict(lambda: options_map["booking_method"])
        for entry in raw_non_price:
            if isinstance(entry, Open) and entry.booking:
                booking_methods[entry.account] = entry.booking

        cp_dates = self._select_checkpoint_dates(raw_non_price)
        num_cps = len(cp_dates)
        chunks = []
        chunk_start = 0
        cp_idx = 0
        for i, entry in enumerate(raw_non_price):
            while cp_idx < num_cps and entry.date >= cp_dates[cp_idx]:
                chunks.append((cp_dates[cp_idx], raw_non_price[chunk_start:i]))
                chunk_start = i
                cp_idx += 1
        chunks.append((None, raw_non_price[chunk_start:]))

        booking_snap = {}
        booked_entries = []
        booking_errors_all = []
        booking_checkpoints = []
        for boundary_date, chunk in chunks:
            if chunk:
                cow_book = _CowInventoryMap(booking_snap)
                booked_chunk, chunk_errs, cow_book = _book_chunk(
                    chunk, options_map, booking_methods, cow_book
                )
                booked_entries.extend(booked_chunk)
                booking_errors_all.extend(chunk_errs)
                if isinstance(cow_book, _CowInventoryMap):
                    booking_snap = cow_book.commit_snapshot()
                else:
                    booking_snap = {
                        k: v.__copy__()
                        for k, v in cow_book.items()
                        if v is not None and not v.is_empty()
                    }
            if boundary_date is not None:
                booking_checkpoints.append(
                    _BookingCheckpoint(
                        date=boundary_date,
                        booking_balances=booking_snap,
                        booking_errors=list(booking_errors_all),
                        prefix_count=len(booked_entries),
                    )
                )

        booking_cp_dates = [cp.date for cp in booking_checkpoints]
        return (
            booked_entries,
            booking_errors_all,
            booking_methods,
            booking_checkpoints,
            booking_cp_dates,
        )

    def _resume_booking(self, prev, dirty_date, file_order, file_records, options_map):
        """Stage 1 incremental resume: re-book only non-Price suffix >= booking checkpoint."""
        if not prev.booking_checkpoints:
            return self._build_booking_full(file_order, file_records, options_map)

        b_idx = bisect.bisect_right(prev.booking_checkpoint_dates, dirty_date) - 1
        if b_idx < 0:
            return self._build_booking_full(file_order, file_records, options_map)

        bcp = prev.booking_checkpoints[b_idx]
        bcp_date = bcp.date

        suffix_raw = []
        for fn in file_order:
            rec = file_records[fn]
            if rec.max_non_price_date is None or rec.max_non_price_date < bcp_date:
                continue
            for e in rec.non_price_entries:
                if e.date >= bcp_date:
                    suffix_raw.append(_clone_parsed_entry(e))
        suffix_raw.sort(key=data.entry_sortkey)

        prefix_booked = prev.booked_non_price[: bcp.prefix_count]
        base_errors = list(bcp.booking_errors)

        if len(suffix_raw) > 150:
            suffix_cp_dates = []
            tail_start = max(0, len(suffix_raw) - self._TAIL_WINDOW)
            last_i = 0
            for i in range(1, len(suffix_raw)):
                if suffix_raw[i].date == suffix_raw[i - 1].date:
                    continue
                stride = (
                    self._TAIL_CHECKPOINT_STRIDE
                    if i >= tail_start
                    else self._CHECKPOINT_STRIDE
                )
                if i - last_i >= stride:
                    suffix_cp_dates.append(suffix_raw[i].date)
                    last_i = i
        else:
            suffix_cp_dates = []

        if not suffix_cp_dates:
            cow_book = _CowInventoryMap(bcp.booking_balances)
            suffix_booked, suffix_errs, _ = _book_chunk(
                suffix_raw, options_map, prev.booking_methods, cow_book
            )
            booked_entries = prefix_booked + suffix_booked
            booking_errors = base_errors + suffix_errs
            kept_cps = prev.booking_checkpoints[: b_idx + 1]
            kept_dates = prev.booking_checkpoint_dates[: b_idx + 1]
            return (
                booked_entries,
                booking_errors,
                prev.booking_methods,
                kept_cps,
                kept_dates,
            )

        num_cps = len(suffix_cp_dates)
        chunks = []
        chunk_start = 0
        c_idx = 0
        for i, e in enumerate(suffix_raw):
            while c_idx < num_cps and e.date >= suffix_cp_dates[c_idx]:
                chunks.append((suffix_cp_dates[c_idx], suffix_raw[chunk_start:i]))
                chunk_start = i
                c_idx += 1
        chunks.append((None, suffix_raw[chunk_start:]))

        booking_snap = bcp.booking_balances
        suffix_booked = []
        booking_errors = base_errors
        new_cps = []
        base_prefix_len = len(prefix_booked)
        for boundary_date, chunk in chunks:
            if chunk:
                cow_book = _CowInventoryMap(booking_snap)
                booked_chunk, chunk_errs, cow_book = _book_chunk(
                    chunk, options_map, prev.booking_methods, cow_book
                )
                suffix_booked.extend(booked_chunk)
                booking_errors.extend(chunk_errs)
                if isinstance(cow_book, _CowInventoryMap):
                    booking_snap = cow_book.commit_snapshot()
                else:
                    booking_snap = {
                        k: v.__copy__()
                        for k, v in cow_book.items()
                        if v is not None and not v.is_empty()
                    }
            if boundary_date is not None:
                new_cps.append(
                    _BookingCheckpoint(
                        date=boundary_date,
                        booking_balances=booking_snap,
                        booking_errors=list(booking_errors),
                        prefix_count=base_prefix_len + len(suffix_booked),
                    )
                )

        booked_entries = prefix_booked + suffix_booked
        all_cps = prev.booking_checkpoints[: b_idx + 1] + new_cps
        all_dates = [cp.date for cp in all_cps]
        return (
            booked_entries,
            booking_errors,
            prev.booking_methods,
            all_cps,
            all_dates,
        )

    def _build_post_full(self, post_input_non_price, options_map, post_ops):
        """Stage 3 full build: run builtin pad/balance + validation + incremental balances."""
        cp_dates = self._select_checkpoint_dates(post_input_non_price)
        num_cps = len(cp_dates)

        # Record prefix index in post_input_non_price for each checkpoint date.
        post_input_prefix_counts = {}
        c_idx = 0
        for i, e in enumerate(post_input_non_price):
            while c_idx < num_cps and e.date >= cp_dates[c_idx]:
                post_input_prefix_counts[cp_dates[c_idx]] = i
                c_idx += 1
        while c_idx < num_cps:
            post_input_prefix_counts[cp_dates[c_idx]] = len(post_input_non_price)
            c_idx += 1

        entries = post_input_non_price
        post_op_errors = []
        cp_stage_states = {d: {} for d in cp_dates}
        straddling_pads_all = []
        final_post_balances = None
        cp_final_balances = {d: None for d in cp_dates}

        for step_idx, (plugin_name, _plugin_config) in enumerate(post_ops):
            if plugin_name == "beancount.ops.pad":
                pre_pad_snap = {}
                pre_pad_cow = _CowInventoryMap(pre_pad_snap)
                c_idx = 0
                for e in entries:
                    while c_idx < num_cps and e.date >= cp_dates[c_idx]:
                        if pre_pad_cow._owned:
                            pre_pad_snap = pre_pad_cow.commit_snapshot()
                            pre_pad_cow = _CowInventoryMap(pre_pad_snap)
                        cp_stage_states[cp_dates[c_idx]][step_idx] = {
                            "pre_pad_balances": pre_pad_snap,
                        }
                        c_idx += 1
                    if isinstance(e, Transaction):
                        for p in e.postings:
                            pre_pad_cow[p.account].add_position(p)
                if pre_pad_cow._owned:
                    pre_pad_snap = pre_pad_cow.commit_snapshot()
                while c_idx < num_cps:
                    cp_stage_states[cp_dates[c_idx]][step_idx] = {
                        "pre_pad_balances": pre_pad_snap,
                    }
                    c_idx += 1

                padded_entries, pad_errs, pad_meta = _run_pad_full(
                    entries, options_map, cp_dates=cp_dates
                )
                straddling_pads_all.extend(pad_meta.get("straddling", ()))
                pad_running_snaps = pad_meta.get("pad_running_snaps") or {}

                pad_errs_by_date = []
                for pe in pad_errs:
                    d_err = (
                        pe.entry.date
                        if getattr(pe, "entry", None) is not None
                        else datetime.date.min
                    )
                    pad_errs_by_date.append((d_err, pe))

                active_pad_by_acct = {}
                c_idx = 0
                for e in padded_entries:
                    while c_idx < num_cps and e.date >= cp_dates[c_idx]:
                        d_cp = cp_dates[c_idx]
                        st = cp_stage_states[d_cp][step_idx]
                        st["pad_errors"] = [
                            pe for d_err, pe in pad_errs_by_date if d_err < d_cp
                        ]
                        st["pad_running_balances"] = pad_running_snaps.get(d_cp, {})
                        st["active_pads"] = {
                            acct: (pdate, frozenset(lots))
                            for acct, (pdate, lots) in active_pad_by_acct.items()
                        }
                        c_idx += 1
                    if isinstance(e, Pad):
                        active_pad_by_acct[e.account] = (e.date, set())
                    elif isinstance(e, Balance):
                        for ancestor in _account_ancestors(e.account):
                            ap = active_pad_by_acct.get(ancestor)
                            if ap is not None:
                                ap[1].add(e.amount.currency)
                while c_idx < num_cps:
                    d_cp = cp_dates[c_idx]
                    st = cp_stage_states[d_cp][step_idx]
                    st["pad_errors"] = [
                        pe for d_err, pe in pad_errs_by_date if d_err < d_cp
                    ]
                    st["pad_running_balances"] = pad_running_snaps.get(d_cp, {})
                    st["active_pads"] = {
                        acct: (pdate, frozenset(lots))
                        for acct, (pdate, lots) in active_pad_by_acct.items()
                    }
                    c_idx += 1

                entries = padded_entries
                post_op_errors.extend(pad_errs)

            elif plugin_name == "beancount.ops.balance":
                open_close_map = getters.get_account_open_close(entries)
                all_accounts = set(open_close_map.keys())
                for e in entries:
                    if isinstance(e, Transaction):
                        for p in e.postings:
                            all_accounts.add(p.account)
                    elif isinstance(e, Balance):
                        all_accounts.add(e.account)
                children_map = _build_children_map(all_accounts)

                bal_snap = {}
                new_entries_all = []
                bal_errors_all = []
                c_idx = 0
                chunk_start = 0
                for i, e in enumerate(entries):
                    while c_idx < num_cps and e.date >= cp_dates[c_idx]:
                        sub = entries[chunk_start:i]
                        if sub:
                            bal_cow = _CowInventoryMap(bal_snap)
                            sub_out, sub_errs = _run_balance_chunk(
                                sub, options_map, bal_cow, open_close_map, children_map
                            )
                            new_entries_all.extend(sub_out)
                            bal_errors_all.extend(sub_errs)
                            bal_snap = bal_cow.commit_snapshot()
                        cp_stage_states[cp_dates[c_idx]][step_idx] = {
                            "balances": bal_snap,
                            "errors": list(bal_errors_all),
                        }
                        cp_final_balances[cp_dates[c_idx]] = bal_snap
                        chunk_start = i
                        c_idx += 1
                tail_sub = entries[chunk_start:]
                if tail_sub:
                    bal_cow = _CowInventoryMap(bal_snap)
                    sub_out, sub_errs = _run_balance_chunk(
                        tail_sub, options_map, bal_cow, open_close_map, children_map
                    )
                    new_entries_all.extend(sub_out)
                    bal_errors_all.extend(sub_errs)
                    bal_snap = bal_cow.commit_snapshot()
                while c_idx < num_cps:
                    cp_stage_states[cp_dates[c_idx]][step_idx] = {
                        "balances": bal_snap,
                        "errors": list(bal_errors_all),
                    }
                    cp_final_balances[cp_dates[c_idx]] = bal_snap
                    c_idx += 1
                entries = new_entries_all
                post_op_errors.extend(bal_errors_all)
                final_post_balances = bal_snap

        if final_post_balances is None:
            final_snap = {}
            final_cow = _CowInventoryMap(final_snap)
            c_idx = 0
            for e in entries:
                while c_idx < num_cps and e.date >= cp_dates[c_idx]:
                    if final_cow._owned:
                        final_snap = final_cow.commit_snapshot()
                        final_cow = _CowInventoryMap(final_snap)
                    cp_final_balances[cp_dates[c_idx]] = final_snap
                    c_idx += 1
                if isinstance(e, Transaction):
                    for p in e.postings:
                        final_cow[p.account].add_position(p)
            if final_cow._owned:
                final_snap = final_cow.commit_snapshot()
            while c_idx < num_cps:
                cp_final_balances[cp_dates[c_idx]] = final_snap
                c_idx += 1
            final_post_balances = final_snap

        # Validation + summary extraction with per-checkpoint snapshots.
        open_close_map = getters.get_account_open_close(entries)
        open_currencies_map = {
            e.account: tuple(e.currencies)
            for e in entries
            if isinstance(e, Open) and e.currencies
        }
        all_known_accounts = set(open_close_map.keys()) | set(final_post_balances.keys())
        children_map = _build_children_map(all_known_accounts)

        open_close_entries = [e for e in entries if isinstance(e, (Open, Close))]
        commodity_entries = [e for e in entries if isinstance(e, Commodity)]
        document_entries = [e for e in entries if isinstance(e, Document)]
        static_val_errors = []
        static_val_errors.extend(
            validation_ops.validate_open_close(open_close_entries, options_map)
        )
        static_val_errors.extend(
            validation_ops.validate_duplicate_commodities(commodity_entries, options_map)
        )
        static_val_errors.extend(
            validation_ops.validate_documents_paths(document_entries, options_map)
        )

        active_set = set()
        opened_accounts = set()
        active_error_pairs_all = []
        currency_errors_all = []
        dup_balance_seen = {}
        dup_balance_errors_all = []
        txn_balance_errors_all = []

        pad_entries_lookup = {}
        flags_all = []
        pad_amounts_all = {}
        dirty_pad_files_since_cp = set()
        commodities_all = set()
        tags_all = set()
        links_all = set()
        payees_all = set()
        narrations_all = set()
        opens_all = {}
        closes_all = {}

        checkpoints = []
        c_idx = 0
        chunk_start = 0

        def _process_val_and_summary(sub):
            nonlocal pad_amounts_all
            active_error_pairs_all.extend(
                _validate_active_accounts_chunk(sub, active_set, opened_accounts)
            )
            currency_errors_all.extend(
                _validate_currency_constraints_chunk(sub, open_currencies_map)
            )
            dup_balance_errors_all.extend(
                _validate_duplicate_balances_chunk(sub, dup_balance_seen)
            )
            txn_balance_errors_all.extend(
                validation_ops.validate_check_transaction_balances(sub, options_map)
            )
            s = _extract_entry_summary_chunk(sub, pad_entries_lookup)
            flags_all.extend(s["flags"])
            if s["pad_amounts"]:
                pad_amounts_all = _merge_pad_amounts(pad_amounts_all, s["pad_amounts"])
                dirty_pad_files_since_cp.update(s["pad_amounts"].keys())
            commodities_all.update(s["commodities"])
            tags_all.update(s["tags"])
            links_all.update(s["links"])
            payees_all.update(s["payees"])
            narrations_all.update(s["narrations"])
            opens_all.update(s["opens"])
            closes_all.update(s["closes"])

        prev_cp_f_bals = {}
        prev_cp_own_cost = {}
        prev_cp_total_cost = {}
        prev_cp_fmt_accounts = {}
        prev_cp_opens = {}
        prev_cp_closes = {}
        prev_cp_pad_files = {}

        def _format_single_account(open_info, close_str, own_inv, tot_inv):
            open_date, currencies = open_info
            return {
                "open": open_date,
                "currencies": currencies,
                "close": close_str,
                "balance": (
                    [pos.units.to_string() for pos in own_inv.get_positions()]
                    if own_inv is not None and not own_inv.is_empty()
                    else []
                ),
                "balance_incl_subaccounts": (
                    [pos.units.to_string() for pos in tot_inv.get_positions()]
                    if tot_inv is not None and not tot_inv.is_empty()
                    else []
                ),
            }

        def _make_cp(d_cp, prefix_count):
            nonlocal prev_cp_f_bals, prev_cp_own_cost, prev_cp_total_cost
            nonlocal prev_cp_fmt_accounts, prev_cp_opens, prev_cp_closes, prev_cp_pad_files
            f_bals = cp_final_balances[d_cp]

            own_cost_cp = dict(prev_cp_own_cost)
            changed_own = set()
            for acct, inv in f_bals.items():
                if inv is not prev_cp_f_bals.get(acct):
                    changed_own.add(acct)
                    if inv is not None and not inv.is_empty():
                        own_cost_cp[acct] = inv.reduce(convert.get_cost)
                    else:
                        own_cost_cp.pop(acct, None)
            for acct in prev_cp_f_bals:
                if acct not in f_bals:
                    changed_own.add(acct)
                    own_cost_cp.pop(acct, None)

            total_cost_cp = dict(prev_cp_total_cost)
            dirty_ancestors = set()
            for acct in changed_own:
                for anc in _account_ancestors(acct):
                    dirty_ancestors.add(anc)
            for anc in dirty_ancestors:
                agg = Inventory()
                for sub_acct in children_map.get(anc, (anc,)):
                    sub_cost = own_cost_cp.get(sub_acct)
                    if sub_cost is not None and not sub_cost.is_empty():
                        agg.add_inventory(sub_cost)
                if not agg.is_empty():
                    total_cost_cp[anc] = agg
                else:
                    total_cost_cp.pop(anc, None)

            fmt_accounts_cp = dict(prev_cp_fmt_accounts)
            dirty_fmt = set(dirty_ancestors)
            for acct, oi in opens_all.items():
                if prev_cp_opens.get(acct) != oi:
                    dirty_fmt.add(acct)
            for acct, cs in closes_all.items():
                if prev_cp_closes.get(acct) != cs:
                    dirty_fmt.add(acct)
            for acct in dirty_fmt:
                oi = opens_all.get(acct)
                if oi is not None:
                    fmt_accounts_cp[acct] = _format_single_account(
                        oi,
                        closes_all.get(acct, ""),
                        own_cost_cp.get(acct),
                        total_cost_cp.get(acct),
                    )

            fmt_pads_cp = dict(prev_cp_pad_files)
            for fn in dirty_pad_files_since_cp:
                line_map = pad_amounts_all.get(fn)
                if not line_map:
                    fmt_pads_cp.pop(fn, None)
                    continue
                file_out = {}
                for lineno, currency_map in line_map.items():
                    amounts = [
                        {"number": str(number), "currency": currency}
                        for currency, number in currency_map.items()
                        if number != 0
                    ]
                    if amounts:
                        file_out[str(lineno)] = amounts
                if file_out:
                    fmt_pads_cp[fn] = file_out
                else:
                    fmt_pads_cp.pop(fn, None)
            dirty_pad_files_since_cp.clear()

            prev_cp_f_bals = f_bals
            prev_cp_own_cost = own_cost_cp
            prev_cp_total_cost = total_cost_cp
            prev_cp_fmt_accounts = fmt_accounts_cp
            prev_cp_opens = dict(opens_all)
            prev_cp_closes = dict(closes_all)
            prev_cp_pad_files = fmt_pads_cp

            unfulfilled_pads = {}
            for st_val in cp_stage_states[d_cp].values():
                if isinstance(st_val, dict) and "active_pads" in st_val:
                    for acct, (pdate, lots) in st_val["active_pads"].items():
                        prev_ap = unfulfilled_pads.get(acct)
                        if prev_ap is None or pdate < prev_ap[0]:
                            unfulfilled_pads[acct] = (pdate, lots)
            return _PostCheckpoint(
                date=d_cp,
                post_input_prefix_count=post_input_prefix_counts[d_cp],
                stage_states=cp_stage_states[d_cp],
                final_balances=f_bals,
                own_cost_by_account=own_cost_cp,
                total_cost_by_account=total_cost_cp,
                formatted_accounts=fmt_accounts_cp,
                formatted_pads=fmt_pads_cp,
                active_accounts=frozenset(active_set),
                opened_accounts=frozenset(opened_accounts),
                active_error_pairs=list(active_error_pairs_all),
                currency_errors=list(currency_errors_all),
                dup_balance_seen=dict(dup_balance_seen),
                dup_balance_errors=list(dup_balance_errors_all),
                txn_balance_errors=list(txn_balance_errors_all),
                summary={
                    "flags": list(flags_all),
                    "pad_amounts": {
                        fn: {ln: dict(cm) for ln, cm in lm.items()}
                        for fn, lm in pad_amounts_all.items()
                    },
                    "commodities": frozenset(commodities_all),
                    "tags": frozenset(tags_all),
                    "links": frozenset(links_all),
                    "payees": frozenset(payees_all),
                    "narrations": frozenset(narrations_all),
                    "opens": dict(opens_all),
                    "closes": dict(closes_all),
                },
                pad_entries_lookup=dict(pad_entries_lookup),
                unfulfilled_pads=unfulfilled_pads,
                final_prefix_entries_count=prefix_count,
            )

        for i, e in enumerate(entries):
            while c_idx < num_cps and e.date >= cp_dates[c_idx]:
                sub = entries[chunk_start:i]
                if sub:
                    _process_val_and_summary(sub)
                checkpoints.append(_make_cp(cp_dates[c_idx], i))
                chunk_start = i
                c_idx += 1
        tail_sub = entries[chunk_start:]
        if tail_sub:
            _process_val_and_summary(tail_sub)
        while c_idx < num_cps:
            checkpoints.append(_make_cp(cp_dates[c_idx], len(entries)))
            c_idx += 1

        active_errors = _finalize_active_account_errors(
            active_error_pairs_all, opened_accounts
        )
        validation_errors = (
            static_val_errors
            + active_errors
            + currency_errors_all
            + dup_balance_errors_all
            + txn_balance_errors_all
        )

        own_cost, total_cost = _compute_cost_balances_from_inventories(final_post_balances)
        accounts = {}
        for acct_name, oi in opens_all.items():
            accounts[acct_name] = _format_single_account(
                oi,
                closes_all.get(acct_name, ""),
                own_cost.get(acct_name),
                total_cost.get(acct_name),
            )
        pad_output = _format_pad_output(pad_amounts_all)

        res = _PostResult()
        res.final_entries = entries
        res.post_op_errors = post_op_errors
        res.validation_errors = validation_errors
        res.static_validation_errors = static_val_errors
        res.open_close_map = open_close_map
        res.open_currencies_map = open_currencies_map
        res.children_map = children_map
        res.all_known_accounts = frozenset(all_known_accounts)
        res.non_price_straddling_pads = tuple(straddling_pads_all)
        res.checkpoints = checkpoints
        res.checkpoint_dates = [cp.date for cp in checkpoints]
        res.accounts = accounts
        res.pad_output = pad_output
        res.flags = flags_all
        res.commodities = commodities_all
        res.tags = tags_all
        res.links = links_all
        res.payees = payees_all
        res.narrations = narrations_all
        res.post_options_fingerprint = _compute_options_fingerprint(options_map)
        return res

    def _build_full(self, entry_file, file_order, file_records, load_errors):
        options_map = self._aggregate_options(file_order, file_records)
        plugins = tuple(_get_effective_plugins(options_map))
        pipeline_mode, has_pre_docs, middle_plugins, post_ops = _split_plugin_pipeline(
            plugins, options_map
        )

        if pipeline_mode == "fallback":
            return self._build_with_unknown_plugins(
                entry_file, file_order, file_records, load_errors, options_map, plugins
            )

        parse_errors = self._gather_all_parse_errors(file_order, file_records, load_errors)

        # Stage 1: Booking with date-boundary checkpoints.
        (
            booked_non_price,
            booking_errors,
            booking_methods,
            booking_checkpoints,
            booking_cp_dates,
        ) = self._build_booking_full(file_order, file_records, options_map)

        verified_doc_entries = ()
        verified_doc_exists_snapshot = ()
        pre_doc_errors = []
        if has_pre_docs:
            verified_doc_entries = tuple(
                e for e in booked_non_price if isinstance(e, Document)
            )
            pre_doc_errors, verified_doc_exists_snapshot = (
                _verify_document_files_with_snapshot(verified_doc_entries, options_map)
            )

        # Stage 2: Native execution of arbitrary user/auto plugins (two_stage only).
        sorted_price_entries = []
        stage2_tracker = None
        tracked_prices = []
        tracked_price_dates = []
        tracked_merged_entries = []
        tracked_merged_dates = []
        always_clone_indices = ()
        middle_plugin_errors = []
        post_options_map = options_map
        if pipeline_mode == "two_stage":
            sorted_price_entries = self._gather_sorted_prices(file_order, file_records)
            stage2_tracker = _MutationTracker()
            if sorted_price_entries:
                tracked_prices = [
                    _wrap_tracked_entry(e, stage2_tracker)[0]
                    for e in sorted_price_entries
                ]
                tracked_price_dates = [e.date for e in tracked_prices]
            (
                tracked_merged_entries,
                tracked_merged_dates,
                always_clone_indices,
            ) = _build_tracked_merged(
                booked_non_price, tracked_prices, stage2_tracker
            )
            (
                post_plugin_entries,
                middle_plugin_errors,
                post_options_map,
            ) = _run_stage2_tracked(
                tracked_merged_entries,
                always_clone_indices,
                options_map,
                middle_plugins,
                stage2_tracker,
            )
            post_input_non_price = [
                e for e in post_plugin_entries if type(e) is not Price
            ]
        else:
            post_input_non_price = booked_non_price

        # Stage 3: Post builtin ops (pad/balance) + validation + incremental balances.
        post_res = self._build_post_full(post_input_non_price, post_options_map, post_ops)

        all_errors = (
            parse_errors
            + booking_errors
            + pre_doc_errors
            + middle_plugin_errors
            + post_res.post_op_errors
            + post_res.validation_errors
        )

        state = _LedgerState()
        state.entry_file = entry_file
        state.file_order = file_order
        state.file_versions = tuple(file_records[fn].version for fn in file_order)
        state.file_records = file_records
        state.load_errors = load_errors
        state.options_map = options_map
        state.plugins = plugins
        state.pipeline_mode = pipeline_mode
        state.has_pre_docs = has_pre_docs
        state.middle_plugins = middle_plugins
        state.post_ops = post_ops
        state.all_plugins_incremental = pipeline_mode == "builtin_only"
        state.booking_methods = booking_methods
        state.booked_non_price = booked_non_price
        state.booking_errors = booking_errors
        state.booking_checkpoints = booking_checkpoints
        state.booking_checkpoint_dates = booking_cp_dates
        state.sorted_price_entries = sorted_price_entries
        state.stage2_tracker = stage2_tracker
        state.tracked_prices = tracked_prices
        state.tracked_price_dates = tracked_price_dates
        state.tracked_merged_entries = tracked_merged_entries
        state.tracked_merged_dates = tracked_merged_dates
        state.always_clone_indices = always_clone_indices
        state.post_input_non_price = post_input_non_price
        state.post_result = post_res
        state.document_entries = verified_doc_entries
        state.document_exists_snapshot = verified_doc_exists_snapshot
        state.booking_errors_count = len(booking_errors)
        state.checkpoints = post_res.checkpoints
        state.checkpoint_dates = post_res.checkpoint_dates
        state.final_entries = post_res.final_entries
        state.final_errors = all_errors
        state.final_options = post_options_map

        self._populate_outputs_prebuilt(
            state,
            entry_file,
            file_order,
            file_records,
            all_errors,
            post_res.flags,
            post_res.pad_output,
            post_res.accounts,
            post_res.commodities,
            post_res.tags,
            post_res.links,
            post_res.payees,
            post_res.narrations,
        )
        self._state = state
        return state

    def _build_with_unknown_plugins(
        self, entry_file, file_order, file_records, load_errors, options_map, plugins
    ):
        """Fallback path for ledgers with custom unknown plugins: uses cached parses + fast balances."""
        parse_errors = self._gather_all_parse_errors(file_order, file_records, load_errors)
        raw_entries = []
        for fn in file_order:
            for e in file_records[fn].raw_result[0]:
                raw_entries.append(_clone_parsed_entry(e))
        raw_entries.sort(key=data.entry_sortkey)

        entries, booking_errors = booking.book(raw_entries, options_map)
        parse_errors.extend(booking_errors)

        saved_pythonpath = list(sys.path)
        try:
            if "pythonpath" in options_map:
                sys.path[0:0] = options_map["pythonpath"]
            entries, errors = loader.run_transformations(
                entries, parse_errors, options_map, None
            )
        finally:
            sys.path[:] = saved_pythonpath

        valid_errors = validation_ops.validate(entries, options_map, None, None)
        errors.extend(valid_errors)

        state = _LedgerState()
        state.entry_file = entry_file
        state.file_order = file_order
        state.file_versions = tuple(file_records[fn].version for fn in file_order)
        state.file_records = file_records
        state.load_errors = load_errors
        state.options_map = options_map
        state.plugins = plugins
        state.all_plugins_incremental = False
        state.final_entries = entries
        state.final_errors = errors
        state.final_options = options_map

        pad_lookup = {}
        summary = _extract_entry_summary_chunk(entries, pad_lookup)
        inventories = _accumulate_inventories_from_entries(entries)
        own_cost, total_cost = _compute_cost_balances_from_inventories(inventories)
        self._populate_outputs(
            state,
            entry_file,
            file_order,
            file_records,
            errors,
            summary["flags"],
            summary["pad_amounts"],
            summary["opens"],
            summary["closes"],
            own_cost,
            total_cost,
            summary["commodities"],
            summary["tags"],
            summary["links"],
            summary["payees"],
            summary["narrations"],
        )
        self._state = state
        return state

    def _resume_price_or_comment_only(
        self, prev, entry_file, file_order, file_records, load_errors
    ):
        """Ultra-fast path for builtin_only ledgers when only Price or comments changed."""
        parse_errors = self._gather_all_parse_errors(file_order, file_records, load_errors)
        prev_parse_errors = self._gather_all_parse_errors(
            prev.file_order, prev.file_records, prev.load_errors
        )
        doc_errors = None
        new_doc_snapshot = prev.document_exists_snapshot
        doc_changed = False
        if prev.document_entries:
            doc_errors, new_doc_snapshot = _verify_document_files_with_snapshot(
                prev.document_entries, prev.options_map
            )
            doc_changed = new_doc_snapshot != prev.document_exists_snapshot

        if (
            not doc_changed
            and len(parse_errors) == len(prev_parse_errors)
            and all(
                a.message == b.message and a.source == b.source
                for a, b in zip(parse_errors, prev_parse_errors)
            )
        ):
            prev.file_order = file_order
            prev.file_versions = tuple(file_records[fn].version for fn in file_order)
            prev.file_records = file_records
            prev.load_errors = load_errors
            return prev

        prev_parse_len = len(prev_parse_errors)
        booking_end = prev_parse_len + prev.booking_errors_count
        retained_booking_errors = prev.final_errors[prev_parse_len:booking_end]
        after_booking = prev.final_errors[booking_end:]
        if doc_changed:
            retained_after = [
                err
                for err in after_booking
                if not isinstance(err, documents_ops.DocumentError)
            ]
            refreshed_doc_errors = doc_errors or []
        else:
            retained_after = after_booking
            refreshed_doc_errors = []

        all_errors = (
            parse_errors
            + retained_booking_errors
            + refreshed_doc_errors
            + retained_after
        )
        error_list = self._format_error_list(
            all_errors, prev.final_entries, file_order, file_records, entry_file
        )
        prev.file_order = file_order
        prev.file_versions = tuple(file_records[fn].version for fn in file_order)
        prev.file_records = file_records
        prev.load_errors = load_errors
        prev.document_exists_snapshot = new_doc_snapshot
        prev.final_errors = all_errors
        if prev.diag_output_cache is not None:
            prev.diag_output_cache = {
                **prev.diag_output_cache,
                "errors": error_list,
            }
        for pn_key, full_out in list(prev.full_output_cache.items()):
            prev.full_output_cache[pn_key] = {
                **full_out,
                "errors": error_list,
            }
        return prev

    def _select_safe_post_checkpoint(self, prev_post, dirty_date, post_input_non_price):
        """Find the latest post-stage checkpoint <= dirty_date with zero Pad straddling."""
        cp_dates = prev_post.checkpoint_dates
        if not cp_dates:
            return -1, None
        idx = bisect.bisect_right(cp_dates, dirty_date) - 1
        while idx >= 0:
            cp = prev_post.checkpoints[idx]
            cp_date = cp.date

            # Verify prefix boundary aligns with post_input_non_price.
            pcount = cp.post_input_prefix_count
            if pcount > len(post_input_non_price):
                idx -= 1
                continue
            if pcount > 0 and post_input_non_price[pcount - 1].date >= cp_date:
                idx -= 1
                continue
            if pcount < len(post_input_non_price) and post_input_non_price[pcount].date < cp_date:
                idx -= 1
                continue

            # Check 1: Did any Pad < cp_date get fulfilled by a Balance >= dirty_date previously?
            straddle_pad_date = None
            for pad_date, _pad_acct, max_bal_date in prev_post.non_price_straddling_pads:
                if pad_date < cp_date and max_bal_date >= dirty_date:
                    if straddle_pad_date is None or pad_date < straddle_pad_date:
                        straddle_pad_date = pad_date

            if straddle_pad_date is not None:
                idx = bisect.bisect_right(cp_dates, straddle_pad_date) - 1
                continue

            # Check 2: Does any Balance >= cp_date in the NEW post_input match an unfulfilled
            # active Pad < cp_date (before any newer Pad >= cp_date overrides that account)?
            if cp.unfulfilled_pads:
                first_new_pad = {}
                suffix_balances = []
                for e in post_input_non_price[pcount:]:
                    if isinstance(e, Pad):
                        if e.account in cp.unfulfilled_pads:
                            prev_d = first_new_pad.get(e.account)
                            if prev_d is None or e.date < prev_d:
                                first_new_pad[e.account] = e.date
                    elif isinstance(e, Balance):
                        suffix_balances.append(e)

                earliest_conflict_pad = None
                for e in suffix_balances:
                    cur = e.amount.currency
                    for ancestor in _account_ancestors(e.account):
                        ap = cp.unfulfilled_pads.get(ancestor)
                        if ap is None:
                            continue
                        override_date = first_new_pad.get(ancestor)
                        if override_date is not None and e.date > override_date:
                            continue
                        pdate, padded_lots = ap
                        if cur not in padded_lots:
                            if (
                                earliest_conflict_pad is None
                                or pdate < earliest_conflict_pad
                            ):
                                earliest_conflict_pad = pdate
                if earliest_conflict_pad is not None:
                    idx = bisect.bisect_right(cp_dates, earliest_conflict_pad) - 1
                    continue

            return idx, cp

        return -1, None

    def _resume_post_stage(
        self, prev_post, post_input_non_price, dirty_date, options_map, post_ops
    ):
        """Stage 3 incremental resume for both builtin_only and two_stage pipelines."""
        cp_idx, cp = self._select_safe_post_checkpoint(
            prev_post, dirty_date, post_input_non_price
        )
        if cp is None:
            return self._build_post_full(post_input_non_price, options_map, post_ops)

        cp_date = cp.date
        suffix_in = post_input_non_price[cp.post_input_prefix_count :]

        if len(suffix_in) > 150:
            suffix_cp_dates = [
                d for d in self._select_checkpoint_dates(suffix_in) if d > cp_date
            ]
            if suffix_cp_dates:
                return self._resume_post_with_suffix_checkpoints(
                    prev_post,
                    cp_idx,
                    cp,
                    suffix_in,
                    suffix_cp_dates,
                    options_map,
                    post_ops,
                )

        suffix_entries = suffix_in
        post_op_errors = []
        suffix_straddling_pads = []
        cow_final_balances = None
        open_close_map = prev_post.open_close_map
        children_map = prev_post.children_map
        all_known_accounts = prev_post.all_known_accounts

        for step_idx, (plugin_name, _plugin_config) in enumerate(post_ops):
            if plugin_name == "beancount.ops.pad":
                st = cp.stage_states[step_idx]
                pad_errors = list(st["pad_errors"])
                if suffix_entries:
                    suffix_entries, suffix_pad_errs, pad_meta = _run_pad_suffix(
                        suffix_entries,
                        options_map,
                        st["pre_pad_balances"],
                        st.get("pad_running_balances"),
                        all_known_accounts,
                        known_children_map=children_map,
                    )
                    suffix_straddling_pads.extend(pad_meta.get("straddling", ()))
                    pad_errors.extend(suffix_pad_errs)
                post_op_errors.extend(pad_errors)

            elif plugin_name == "beancount.ops.balance":
                st = cp.stage_states[step_idx]
                bal_errors = list(st["errors"])
                suffix_new_accounts = set()
                for e in suffix_entries:
                    if isinstance(e, Transaction):
                        for p in e.postings:
                            if p.account not in all_known_accounts:
                                suffix_new_accounts.add(p.account)
                    elif isinstance(e, (Balance, Open)):
                        if e.account not in all_known_accounts:
                            suffix_new_accounts.add(e.account)
                if suffix_new_accounts:
                    all_known_accounts = all_known_accounts | frozenset(suffix_new_accounts)
                    children_map = _build_children_map(all_known_accounts)

                cow_final_balances = _CowInventoryMap(st["balances"])
                if suffix_entries:
                    suffix_entries, sub_bal_errs = _run_balance_chunk(
                        suffix_entries,
                        options_map,
                        cow_final_balances,
                        open_close_map,
                        children_map,
                    )
                    bal_errors.extend(sub_bal_errs)
                post_op_errors.extend(bal_errors)

        if cow_final_balances is None:
            cow_final_balances = _CowInventoryMap(cp.final_balances)
            for e in suffix_entries:
                if isinstance(e, Transaction):
                    for p in e.postings:
                        cow_final_balances[p.account].add_position(p)

        active_set = set(cp.active_accounts)
        opened_accounts = set(cp.opened_accounts)
        suffix_active_pairs = _validate_active_accounts_chunk(
            suffix_entries, active_set, opened_accounts
        )
        all_active_pairs = cp.active_error_pairs + suffix_active_pairs
        active_errors = _finalize_active_account_errors(all_active_pairs, opened_accounts)

        currency_errors = list(cp.currency_errors) + _validate_currency_constraints_chunk(
            suffix_entries, prev_post.open_currencies_map
        )
        dup_seen = dict(cp.dup_balance_seen)
        dup_balance_errors = list(cp.dup_balance_errors) + _validate_duplicate_balances_chunk(
            suffix_entries, dup_seen
        )
        txn_balance_errors = list(
            cp.txn_balance_errors
        ) + validation_ops.validate_check_transaction_balances(suffix_entries, options_map)

        validation_errors = (
            prev_post.static_validation_errors
            + active_errors
            + currency_errors
            + dup_balance_errors
            + txn_balance_errors
        )

        pad_lookup = dict(cp.pad_entries_lookup)
        suffix_summary = _extract_entry_summary_chunk(suffix_entries, pad_lookup)
        cp_sum = cp.summary
        flags_all = cp_sum["flags"] + suffix_summary["flags"]
        pad_amounts_all = _merge_pad_amounts(
            cp_sum["pad_amounts"], suffix_summary["pad_amounts"]
        )
        commodities_all = cp_sum["commodities"] | suffix_summary["commodities"]
        tags_all = cp_sum["tags"] | suffix_summary["tags"]
        links_all = cp_sum["links"] | suffix_summary["links"]
        payees_all = cp_sum["payees"] | suffix_summary["payees"]
        narrations_all = cp_sum["narrations"] | suffix_summary["narrations"]
        opens_all = dict(cp_sum["opens"])
        opens_all.update(suffix_summary["opens"])
        closes_all = dict(cp_sum["closes"])
        closes_all.update(suffix_summary["closes"])

        own_cost = dict(cp.own_cost_by_account)
        dirty_ancestors = set()
        for acct_name in cow_final_balances._owned:
            inv = cow_final_balances[acct_name]
            if inv is not None and not inv.is_empty():
                own_cost[acct_name] = inv.reduce(convert.get_cost)
            else:
                own_cost.pop(acct_name, None)
            for anc in _account_ancestors(acct_name):
                dirty_ancestors.add(anc)

        total_cost = dict(cp.total_cost_by_account)
        for anc in dirty_ancestors:
            agg = Inventory()
            for sub_acct in children_map.get(anc, (anc,)):
                sub_cost = own_cost.get(sub_acct)
                if sub_cost is not None and not sub_cost.is_empty():
                    agg.add_inventory(sub_cost)
            if not agg.is_empty():
                total_cost[anc] = agg
            else:
                total_cost.pop(anc, None)

        accounts = dict(cp.formatted_accounts)
        dirty_fmt_accts = set(dirty_ancestors)
        dirty_fmt_accts.update(suffix_summary["opens"].keys())
        dirty_fmt_accts.update(suffix_summary["closes"].keys())
        for acct_name in dirty_fmt_accts:
            open_info = opens_all.get(acct_name)
            if open_info is None:
                continue
            open_date, currencies = open_info
            own_inv = own_cost.get(acct_name)
            tot_inv = total_cost.get(acct_name)
            accounts[acct_name] = {
                "open": open_date,
                "currencies": currencies,
                "close": closes_all.get(acct_name, ""),
                "balance": (
                    [pos.units.to_string() for pos in own_inv.get_positions()]
                    if own_inv is not None and not own_inv.is_empty()
                    else []
                ),
                "balance_incl_subaccounts": (
                    [pos.units.to_string() for pos in tot_inv.get_positions()]
                    if tot_inv is not None and not tot_inv.is_empty()
                    else []
                ),
            }

        pad_output = dict(cp.formatted_pads)
        if suffix_summary["pad_amounts"]:
            for fn in suffix_summary["pad_amounts"]:
                line_map = pad_amounts_all.get(fn)
                if not line_map:
                    pad_output.pop(fn, None)
                    continue
                file_out = {}
                for lineno, currency_map in line_map.items():
                    amounts = [
                        {"number": str(number), "currency": currency}
                        for currency, number in currency_map.items()
                        if number != 0
                    ]
                    if amounts:
                        file_out[str(lineno)] = amounts
                if file_out:
                    pad_output[fn] = file_out
                else:
                    pad_output.pop(fn, None)

        prefix_entries = prev_post.final_entries[: cp.final_prefix_entries_count]
        final_entries = prefix_entries + suffix_entries

        res = _PostResult()
        res.final_entries = final_entries
        res.post_op_errors = post_op_errors
        res.validation_errors = validation_errors
        res.static_validation_errors = prev_post.static_validation_errors
        res.open_close_map = open_close_map
        res.open_currencies_map = prev_post.open_currencies_map
        res.children_map = children_map
        res.all_known_accounts = all_known_accounts
        res.non_price_straddling_pads = tuple(
            item for item in prev_post.non_price_straddling_pads if item[0] < cp_date
        ) + tuple(suffix_straddling_pads)
        res.checkpoints = prev_post.checkpoints[: cp_idx + 1]
        res.checkpoint_dates = prev_post.checkpoint_dates[: cp_idx + 1]
        res.accounts = accounts
        res.pad_output = pad_output
        res.flags = flags_all
        res.commodities = commodities_all
        res.tags = tags_all
        res.links = links_all
        res.payees = payees_all
        res.narrations = narrations_all
        res.post_options_fingerprint = prev_post.post_options_fingerprint
        return res

    def _resume_builtin_only(
        self, prev, dirty_date, entry_file, file_order, file_records, load_errors
    ):
        """Incremental resume for builtin_only ledgers (Stage 1 booking + Stage 3 post)."""
        options_map = prev.options_map
        parse_errors = self._gather_all_parse_errors(file_order, file_records, load_errors)

        (
            booked_non_price,
            booking_errors,
            booking_methods,
            booking_checkpoints,
            booking_cp_dates,
        ) = self._resume_booking(prev, dirty_date, file_order, file_records, options_map)

        verified_doc_entries = prev.document_entries
        verified_doc_exists_snapshot = prev.document_exists_snapshot
        pre_doc_errors = []
        if prev.has_pre_docs and verified_doc_entries:
            pre_doc_errors, verified_doc_exists_snapshot = (
                _verify_document_files_with_snapshot(verified_doc_entries, options_map)
            )

        post_res = self._resume_post_stage(
            prev.post_result, booked_non_price, dirty_date, options_map, prev.post_ops
        )

        all_errors = (
            parse_errors
            + booking_errors
            + pre_doc_errors
            + post_res.post_op_errors
            + post_res.validation_errors
        )

        state = _LedgerState()
        state.entry_file = entry_file
        state.file_order = file_order
        state.file_versions = tuple(file_records[fn].version for fn in file_order)
        state.file_records = file_records
        state.load_errors = load_errors
        state.options_map = options_map
        state.plugins = prev.plugins
        state.pipeline_mode = "builtin_only"
        state.has_pre_docs = prev.has_pre_docs
        state.middle_plugins = ()
        state.post_ops = prev.post_ops
        state.all_plugins_incremental = True
        state.booking_methods = booking_methods
        state.booked_non_price = booked_non_price
        state.booking_errors = booking_errors
        state.booking_checkpoints = booking_checkpoints
        state.booking_checkpoint_dates = booking_cp_dates
        state.post_input_non_price = booked_non_price
        state.post_result = post_res
        state.document_entries = verified_doc_entries
        state.document_exists_snapshot = verified_doc_exists_snapshot
        state.booking_errors_count = len(booking_errors)
        state.checkpoints = post_res.checkpoints
        state.checkpoint_dates = post_res.checkpoint_dates
        state.final_entries = post_res.final_entries
        state.final_errors = all_errors
        state.final_options = options_map

        self._populate_outputs_prebuilt(
            state,
            entry_file,
            file_order,
            file_records,
            all_errors,
            post_res.flags,
            post_res.pad_output,
            post_res.accounts,
            post_res.commodities,
            post_res.tags,
            post_res.links,
            post_res.payees,
            post_res.narrations,
        )
        self._state = state
        return state

    def _resume_two_stage(
        self, prev, dirty_date, price_only, entry_file, file_order, file_records, load_errors
    ):
        """Generic two-stage incremental resume for ledgers with arbitrary user plugins:
        Stage 1 (checkpointed booking) -> Stage 2 (native user plugins) -> Stage 3 (diff + checkpointed post ops).
        """
        options_map = prev.options_map
        parse_errors = self._gather_all_parse_errors(file_order, file_records, load_errors)

        # Stage 1: Reuse or incrementally resume booking.
        booking_cut_date = None
        booking_prefix_count = None
        if price_only:
            booked_non_price = prev.booked_non_price
            booking_errors = prev.booking_errors
            booking_methods = prev.booking_methods
            booking_checkpoints = prev.booking_checkpoints
            booking_cp_dates = prev.booking_checkpoint_dates
        else:
            if prev.booking_checkpoints:
                b_idx = bisect.bisect_right(prev.booking_checkpoint_dates, dirty_date) - 1
                if b_idx >= 0:
                    bcp = prev.booking_checkpoints[b_idx]
                    booking_cut_date = bcp.date
                    booking_prefix_count = bcp.prefix_count
            (
                booked_non_price,
                booking_errors,
                booking_methods,
                booking_checkpoints,
                booking_cp_dates,
            ) = self._resume_booking(
                prev, dirty_date, file_order, file_records, options_map
            )

        # Refresh sorted_price_entries only if any file with Price entries changed.
        prices_changed = any(
            prev.file_records[fn].version != file_records[fn].version
            and (prev.file_records[fn].price_entries or file_records[fn].price_entries)
            for fn in file_order
        )
        stage2_tracker = prev.stage2_tracker
        if stage2_tracker is None:
            stage2_tracker = _MutationTracker()

        if prices_changed:
            sorted_price_entries = self._gather_sorted_prices(file_order, file_records)
            tracked_prices = [
                _wrap_tracked_entry(e, stage2_tracker)[0]
                for e in sorted_price_entries
            ]
            tracked_price_dates = [e.date for e in tracked_prices]
        else:
            sorted_price_entries = prev.sorted_price_entries
            tracked_prices = prev.tracked_prices
            tracked_price_dates = prev.tracked_price_dates

        verified_doc_entries = prev.document_entries
        verified_doc_exists_snapshot = prev.document_exists_snapshot
        pre_doc_errors = []
        if prev.has_pre_docs and verified_doc_entries:
            pre_doc_errors, verified_doc_exists_snapshot = (
                _verify_document_files_with_snapshot(verified_doc_entries, options_map)
            )

        # Stage 2: Maintain tracked merged entries incrementally and run native user plugins
        # with zero-clone write tracking + automatic rollback on any in-place mutation.
        if (
            prev.stage2_tracker is not None
            and not prices_changed
            and price_only
        ):
            tracked_merged_entries = prev.tracked_merged_entries
            tracked_merged_dates = prev.tracked_merged_dates
            always_clone_indices = prev.always_clone_indices
        elif (
            prev.stage2_tracker is not None
            and not prices_changed
            and booking_cut_date is not None
            and booking_prefix_count is not None
        ):
            merged_cut = bisect.bisect_left(prev.tracked_merged_dates, booking_cut_date)
            price_cut = bisect.bisect_left(tracked_price_dates, booking_cut_date)
            suffix_merged = []
            suffix_any_ac = False
            for e in booked_non_price[booking_prefix_count:]:
                wrapped, ac = _wrap_tracked_entry(e, stage2_tracker)
                suffix_merged.append(wrapped)
                if ac:
                    suffix_any_ac = True
            if price_cut < len(tracked_prices):
                suffix_prices = tracked_prices[price_cut:]
                suffix_merged.extend(suffix_prices)
                if not suffix_any_ac and any(
                    _entry_needs_always_clone(p) for p in suffix_prices
                ):
                    suffix_any_ac = True
            suffix_merged.sort(key=data.entry_sortkey)
            tracked_merged_entries = (
                prev.tracked_merged_entries[:merged_cut] + suffix_merged
            )
            tracked_merged_dates = prev.tracked_merged_dates[:merged_cut] + [
                e.date for e in suffix_merged
            ]
            if prev.always_clone_indices or suffix_any_ac:
                kept_ac = [
                    idx for idx in prev.always_clone_indices if idx < merged_cut
                ]
                if suffix_any_ac:
                    for offset, e in enumerate(suffix_merged):
                        if _entry_needs_always_clone(e):
                            kept_ac.append(merged_cut + offset)
                always_clone_indices = tuple(kept_ac)
            else:
                always_clone_indices = ()
        else:
            (
                tracked_merged_entries,
                tracked_merged_dates,
                always_clone_indices,
            ) = _build_tracked_merged(
                booked_non_price, tracked_prices, stage2_tracker
            )

        (
            post_plugin_entries,
            middle_plugin_errors,
            post_options_map,
        ) = _run_stage2_tracked(
            tracked_merged_entries,
            always_clone_indices,
            options_map,
            prev.middle_plugins,
            stage2_tracker,
        )
        post_input_non_price = [
            e for e in post_plugin_entries if type(e) is not Price
        ]

        # Stage 3: Diff post-plugin output against previous run and resume post checkpoints!
        post_opts_fp = _compute_options_fingerprint(post_options_map)
        if post_opts_fp != prev.post_result.post_options_fingerprint:
            post_res = self._build_post_full(
                post_input_non_price, post_options_map, prev.post_ops
            )
        else:
            changed, structural_changed, post_dirty_date = _diff_entry_lists_exact(
                prev.post_input_non_price, post_input_non_price
            )
            if not changed:
                post_res = prev.post_result
            elif structural_changed:
                post_res = self._build_post_full(
                    post_input_non_price, post_options_map, prev.post_ops
                )
            else:
                post_res = self._resume_post_stage(
                    prev.post_result,
                    post_input_non_price,
                    post_dirty_date,
                    post_options_map,
                    prev.post_ops,
                )

        all_errors = (
            parse_errors
            + booking_errors
            + pre_doc_errors
            + middle_plugin_errors
            + post_res.post_op_errors
            + post_res.validation_errors
        )

        state = _LedgerState()
        state.entry_file = entry_file
        state.file_order = file_order
        state.file_versions = tuple(file_records[fn].version for fn in file_order)
        state.file_records = file_records
        state.load_errors = load_errors
        state.options_map = options_map
        state.plugins = prev.plugins
        state.pipeline_mode = "two_stage"
        state.has_pre_docs = prev.has_pre_docs
        state.middle_plugins = prev.middle_plugins
        state.post_ops = prev.post_ops
        state.all_plugins_incremental = False
        state.booking_methods = booking_methods
        state.booked_non_price = booked_non_price
        state.booking_errors = booking_errors
        state.booking_checkpoints = booking_checkpoints
        state.booking_checkpoint_dates = booking_cp_dates
        state.sorted_price_entries = sorted_price_entries
        state.stage2_tracker = stage2_tracker
        state.tracked_prices = tracked_prices
        state.tracked_price_dates = tracked_price_dates
        state.tracked_merged_entries = tracked_merged_entries
        state.tracked_merged_dates = tracked_merged_dates
        state.always_clone_indices = always_clone_indices
        state.post_input_non_price = post_input_non_price
        state.post_result = post_res
        state.document_entries = verified_doc_entries
        state.document_exists_snapshot = verified_doc_exists_snapshot
        state.booking_errors_count = len(booking_errors)
        state.checkpoints = post_res.checkpoints
        state.checkpoint_dates = post_res.checkpoint_dates
        state.final_entries = post_res.final_entries
        state.final_errors = all_errors
        state.final_options = post_options_map

        self._populate_outputs_prebuilt(
            state,
            entry_file,
            file_order,
            file_records,
            all_errors,
            post_res.flags,
            post_res.pad_output,
            post_res.accounts,
            post_res.commodities,
            post_res.tags,
            post_res.links,
            post_res.payees,
            post_res.narrations,
        )
        self._state = state
        return state

    def _resume_post_with_suffix_checkpoints(
        self,
        prev_post,
        cp_idx,
        cp,
        suffix_in,
        suffix_cp_dates,
        options_map,
        post_ops,
    ):
        """Resume Stage 3 from `cp` while building fresh post checkpoints across `suffix_cp_dates`."""
        cp_date = cp.date
        num_cps = len(suffix_cp_dates)
        base_input_prefix = cp.post_input_prefix_count

        suffix_input_prefix_counts = {}
        c_idx = 0
        for i, e in enumerate(suffix_in):
            while c_idx < num_cps and e.date >= suffix_cp_dates[c_idx]:
                suffix_input_prefix_counts[suffix_cp_dates[c_idx]] = base_input_prefix + i
                c_idx += 1
        while c_idx < num_cps:
            suffix_input_prefix_counts[suffix_cp_dates[c_idx]] = base_input_prefix + len(suffix_in)
            c_idx += 1

        suffix_entries = suffix_in
        post_op_errors = []
        suffix_straddling_pads = []
        cp_stage_states = {d: {} for d in suffix_cp_dates}
        cp_final_balances = {d: None for d in suffix_cp_dates}
        final_post_snap = None
        open_close_map = prev_post.open_close_map
        children_map = prev_post.children_map
        all_known_accounts = prev_post.all_known_accounts

        for step_idx, (plugin_name, _plugin_config) in enumerate(post_ops):
            if plugin_name == "beancount.ops.pad":
                st = cp.stage_states[step_idx]
                pre_pad_snap = st["pre_pad_balances"]
                pre_pad_cow = _CowInventoryMap(pre_pad_snap)
                c_idx = 0
                for e in suffix_entries:
                    while c_idx < num_cps and e.date >= suffix_cp_dates[c_idx]:
                        if pre_pad_cow._owned:
                            pre_pad_snap = pre_pad_cow.commit_snapshot()
                            pre_pad_cow = _CowInventoryMap(pre_pad_snap)
                        cp_stage_states[suffix_cp_dates[c_idx]][step_idx] = {
                            "pre_pad_balances": pre_pad_snap,
                        }
                        c_idx += 1
                    if isinstance(e, Transaction):
                        for p in e.postings:
                            pre_pad_cow[p.account].add_position(p)
                if pre_pad_cow._owned:
                    pre_pad_snap = pre_pad_cow.commit_snapshot()
                while c_idx < num_cps:
                    cp_stage_states[suffix_cp_dates[c_idx]][step_idx] = {
                        "pre_pad_balances": pre_pad_snap,
                    }
                    c_idx += 1

                padded_suffix, suffix_pad_errs, pad_meta = _run_pad_suffix(
                    suffix_entries,
                    options_map,
                    st["pre_pad_balances"],
                    st.get("pad_running_balances"),
                    all_known_accounts,
                    known_children_map=children_map,
                    cp_dates=suffix_cp_dates,
                )
                suffix_straddling_pads.extend(pad_meta.get("straddling", ()))
                pad_running_snaps = pad_meta.get("pad_running_snaps") or {}
                pad_errors = list(st["pad_errors"]) + suffix_pad_errs

                suffix_pad_errs_by_date = [
                    (
                        pe.entry.date
                        if getattr(pe, "entry", None) is not None
                        else datetime.date.min,
                        pe,
                    )
                    for pe in suffix_pad_errs
                ]
                active_pad_by_acct = {
                    acct: (pdate, set(lots))
                    for acct, (pdate, lots) in st.get("active_pads", {}).items()
                }
                c_idx = 0
                for e in padded_suffix:
                    while c_idx < num_cps and e.date >= suffix_cp_dates[c_idx]:
                        d_cp = suffix_cp_dates[c_idx]
                        st_d = cp_stage_states[d_cp][step_idx]
                        st_d["pad_errors"] = list(st["pad_errors"]) + [
                            pe for d_err, pe in suffix_pad_errs_by_date if d_err < d_cp
                        ]
                        st_d["pad_running_balances"] = pad_running_snaps.get(d_cp, {})
                        st_d["active_pads"] = {
                            acct: (pdate, frozenset(lots))
                            for acct, (pdate, lots) in active_pad_by_acct.items()
                        }
                        c_idx += 1
                    if isinstance(e, Pad):
                        active_pad_by_acct[e.account] = (e.date, set())
                    elif isinstance(e, Balance):
                        for ancestor in _account_ancestors(e.account):
                            ap = active_pad_by_acct.get(ancestor)
                            if ap is not None:
                                ap[1].add(e.amount.currency)
                while c_idx < num_cps:
                    d_cp = suffix_cp_dates[c_idx]
                    st_d = cp_stage_states[d_cp][step_idx]
                    st_d["pad_errors"] = list(st["pad_errors"]) + [
                        pe for d_err, pe in suffix_pad_errs_by_date if d_err < d_cp
                    ]
                    st_d["pad_running_balances"] = pad_running_snaps.get(d_cp, {})
                    st_d["active_pads"] = {
                        acct: (pdate, frozenset(lots))
                        for acct, (pdate, lots) in active_pad_by_acct.items()
                    }
                    c_idx += 1
                suffix_entries = padded_suffix
                post_op_errors.extend(pad_errors)

            elif plugin_name == "beancount.ops.balance":
                st = cp.stage_states[step_idx]
                bal_errors = list(st["errors"])
                suffix_new_accounts = set()
                for e in suffix_entries:
                    if isinstance(e, Transaction):
                        for p in e.postings:
                            if p.account not in all_known_accounts:
                                suffix_new_accounts.add(p.account)
                    elif isinstance(e, (Balance, Open)):
                        if e.account not in all_known_accounts:
                            suffix_new_accounts.add(e.account)
                if suffix_new_accounts:
                    all_known_accounts = all_known_accounts | frozenset(suffix_new_accounts)
                    children_map = _build_children_map(all_known_accounts)

                bal_snap = st["balances"]
                new_entries_all = []
                c_idx = 0
                chunk_start = 0
                for i, e in enumerate(suffix_entries):
                    while c_idx < num_cps and e.date >= suffix_cp_dates[c_idx]:
                        sub = suffix_entries[chunk_start:i]
                        if sub:
                            bal_cow = _CowInventoryMap(bal_snap)
                            sub_out, sub_errs = _run_balance_chunk(
                                sub, options_map, bal_cow, open_close_map, children_map
                            )
                            new_entries_all.extend(sub_out)
                            bal_errors.extend(sub_errs)
                            bal_snap = bal_cow.commit_snapshot()
                        d_cp = suffix_cp_dates[c_idx]
                        cp_stage_states[d_cp][step_idx] = {
                            "balances": bal_snap,
                            "errors": list(bal_errors),
                        }
                        cp_final_balances[d_cp] = bal_snap
                        chunk_start = i
                        c_idx += 1
                tail_sub = suffix_entries[chunk_start:]
                if tail_sub:
                    bal_cow = _CowInventoryMap(bal_snap)
                    sub_out, sub_errs = _run_balance_chunk(
                        tail_sub, options_map, bal_cow, open_close_map, children_map
                    )
                    new_entries_all.extend(sub_out)
                    bal_errors.extend(sub_errs)
                    bal_snap = bal_cow.commit_snapshot()
                while c_idx < num_cps:
                    d_cp = suffix_cp_dates[c_idx]
                    cp_stage_states[d_cp][step_idx] = {
                        "balances": bal_snap,
                        "errors": list(bal_errors),
                    }
                    cp_final_balances[d_cp] = bal_snap
                    c_idx += 1
                suffix_entries = new_entries_all
                post_op_errors.extend(bal_errors)
                final_post_snap = bal_snap

        if final_post_snap is None:
            final_snap = cp.final_balances
            final_cow = _CowInventoryMap(final_snap)
            c_idx = 0
            for e in suffix_entries:
                while c_idx < num_cps and e.date >= suffix_cp_dates[c_idx]:
                    if final_cow._owned:
                        final_snap = final_cow.commit_snapshot()
                        final_cow = _CowInventoryMap(final_snap)
                    cp_final_balances[suffix_cp_dates[c_idx]] = final_snap
                    c_idx += 1
                if isinstance(e, Transaction):
                    for p in e.postings:
                        final_cow[p.account].add_position(p)
            if final_cow._owned:
                final_snap = final_cow.commit_snapshot()
            while c_idx < num_cps:
                cp_final_balances[suffix_cp_dates[c_idx]] = final_snap
                c_idx += 1
            final_post_snap = final_snap

        active_set = set(cp.active_accounts)
        opened_accounts = set(cp.opened_accounts)
        active_error_pairs_all = list(cp.active_error_pairs)
        currency_errors_all = list(cp.currency_errors)
        dup_balance_seen = dict(cp.dup_balance_seen)
        dup_balance_errors_all = list(cp.dup_balance_errors)
        txn_balance_errors_all = list(cp.txn_balance_errors)

        cp_sum = cp.summary
        pad_entries_lookup = dict(cp.pad_entries_lookup)
        flags_all = list(cp_sum["flags"])
        pad_amounts_all = {
            fn: {ln: dict(cm) for ln, cm in lm.items()}
            for fn, lm in cp_sum["pad_amounts"].items()
        }
        dirty_pad_files_since_cp = set()
        commodities_all = set(cp_sum["commodities"])
        tags_all = set(cp_sum["tags"])
        links_all = set(cp_sum["links"])
        payees_all = set(cp_sum["payees"])
        narrations_all = set(cp_sum["narrations"])
        opens_all = dict(cp_sum["opens"])
        closes_all = dict(cp_sum["closes"])

        prev_cp_f_bals = cp.final_balances
        prev_cp_own_cost = cp.own_cost_by_account
        prev_cp_total_cost = cp.total_cost_by_account
        prev_cp_fmt_accounts = cp.formatted_accounts
        prev_cp_opens = dict(opens_all)
        prev_cp_closes = dict(closes_all)
        prev_cp_pad_files = cp.formatted_pads

        def _fmt_acct(open_info, close_str, own_inv, tot_inv):
            open_date, currencies = open_info
            return {
                "open": open_date,
                "currencies": currencies,
                "close": close_str,
                "balance": (
                    [pos.units.to_string() for pos in own_inv.get_positions()]
                    if own_inv is not None and not own_inv.is_empty()
                    else []
                ),
                "balance_incl_subaccounts": (
                    [pos.units.to_string() for pos in tot_inv.get_positions()]
                    if tot_inv is not None and not tot_inv.is_empty()
                    else []
                ),
            }

        def _process_sub(sub):
            nonlocal pad_amounts_all
            active_error_pairs_all.extend(
                _validate_active_accounts_chunk(sub, active_set, opened_accounts)
            )
            currency_errors_all.extend(
                _validate_currency_constraints_chunk(sub, prev_post.open_currencies_map)
            )
            dup_balance_errors_all.extend(
                _validate_duplicate_balances_chunk(sub, dup_balance_seen)
            )
            txn_balance_errors_all.extend(
                validation_ops.validate_check_transaction_balances(sub, options_map)
            )
            s = _extract_entry_summary_chunk(sub, pad_entries_lookup)
            flags_all.extend(s["flags"])
            if s["pad_amounts"]:
                pad_amounts_all = _merge_pad_amounts(pad_amounts_all, s["pad_amounts"])
                dirty_pad_files_since_cp.update(s["pad_amounts"].keys())
            commodities_all.update(s["commodities"])
            tags_all.update(s["tags"])
            links_all.update(s["links"])
            payees_all.update(s["payees"])
            narrations_all.update(s["narrations"])
            opens_all.update(s["opens"])
            closes_all.update(s["closes"])

        def _advance_cost_and_fmt(target_f_bals):
            nonlocal prev_cp_f_bals, prev_cp_own_cost, prev_cp_total_cost
            nonlocal prev_cp_fmt_accounts, prev_cp_opens, prev_cp_closes, prev_cp_pad_files
            own_cost_c = dict(prev_cp_own_cost)
            changed_own = set()
            for acct, inv in target_f_bals.items():
                if inv is not prev_cp_f_bals.get(acct):
                    changed_own.add(acct)
                    if inv is not None and not inv.is_empty():
                        own_cost_c[acct] = inv.reduce(convert.get_cost)
                    else:
                        own_cost_c.pop(acct, None)
            for acct in prev_cp_f_bals:
                if acct not in target_f_bals:
                    changed_own.add(acct)
                    own_cost_c.pop(acct, None)

            total_cost_c = dict(prev_cp_total_cost)
            dirty_ancestors = set()
            for acct in changed_own:
                for anc in _account_ancestors(acct):
                    dirty_ancestors.add(anc)
            for anc in dirty_ancestors:
                agg = Inventory()
                for sub_acct in children_map.get(anc, (anc,)):
                    sub_cost = own_cost_c.get(sub_acct)
                    if sub_cost is not None and not sub_cost.is_empty():
                        agg.add_inventory(sub_cost)
                if not agg.is_empty():
                    total_cost_c[anc] = agg
                else:
                    total_cost_c.pop(anc, None)

            fmt_accounts_c = dict(prev_cp_fmt_accounts)
            dirty_fmt = set(dirty_ancestors)
            for acct, oi in opens_all.items():
                if prev_cp_opens.get(acct) != oi:
                    dirty_fmt.add(acct)
            for acct, cs in closes_all.items():
                if prev_cp_closes.get(acct) != cs:
                    dirty_fmt.add(acct)
            for acct in dirty_fmt:
                oi = opens_all.get(acct)
                if oi is not None:
                    fmt_accounts_c[acct] = _fmt_acct(
                        oi,
                        closes_all.get(acct, ""),
                        own_cost_c.get(acct),
                        total_cost_c.get(acct),
                    )

            fmt_pads_c = dict(prev_cp_pad_files)
            for fn in dirty_pad_files_since_cp:
                line_map = pad_amounts_all.get(fn)
                if not line_map:
                    fmt_pads_c.pop(fn, None)
                    continue
                file_out = {}
                for lineno, currency_map in line_map.items():
                    amounts = [
                        {"number": str(number), "currency": currency}
                        for currency, number in currency_map.items()
                        if number != 0
                    ]
                    if amounts:
                        file_out[str(lineno)] = amounts
                if file_out:
                    fmt_pads_c[fn] = file_out
                else:
                    fmt_pads_c.pop(fn, None)
            dirty_pad_files_since_cp.clear()

            prev_cp_f_bals = target_f_bals
            prev_cp_own_cost = own_cost_c
            prev_cp_total_cost = total_cost_c
            prev_cp_fmt_accounts = fmt_accounts_c
            prev_cp_opens = dict(opens_all)
            prev_cp_closes = dict(closes_all)
            prev_cp_pad_files = fmt_pads_c
            return own_cost_c, total_cost_c, fmt_accounts_c, fmt_pads_c

        new_checkpoints = []
        base_prefix_count = cp.final_prefix_entries_count
        c_idx = 0
        chunk_start = 0

        def _make_suffix_cp(d_cp, local_i):
            f_bals = cp_final_balances[d_cp]
            own_cost_c, total_cost_c, fmt_accounts_c, fmt_pads_c = _advance_cost_and_fmt(
                f_bals
            )
            unfulfilled_pads = {}
            for st_val in cp_stage_states[d_cp].values():
                if isinstance(st_val, dict) and "active_pads" in st_val:
                    for acct, (pdate, lots) in st_val["active_pads"].items():
                        prev_ap = unfulfilled_pads.get(acct)
                        if prev_ap is None or pdate < prev_ap[0]:
                            unfulfilled_pads[acct] = (pdate, lots)
            return _PostCheckpoint(
                date=d_cp,
                post_input_prefix_count=suffix_input_prefix_counts[d_cp],
                stage_states=cp_stage_states[d_cp],
                final_balances=f_bals,
                own_cost_by_account=own_cost_c,
                total_cost_by_account=total_cost_c,
                formatted_accounts=fmt_accounts_c,
                formatted_pads=fmt_pads_c,
                active_accounts=frozenset(active_set),
                opened_accounts=frozenset(opened_accounts),
                active_error_pairs=list(active_error_pairs_all),
                currency_errors=list(currency_errors_all),
                dup_balance_seen=dict(dup_balance_seen),
                dup_balance_errors=list(dup_balance_errors_all),
                txn_balance_errors=list(txn_balance_errors_all),
                summary={
                    "flags": list(flags_all),
                    "pad_amounts": {
                        fn: {ln: dict(cm) for ln, cm in lm.items()}
                        for fn, lm in pad_amounts_all.items()
                    },
                    "commodities": frozenset(commodities_all),
                    "tags": frozenset(tags_all),
                    "links": frozenset(links_all),
                    "payees": frozenset(payees_all),
                    "narrations": frozenset(narrations_all),
                    "opens": dict(opens_all),
                    "closes": dict(closes_all),
                },
                pad_entries_lookup=dict(pad_entries_lookup),
                unfulfilled_pads=unfulfilled_pads,
                final_prefix_entries_count=base_prefix_count + local_i,
            )

        for i, e in enumerate(suffix_entries):
            while c_idx < num_cps and e.date >= suffix_cp_dates[c_idx]:
                sub = suffix_entries[chunk_start:i]
                if sub:
                    _process_sub(sub)
                new_checkpoints.append(_make_suffix_cp(suffix_cp_dates[c_idx], i))
                chunk_start = i
                c_idx += 1
        tail_sub = suffix_entries[chunk_start:]
        if tail_sub:
            _process_sub(tail_sub)
        while c_idx < num_cps:
            new_checkpoints.append(
                _make_suffix_cp(suffix_cp_dates[c_idx], len(suffix_entries))
            )
            c_idx += 1

        _, _, accounts, pad_output = _advance_cost_and_fmt(final_post_snap)
        active_errors = _finalize_active_account_errors(
            active_error_pairs_all, opened_accounts
        )
        validation_errors = (
            prev_post.static_validation_errors
            + active_errors
            + currency_errors_all
            + dup_balance_errors_all
            + txn_balance_errors_all
        )

        prefix_entries = prev_post.final_entries[:base_prefix_count]
        final_entries = prefix_entries + suffix_entries
        all_checkpoints = prev_post.checkpoints[: cp_idx + 1] + new_checkpoints

        res = _PostResult()
        res.final_entries = final_entries
        res.post_op_errors = post_op_errors
        res.validation_errors = validation_errors
        res.static_validation_errors = prev_post.static_validation_errors
        res.open_close_map = open_close_map
        res.open_currencies_map = prev_post.open_currencies_map
        res.children_map = children_map
        res.all_known_accounts = all_known_accounts
        res.non_price_straddling_pads = tuple(
            item for item in prev_post.non_price_straddling_pads if item[0] < cp_date
        ) + tuple(suffix_straddling_pads)
        res.checkpoints = all_checkpoints
        res.checkpoint_dates = [c.date for c in all_checkpoints]
        res.accounts = accounts
        res.pad_output = pad_output
        res.flags = flags_all
        res.commodities = commodities_all
        res.tags = tags_all
        res.links = links_all
        res.payees = payees_all
        res.narrations = narrations_all
        res.post_options_fingerprint = prev_post.post_options_fingerprint
        return res

    def _format_error_list(self, errors, entries, file_order, file_records, entry_file):
        has_check_commodity_error = any(
            (getattr(error, "source", None) or {}).get("filename")
            == "<check_commodity>"
            for error in errors
        )
        if has_check_commodity_error:
            price_entries = []
            for fn in file_order:
                price_entries.extend(file_records[fn].price_entries)
            commodity_locations = _collect_commodity_locations(
                entries, extra_price_entries=price_entries
            )
        else:
            commodity_locations = {}
        return [
            get_error_metadata(error, commodity_locations, entry_file)
            for error in errors
        ]

    def _populate_outputs_prebuilt(
        self,
        state,
        entry_file,
        file_order,
        file_records,
        errors,
        flags_all,
        pad_output,
        accounts,
        commodities_all,
        tags_all,
        links_all,
        payees_all,
        narrations_all,
    ):
        error_list = self._format_error_list(
            errors, state.final_entries, file_order, file_records, entry_file
        )
        state.diag_output_cache = {
            "errors": error_list,
            "general": {},
            "flags": flags_all,
            "pads": {},
        }

        commodities_list = list(commodities_all)
        tags_list = list(tags_all)
        links_list = list(links_all)

        clean_payees = set(payees_all)
        clean_payees.discard("")
        clean_payees.discard("None")
        clean_narrations = set(narrations_all)
        clean_narrations.discard("")
        clean_narrations.discard("None")

        state.full_output_cache[False] = {
            "errors": error_list,
            "general": {
                "accounts": accounts,
                "commodities": commodities_list,
                "payees": [],
                "narrations": [],
                "tags": tags_list,
                "links": links_list,
            },
            "flags": flags_all,
            "pads": pad_output,
        }
        state.full_output_cache[True] = {
            "errors": error_list,
            "general": {
                "accounts": accounts,
                "commodities": commodities_list,
                "payees": list(clean_payees),
                "narrations": list(clean_narrations),
                "tags": tags_list,
                "links": links_list,
            },
            "flags": flags_all,
            "pads": pad_output,
        }

    def _populate_outputs(
        self,
        state,
        entry_file,
        file_order,
        file_records,
        errors,
        flags_all,
        pad_amounts_all,
        opens_all,
        closes_all,
        own_cost,
        total_cost,
        commodities_all,
        tags_all,
        links_all,
        payees_all,
        narrations_all,
    ):
        error_list = self._format_error_list(
            errors, state.final_entries, file_order, file_records, entry_file
        )
        state.diag_output_cache = {
            "errors": error_list,
            "general": {},
            "flags": flags_all,
            "pads": {},
        }

        accounts = {}
        for acct_name, (open_date, currencies) in opens_all.items():
            own_inv = own_cost.get(acct_name)
            tot_inv = total_cost.get(acct_name)
            accounts[acct_name] = {
                "open": open_date,
                "currencies": currencies,
                "close": closes_all.get(acct_name, ""),
                "balance": (
                    [pos.units.to_string() for pos in own_inv.get_positions()]
                    if own_inv is not None and not own_inv.is_empty()
                    else []
                ),
                "balance_incl_subaccounts": (
                    [pos.units.to_string() for pos in tot_inv.get_positions()]
                    if tot_inv is not None and not tot_inv.is_empty()
                    else []
                ),
            }

        pad_output = _format_pad_output(pad_amounts_all)
        commodities_list = list(commodities_all)
        tags_list = list(tags_all)
        links_list = list(links_all)

        clean_payees = set(payees_all)
        clean_payees.discard("")
        clean_payees.discard("None")
        clean_narrations = set(narrations_all)
        clean_narrations.discard("")
        clean_narrations.discard("None")

        state.full_output_cache[False] = {
            "errors": error_list,
            "general": {
                "accounts": accounts,
                "commodities": commodities_list,
                "payees": [],
                "narrations": [],
                "tags": tags_list,
                "links": links_list,
            },
            "flags": flags_all,
            "pads": pad_output,
        }
        state.full_output_cache[True] = {
            "errors": error_list,
            "general": {
                "accounts": accounts,
                "commodities": commodities_list,
                "payees": list(clean_payees),
                "narrations": list(clean_narrations),
                "tags": tags_list,
                "links": links_list,
            },
            "flags": flags_all,
            "pads": pad_output,
        }

    def _evaluate_state(self, file):
        """Resolve and evaluate ledger state, pausing cyclic GC during transient allocations.

        Beancount AST/inventory snapshots contain hundreds of thousands of long-lived
        non-cyclic dicts/tuples; pausing cyclic GC while building transient plugin/clone
        batches avoids hundreds of redundant gen0-gen2 GC scans while CPython refcounting
        still immediately reclaims all temporary objects.
        """
        gc_was_enabled = gc.isenabled()
        if gc_was_enabled:
            gc.disable()
        try:
            encrypted_found, file_order, file_records, load_errors = (
                self._resolve_files(file)
            )
            if encrypted_found:
                return None

            file_versions = tuple(file_records[fn].version for fn in file_order)
            prev = self._state

            # Fast path 0: zero files changed -> instant cache hit!
            if self._can_reuse_identical(
                prev, file, file_order, file_versions, load_errors
            ):
                return prev

            # Check incremental eligibility
            can_inc, dirty_date, price_only = self._compute_file_diff(
                prev, file_order, file_records
            )
            state = None
            if can_inc:
                if prev.pipeline_mode == "two_stage":
                    state = self._resume_two_stage(
                        prev,
                        dirty_date,
                        price_only,
                        file,
                        file_order,
                        file_records,
                        load_errors,
                    )
                elif price_only:
                    state = self._resume_price_or_comment_only(
                        prev, file, file_order, file_records, load_errors
                    )
                else:
                    state = self._resume_builtin_only(
                        prev,
                        dirty_date,
                        file,
                        file_order,
                        file_records,
                        load_errors,
                    )

            if state is None:
                state = self._build_full(file, file_order, file_records, load_errors)
                if state is None:
                    self._state = None
                    return None

            return state
        finally:
            if gc_was_enabled:
                gc.enable()

    def evaluate(self, file, payee_narration=False, mode="full"):
        if not self._is_enabled():
            return None

        state = self._evaluate_state(file)
        if state is None:
            return None

        if mode == "diagnostics":
            return state.diag_output_cache
        return state.full_output_cache[bool(payee_narration)]

    def interpolate_incomplete_posting(
        self, entry_file, target_file, transaction_line, posting_line, account
    ):
        if not self._is_enabled():
            return None, False

        state = self._evaluate_state(entry_file)
        if state is None:
            return None, False

        # Build lazy O(1) transaction index by (normpath(filename), lineno)
        if state.txn_index is None:
            idx = {}
            for entry in state.final_entries:
                if not isinstance(entry, Transaction):
                    continue
                meta = entry.meta
                if not meta:
                    continue
                fn = meta.get("filename")
                ln = meta.get("lineno")
                if fn and ln is not None:
                    idx[(os.path.normpath(fn), ln)] = entry
            state.txn_index = idx

        entry = state.txn_index.get((os.path.normpath(target_file), transaction_line))
        if entry is None:
            return None, True

        for posting in entry.postings:
            posting_meta = posting.meta or {}
            if posting_meta.get("lineno") != posting_line:
                continue
            if posting.account != account:
                continue
            if posting.units is None or posting.units.number is None:
                return None, True
            return {
                "number": str(posting.units.number),
                "currency": posting.units.currency,
            }, True

        return None, True


_engine = IncrementalLedgerEngine()


def run_beancheck(file: str, payee_narration: bool = False, mode: str = "full"):
    cached_output = _engine.evaluate(file, payee_narration=payee_narration, mode=mode)
    if cached_output is not None:
        return cached_output

    entries, errors, options = loader.load_file(file)
    completePayeeNarration = payee_narration
    diagnostics_only = mode == "diagnostics"

    has_check_commodity_error = any(
        (getattr(error, "source", None) or {}).get("filename")
        == "<check_commodity>"
        for error in errors
    )
    commodity_locations = (
        _collect_commodity_locations(entries) if has_check_commodity_error else {}
    )
    error_list = [
        get_error_metadata(error, commodity_locations, file) for error in errors
    ]

    general = {}
    accounts = {} if not diagnostics_only else None
    pad_entries = {} if not diagnostics_only else None
    commodities = set() if not diagnostics_only else None
    payees = set() if not diagnostics_only else None
    narrations = set() if not diagnostics_only else None
    tags = set() if not diagnostics_only else None
    links = set() if not diagnostics_only else None
    flagged_entries = []
    padding_transactions = [] if not diagnostics_only else None

    for entry in entries:
        if (not diagnostics_only) and isinstance(entry, Pad):
            meta = entry.meta or {}
            filename = meta.get("filename")
            lineno = meta.get("lineno")
            if filename and lineno:
                normalized = os.path.normpath(filename)
                pad_entries[(normalized, lineno)] = entry
                pad_entries[(os.path.basename(normalized), lineno)] = entry
        if hasattr(entry, "flag") and entry.flag == "!":
            flagged_entries.append(get_flag_metadata(entry))
        if isinstance(entry, Transaction):
            if (not diagnostics_only) and completePayeeNarration:
                payees.add(f"{entry.payee}")
            if (not diagnostics_only) and entry.narration.startswith("(Padding inserted"):
                padding_transactions.append(entry)
            elif not diagnostics_only:
                if completePayeeNarration:
                    narrations.add(f"{entry.narration}")
                tags.update(entry.tags)
                links.update(entry.links)
            for posting in entry.postings:
                if (not diagnostics_only) and posting.units is not None:
                    commodities.add(posting.units.currency)
                if hasattr(posting, "flag") and posting.flag == "!":
                    flagged_entries.append(get_flag_metadata(posting))
        elif (not diagnostics_only) and isinstance(entry, Open):
            accounts[entry.account] = {
                "open": entry.date.__str__(),
                "currencies": entry.currencies if entry.currencies else [],
                "close": "",
                "balance": [],
                "balance_incl_subaccounts": [],
            }
        elif (not diagnostics_only) and isinstance(entry, Close):
            try:
                accounts[entry.account]["close"] = entry.date.__str__()
            except Exception:
                continue

    if diagnostics_only:
        return {
            "errors": error_list,
            "general": {},
            "flags": flagged_entries,
            "pads": {},
        }

    pad_amounts = _compute_pad_amounts(padding_transactions, pad_entries)

    inventories = _accumulate_inventories_from_entries(entries)
    own_cost_by_account, total_cost_by_account = _compute_cost_balances_from_inventories(
        inventories
    )
    for account_name, acct in accounts.items():
        own_cost = own_cost_by_account.get(account_name)
        if own_cost is not None and not own_cost.is_empty():
            for pos in own_cost.get_positions():
                acct["balance"].append(pos.units.to_string())

        total_cost = total_cost_by_account.get(account_name)
        if total_cost is not None and not total_cost.is_empty():
            for pos in total_cost.get_positions():
                acct["balance_incl_subaccounts"].append(pos.units.to_string())

    payees.discard("")
    payees.discard("None")
    narrations.discard("")
    narrations.discard("None")

    general["accounts"] = accounts
    general["commodities"] = list(commodities)
    general["payees"] = list(payees)
    general["narrations"] = list(narrations)
    general["tags"] = list(tags)
    general["links"] = list(links)

    output = {}
    output["errors"] = error_list
    output["general"] = general
    output["flags"] = flagged_entries
    output["pads"] = _format_pad_output(pad_amounts)
    return output


def interpolate_incomplete_posting(
    entry_file: str,
    target_file: str,
    transaction_line: int,
    posting_line: int,
    account: str,
):
    result, handled = _engine.interpolate_incomplete_posting(
        entry_file, target_file, transaction_line, posting_line, account
    )
    if handled:
        return result

    entries, _, _ = loader.load_file(entry_file)
    normalized_target = os.path.normpath(target_file)

    for entry in entries:
        if not isinstance(entry, Transaction):
            continue

        entry_meta = entry.meta or {}
        entry_filename = entry_meta.get("filename")
        entry_lineno = entry_meta.get("lineno")
        if not entry_filename or entry_lineno != transaction_line:
            continue
        if os.path.normpath(entry_filename) != normalized_target:
            continue

        for posting in entry.postings:
            posting_meta = posting.meta or {}
            if posting_meta.get("lineno") != posting_line:
                continue
            if posting.account != account:
                continue
            if posting.units is None or posting.units.number is None:
                return None
            return {
                "number": str(posting.units.number),
                "currency": posting.units.currency,
            }

    return None


def _write_rpc_message(payload):
    body = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    header = f"Content-Length: {len(body)}\r\n\r\n".encode("ascii")
    stdout = sys.stdout.buffer
    stdout.write(header)
    stdout.write(body)
    stdout.flush()


def _read_rpc_message():
    stdin = sys.stdin.buffer
    headers = {}

    while True:
        line = stdin.readline()
        if not line:
            return None
        if line in (b"\r\n", b"\n"):
            break
        decoded = line.decode("ascii", errors="replace").strip()
        if ":" not in decoded:
            continue
        key, value = decoded.split(":", 1)
        headers[key.strip().lower()] = value.strip()

    length_raw = headers.get("content-length")
    if not length_raw:
        return None

    try:
        content_length = int(length_raw)
    except ValueError:
        return None

    if content_length < 0:
        return None

    body = stdin.read(content_length)
    if not body or len(body) != content_length:
        return None

    try:
        return json.loads(body.decode("utf-8"))
    except json.JSONDecodeError:
        return None


def _serve_rpc_stdio():
    # Automatically enable stat-validated incremental parse & evaluation caching
    # in long-lived RPC mode so both shadow-workspace and saved-file modes benefit.
    loader.initialize(False)
    install_incremental_parse_cache(stat_validate=True)

    cancelled_request_ids = set()
    shutdown_requested = False

    while True:
        message = _read_rpc_message()
        if message is None:
            return

        if not isinstance(message, dict):
            continue
        if message.get("jsonrpc") != "2.0":
            continue

        method = message.get("method")
        request_id = message.get("id")
        params = message.get("params")
        params = params if isinstance(params, dict) else {}

        if method == "$/cancelRequest":
            cancel_id = params.get("id")
            if cancel_id is not None:
                cancelled_request_ids.add(cancel_id)
            continue

        if method == "beancheck/invalidate":
            paths = params.get("paths")
            if not isinstance(paths, list):
                paths = params.get("files")
            if isinstance(paths, list):
                invalidate_incremental_parse_cache(
                    [p for p in paths if isinstance(p, str) and p]
                )
            if request_id is not None:
                _write_rpc_message(
                    {
                        "jsonrpc": "2.0",
                        "id": request_id,
                        "result": None,
                    }
                )
            continue

        if method == "beancheck/clearCache":
            clear_incremental_parse_cache()
            if request_id is not None:
                _write_rpc_message(
                    {
                        "jsonrpc": "2.0",
                        "id": request_id,
                        "result": None,
                    }
                )
            continue

        if method == "shutdown":
            shutdown_requested = True
            if request_id is not None:
                _write_rpc_message(
                    {
                        "jsonrpc": "2.0",
                        "id": request_id,
                        "result": None,
                    }
                )
            if shutdown_requested:
                return

        if method == "beancheck/run":
            mode = params.get("mode", "full")
            if mode not in ("full", "diagnostics"):
                mode = "full"

            if request_id in cancelled_request_ids:
                cancelled_request_ids.discard(request_id)
                if request_id is not None:
                    _write_rpc_message(
                        {
                            "jsonrpc": "2.0",
                            "id": request_id,
                            "error": {
                                "code": -32800,
                                "message": "Request cancelled",
                            },
                        }
                    )
                continue

            file = params.get("file")
            if not isinstance(file, str) or file == "":
                if request_id is not None:
                    _write_rpc_message(
                        {
                            "jsonrpc": "2.0",
                            "id": request_id,
                            "error": {
                                "code": -32602,
                                "message": "Invalid params: 'file' must be a non-empty string",
                            },
                        }
                    )
                continue

            payee_narration = bool(params.get("payeeNarration", False))
            try:
                result = run_beancheck(file, payee_narration, mode=mode)
                if request_id is not None:
                    _write_rpc_message(
                        {
                            "jsonrpc": "2.0",
                            "id": request_id,
                            "result": result,
                        }
                    )
            except Exception as error:
                if request_id is not None:
                    _write_rpc_message(
                        {
                            "jsonrpc": "2.0",
                            "id": request_id,
                            "error": {
                                "code": -32001,
                                "message": str(error),
                                "data": traceback.format_exc(),
                            },
                        }
                    )
            continue

        if method == "beancheck/interpolateIncompletePosting":
            if request_id in cancelled_request_ids:
                cancelled_request_ids.discard(request_id)
                if request_id is not None:
                    _write_rpc_message(
                        {
                            "jsonrpc": "2.0",
                            "id": request_id,
                            "error": {
                                "code": -32800,
                                "message": "Request cancelled",
                            },
                        }
                    )
                continue

            file = params.get("file")
            target_file = params.get("targetFile")
            transaction_line = params.get("transactionLine")
            posting_line = params.get("postingLine")
            account = params.get("account")
            if (
                not isinstance(file, str)
                or file == ""
                or not isinstance(target_file, str)
                or target_file == ""
                or not isinstance(transaction_line, int)
                or not isinstance(posting_line, int)
                or not isinstance(account, str)
                or account == ""
            ):
                if request_id is not None:
                    _write_rpc_message(
                        {
                            "jsonrpc": "2.0",
                            "id": request_id,
                            "error": {
                                "code": -32602,
                                "message": "Invalid params for interpolateIncompletePosting",
                            },
                        }
                    )
                continue

            try:
                result = interpolate_incomplete_posting(
                    file,
                    target_file,
                    transaction_line,
                    posting_line,
                    account,
                )
                if request_id is not None:
                    _write_rpc_message(
                        {
                            "jsonrpc": "2.0",
                            "id": request_id,
                            "result": result,
                        }
                    )
            except Exception as error:
                if request_id is not None:
                    _write_rpc_message(
                        {
                            "jsonrpc": "2.0",
                            "id": request_id,
                            "error": {
                                "code": -32001,
                                "message": str(error),
                                "data": traceback.format_exc(),
                            },
                        }
                    )
            continue

        if request_id is not None:
            _write_rpc_message(
                {
                    "jsonrpc": "2.0",
                    "id": request_id,
                    "error": {
                        "code": -32601,
                        "message": f"Method not found: {method}",
                    },
                }
            )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("file", nargs="?", help="Path to the beancount file")
    parser.add_argument(
        "--payeeNarration",
        action="store_true",
        help="Include payee and narration information",
    )
    parser.add_argument(
        "--rpc-stdio",
        action="store_true",
        help="Run as a JSON-RPC stdio server using LSP-style Content-Length framing",
    )
    args = parser.parse_args()
    if args.rpc_stdio:
        _serve_rpc_stdio()
        return

    if not args.file:
        parser.error("the following arguments are required: file")

    output = run_beancheck(args.file, args.payeeNarration)
    print(json.dumps(output))


if __name__ == "__main__":
    main()
