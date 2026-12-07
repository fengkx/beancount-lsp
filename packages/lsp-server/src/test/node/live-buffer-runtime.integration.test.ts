import { execa } from 'execa';
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { CancellationToken } from 'vscode-languageserver';

vi.mock('@bean-lsp/shared', () => ({
	Logger: class {
		debug() {}
		info() {}
		warn() {}
		error() {}
	},
}));
vi.mock('../../node/beancheck.py', async () => ({
	default: await readFile(new URL('../../node/beancheck.py', import.meta.url), 'utf8'),
}));

import { Logger } from '@bean-lsp/shared';
import type { SourceSnapshot } from '../../common/ledger/snapshots';
import { BeancheckRpcClient } from '../../node/beancount-manager';
import { ShadowWorkspace } from '../../node/shadow-workspace';

const runIntegration = process.env['BEANCOUNT_RUNTIME_INTEGRATION'] === '1';

describe.runIf(runIntegration)('Node live-buffer runtime integration', () => {
	it('evaluates unsaved included-file content from the shadow workspace', async () => {
		const rootPath = await mkdtemp(join(tmpdir(), 'bean-runtime-integration-'));
		const mainPath = join(rootPath, 'main.bean');
		const accountsPath = join(rootPath, 'accounts.bean');
		const mainUri = pathToFileURL(mainPath).toString();
		const accountsUri = pathToFileURL(accountsPath).toString();
		const balanced = [
			'2000-01-01 open Assets:Cash',
			'2000-01-01 open Equity:Opening-Balances',
			'2001-01-01 * "Opening"',
			'  Assets:Cash 1 USD',
			'  Equity:Opening-Balances -1 USD',
			'',
		].join('\n');
		const unbalanced = balanced.replace('-1 USD', '-2 USD');
		await writeFile(mainPath, 'include "accounts.bean"\n');
		await writeFile(accountsPath, balanced);
		const snapshot: SourceSnapshot = {
			contextId: 'runtime-integration',
			workspaceUri: pathToFileURL(rootPath).toString(),
			mainFileUri: mainUri,
			revision: 1,
			files: new Map([
				[mainUri, { uri: mainUri, text: 'include "accounts.bean"\n', origin: 'disk' }],
				[accountsUri, {
					uri: accountsUri,
					text: unbalanced,
					documentVersion: 2,
					origin: 'open-buffer',
				}],
			]),
			reachableUris: new Set([mainUri, accountsUri]),
			includeGraph: { edges: new Map(), unresolved: new Map() },
		};
		const shadow = new ShadowWorkspace();
		try {
			await shadow.reset(snapshot);
			const script = fileURLToPath(new URL('../../node/beancheck.py', import.meta.url));
			const { stdout } = await execa(process.env['BEANCOUNT_PYTHON'] ?? 'python3', [
				script,
				shadow.mainFilePath,
			]);
			const result = JSON.parse(stdout) as { errors: Array<{ file: string }> };
			expect(result.errors.length).toBeGreaterThan(0);
			expect(shadow.mapRuntimePath(result.errors[0]!.file)).toBe(accountsPath);
		} finally {
			await shadow.dispose();
			await rm(rootPath, { recursive: true, force: true });
		}
	});

	it('reuses unchanged parser output and invalidates only the edited file', async () => {
		const rootPath = await mkdtemp(join(tmpdir(), 'bean-parse-cache-integration-'));
		const mainPath = join(rootPath, 'main.bean');
		const accountsPath = join(rootPath, 'accounts.bean');
		const initial = [
			'2000-01-01 open Assets:Cash',
			'2000-01-01 open Equity:Opening-Balances',
			'2001-01-01 * "Opening"',
			'  Assets:Cash 1 USD',
			'  Equity:Opening-Balances -1 USD',
			'',
		].join('\n');
		const edited = initial.replace('1 USD', '2 USD').replace('-1 USD', '-2 USD');
		await writeFile(mainPath, 'include "accounts.bean"\n');
		await writeFile(accountsPath, initial);

		const probe = String.raw`
import json
from pathlib import Path
import sys

namespace = {"__name__": "beancheck_cache_probe"}
exec(Path(sys.argv[1]).read_text(encoding="utf-8"), namespace)
namespace["loader"].initialize(False)
namespace["install_incremental_parse_cache"](sys.argv[2])

first = namespace["run_beancheck"](sys.argv[3])
first_stats = namespace["get_incremental_parse_cache_stats"]()
second = namespace["run_beancheck"](sys.argv[3])
second_stats = namespace["get_incremental_parse_cache_stats"]()

Path(sys.argv[4]).write_text(sys.argv[5], encoding="utf-8")
namespace["invalidate_incremental_parse_cache"]([sys.argv[4]])
third = namespace["run_beancheck"](sys.argv[3])
third_stats = namespace["get_incremental_parse_cache_stats"]()

namespace["clear_incremental_parse_cache"]()
fourth = namespace["run_beancheck"](sys.argv[3])
fourth_stats = namespace["get_incremental_parse_cache_stats"]()

print(json.dumps({
    "first": first["general"]["accounts"]["Assets:Cash"]["balance"],
    "second": second["general"]["accounts"]["Assets:Cash"]["balance"],
    "third": third["general"]["accounts"]["Assets:Cash"]["balance"],
    "fourth": fourth["general"]["accounts"]["Assets:Cash"]["balance"],
    "firstStats": first_stats,
    "secondStats": second_stats,
    "thirdStats": third_stats,
    "fourthStats": fourth_stats,
}))
`;

		try {
			const script = fileURLToPath(new URL('../../node/beancheck.py', import.meta.url));
			const { stdout } = await execa(process.env['BEANCOUNT_PYTHON'] ?? 'python3', [
				'-c',
				probe,
				script,
				rootPath,
				mainPath,
				accountsPath,
				edited,
			]);
			const result = JSON.parse(stdout) as {
				first: string[];
				second: string[];
				third: string[];
				fourth: string[];
				firstStats: { entries: number; hits: number; misses: number };
				secondStats: { entries: number; hits: number; misses: number };
				thirdStats: { entries: number; hits: number; misses: number };
				fourthStats: { entries: number; hits: number; misses: number };
			};

			expect(result.first).toEqual(['1 USD']);
			expect(result.second).toEqual(result.first);
			expect(result.third).toEqual(['2 USD']);
			expect(result.fourth).toEqual(result.third);
			expect(result.firstStats).toEqual({ entries: 2, hits: 0, misses: 2 });
			expect(result.secondStats).toEqual({ entries: 2, hits: 2, misses: 2 });
			expect(result.thirdStats).toEqual({ entries: 2, hits: 3, misses: 3 });
			expect(result.fourthStats).toEqual({ entries: 2, hits: 0, misses: 2 });
		} finally {
			await rm(rootPath, { recursive: true, force: true });
		}
	});

	it('maintains exact parity with full loader across checkpointed incremental edits', async () => {
		const rootPath = await mkdtemp(join(tmpdir(), 'bean-incremental-parity-'));
		const mainPath = join(rootPath, 'main.bean');
		const accountsPath = join(rootPath, 'accounts.bean');
		const historyPath = join(rootPath, 'history.bean');
		const tailPath = join(rootPath, 'tail.bean');
		const pricesPath = join(rootPath, 'prices.bean');

		const historyLines: string[] = [];
		for (let i = 0; i < 600; i++) {
			const month = String((i % 10) + 1).padStart(2, '0');
			const day = String((i % 25) + 1).padStart(2, '0');
			historyLines.push(
				`2025-${month}-${day} * "Hist ${i}" "Item ${i}"`,
				`  Expenses:Food 1.00 USD`,
				`  Assets:Cash -1.00 USD`,
			);
		}
		const initialTail = [
			'2025-12-01 * "Tail Base" "Coffee"',
			'  Expenses:Food 5.00 USD',
			'  Assets:Cash -5.00 USD',
			'',
		].join('\n');

		await writeFile(
			mainPath,
			[
				'plugin "beancount.plugins.check_commodity"',
				'include "accounts.bean"',
				'include "history.bean"',
				'include "tail.bean"',
				'include "prices.bean"',
				'',
			].join('\n'),
		);
		await writeFile(
			accountsPath,
			[
				'2020-01-01 commodity USD',
				'2020-01-01 commodity EUR',
				'2020-01-01 open Assets:Cash',
				'2020-01-01 open Expenses:Food',
				'2020-01-01 open Equity:Opening-Balances',
				'2020-01-02 * "Seed"',
				'  Assets:Cash 10000.00 USD',
				'  Equity:Opening-Balances -10000.00 USD',
				'',
			].join('\n'),
		);
		await writeFile(historyPath, historyLines.join('\n') + '\n');
		await writeFile(tailPath, initialTail);
		await writeFile(pricesPath, '2025-12-01 price EUR 1.10 USD\n');

		const probe = String.raw`
import json
import os
from pathlib import Path
import sys

from beancount.parser import parser as beancount_parser

orig_parse_file = beancount_parser.parse_file

ns = {"__name__": "parity_probe"}
exec(Path(sys.argv[1]).read_text(encoding="utf-8"), ns)
ns["loader"].initialize(False)
ns["install_incremental_parse_cache"](sys.argv[2], stat_validate=True)

main_file, tail_file, prices_file = sys.argv[3], sys.argv[4], sys.argv[5]

def normalize(out):
    return {
        "errors": sorted((os.path.normpath(e["file"]), int(e["line"]), e["message"]) for e in out["errors"]),
        "flags": sorted((os.path.normpath(f["file"]), int(f["line"]), f["message"], f["flag"]) for f in out["flags"]),
        "accounts": {
            k: {
                "open": v["open"],
                "currencies": sorted(v["currencies"]),
                "close": v["close"],
                "balance": sorted(v["balance"]),
                "balance_incl_subaccounts": sorted(v["balance_incl_subaccounts"]),
            }
            for k, v in out["general"]["accounts"].items()
        },
        "pads": {os.path.normpath(fn): items for fn, items in (out.get("pads") or {}).items()},
    }

def run_stock():
    # Bypass engine by temporarily swapping parse_file back to orig_parse_file.
    cur = beancount_parser.parse_file
    beancount_parser.parse_file = orig_parse_file
    try:
        return ns["run_beancheck"](main_file, mode="full")
    finally:
        beancount_parser.parse_file = cur

results = {}

# 1. Cold build (populates checkpoints across 600+ entries)
got_cold = ns["run_beancheck"](main_file, mode="full")
results["cold_match"] = normalize(got_cold) == normalize(run_stock())
results["checkpoint_count"] = len(ns["_engine"]._state.checkpoints)

# 2. Tail transaction edit
orig_tail = Path(tail_file).read_text(encoding="utf-8")
Path(tail_file).write_text(
    orig_tail + '\n2025-12-15 * "Lunch" "Burger"\n  Expenses:Food 12.50 USD\n  Assets:Cash -12.50 USD\n',
    encoding="utf-8",
)
ns["invalidate_incremental_parse_cache"]([tail_file])
got_tail = ns["run_beancheck"](main_file, mode="full")
results["tail_match"] = normalize(got_tail) == normalize(run_stock())

# 3. Unbalanced transaction error
Path(tail_file).write_text(
    orig_tail + '\n2025-12-15 * "Bad" "Txn"\n  Expenses:Food 12.50 USD\n  Assets:Cash -10.00 USD\n',
    encoding="utf-8",
)
ns["invalidate_incremental_parse_cache"]([tail_file])
got_unbal = ns["run_beancheck"](main_file, mode="full")
results["unbalanced_match"] = normalize(got_unbal) == normalize(run_stock())
results["unbalanced_error_count"] = len(got_unbal["errors"])

# 4. Pad straddling checkpoint boundary (pad before last checkpoint, balance after)
Path(tail_file).write_text(
    orig_tail + '\n2025-05-01 pad Assets:Cash Equity:Opening-Balances\n2025-12-20 balance Assets:Cash 9000.00 USD\n',
    encoding="utf-8",
)
ns["invalidate_incremental_parse_cache"]([tail_file])
got_pad = ns["run_beancheck"](main_file, mode="full")
results["straddling_pad_match"] = normalize(got_pad) == normalize(run_stock())

# 5. Price-only edit with undeclared commodity (check_commodity parity)
Path(tail_file).write_text(orig_tail, encoding="utf-8")
ns["invalidate_incremental_parse_cache"]([tail_file])
ns["run_beancheck"](main_file, mode="full")
Path(prices_file).write_text("2025-12-01 price EUR 1.10 USD\n2025-12-15 price XYZ 2.00 USD\n", encoding="utf-8")
ns["invalidate_incremental_parse_cache"]([prices_file])
got_price = ns["run_beancheck"](main_file, mode="full")
results["price_check_commodity_match"] = normalize(got_price) == normalize(run_stock())
results["price_error_count"] = len(got_price["errors"])

# 6. Incomplete posting interpolation via cached engine state
Path(prices_file).write_text("2025-12-01 price EUR 1.10 USD\n", encoding="utf-8")
Path(tail_file).write_text(
    orig_tail + '\n2025-12-20 * "Interp" "Test"\n  Expenses:Food 33.25 USD\n  Assets:Cash\n',
    encoding="utf-8",
)
ns["invalidate_incremental_parse_cache"]([prices_file, tail_file])
lines = Path(tail_file).read_text(encoding="utf-8").splitlines()
interp = ns["interpolate_incomplete_posting"](main_file, tail_file, len(lines) - 2, len(lines), "Assets:Cash")
results["interp"] = interp

print(json.dumps(results))
`;

		try {
			const script = fileURLToPath(new URL('../../node/beancheck.py', import.meta.url));
			const { stdout } = await execa(process.env['BEANCOUNT_PYTHON'] ?? 'python3', [
				'-c',
				probe,
				script,
				rootPath,
				mainPath,
				tailPath,
				pricesPath,
			]);
			const res = JSON.parse(stdout) as {
				cold_match: boolean;
				checkpoint_count: number;
				tail_match: boolean;
				unbalanced_match: boolean;
				unbalanced_error_count: number;
				straddling_pad_match: boolean;
				price_check_commodity_match: boolean;
				price_error_count: number;
				interp: { number: string; currency: string } | null;
			};

			expect(res.cold_match).toBe(true);
			expect(res.checkpoint_count).toBeGreaterThan(1);
			expect(res.tail_match).toBe(true);
			expect(res.unbalanced_match).toBe(true);
			expect(res.unbalanced_error_count).toBe(1);
			expect(res.straddling_pad_match).toBe(true);
			expect(res.price_check_commodity_match).toBe(true);
			expect(res.price_error_count).toBe(1);
			expect(res.interp).toEqual({ number: '-33.25', currency: 'USD' });
		} finally {
			await rm(rootPath, { recursive: true, force: true });
		}
	});

	it('handles decimal precision changes, explicit document checks, and external-state cache invalidation', async () => {
		const rootPath = await mkdtemp(join(tmpdir(), 'beancount-lsp-inc-edge-'));
		const probe = `
import datetime, json, runpy, sys
from pathlib import Path
from beancount import loader

script, root_dir = sys.argv[1:3]
ns = runpy.run_path(script)
ns["install_incremental_parse_cache"](stat_validate=True)

def stock_errors(path):
    _, errors, _ = loader.load_file(path)
    return [e.message for e in errors]

def inc_errors(path):
    return [e["message"] for e in ns["run_beancheck"](path, mode="full")["errors"]]

results = {}

# 1. Decimal precision change (1.0 -> 1.00) on 650-txn checkpointed ledger (tail + suffix trim)
p1_dir = Path(root_dir) / "p1"
p1_dir.mkdir()
p1_main = p1_dir / "main.bean"
header = 'option "operating_currency" "USD"\\n2020-01-01 open Assets:Cash USD\\n2020-01-01 open Expenses:Food USD\\n\\n'
d0 = datetime.date(2020, 1, 2)
base_txns = [
    f'{d0 + datetime.timedelta(days=i)} * "t{i}"\\n  Expenses:Food  10.00 USD\\n  Assets:Cash  -10.00 USD\\n'
    for i in range(649)
]
last_date = d0 + datetime.timedelta(days=649)
txn_1_0 = f'{last_date} * "last"\\n  Expenses:Food  1.0 USD\\n  Assets:Cash  -1.04 USD\\n'
txn_1_00 = f'{last_date} * "last"\\n  Expenses:Food  1.00 USD\\n  Assets:Cash  -1.04 USD\\n'

p1_main.write_text(header + "".join(base_txns) + txn_1_0, encoding="utf-8")
ns["clear_incremental_parse_cache"]()
results["p1_initial_ok"] = inc_errors(str(p1_main)) == stock_errors(str(p1_main)) == []

p1_main.write_text(header + "".join(base_txns) + txn_1_00, encoding="utf-8")
ns["invalidate_incremental_parse_cache"]([str(p1_main)])
p1_tail_got = inc_errors(str(p1_main))
p1_tail_exp = stock_errors(str(p1_main))
results["p1_tail_precision_match"] = p1_tail_got == p1_tail_exp and len(p1_tail_got) == 1

# Suffix-trim precision change: change txn 640 while tail txn remains unchanged
base_txns2 = list(base_txns)
base_txns2[640] = base_txns2[640].replace("10.00 USD", "10.0 USD").replace("-10.0 USD", "-10.04 USD")
p1_main.write_text(header + "".join(base_txns2) + txn_1_0, encoding="utf-8")
ns["invalidate_incremental_parse_cache"]([str(p1_main)])
_ = inc_errors(str(p1_main))
base_txns3 = list(base_txns2)
base_txns3[640] = base_txns3[640].replace("10.0 USD", "10.00 USD")
p1_main.write_text(header + "".join(base_txns3) + txn_1_0, encoding="utf-8")
ns["invalidate_incremental_parse_cache"]([str(p1_main)])
p1_trim_got = inc_errors(str(p1_main))
p1_trim_exp = stock_errors(str(p1_main))
results["p1_suffix_trim_precision_match"] = p1_trim_got == p1_trim_exp and len(p1_trim_got) == 1

# 2. Explicit document directive without option "documents" across cold, checkpoint resume, and external file changes
p2_dir = Path(root_dir) / "p2"
p2_dir.mkdir()
p2_main = p2_dir / "main.bean"
missing_pdf = p2_dir / "missing.pdf"
doc_header = (
    'option "operating_currency" "USD"\\n'
    '2020-01-01 open Assets:Cash USD\\n'
    '2020-01-01 open Expenses:Food USD\\n'
    '2020-01-02 document Assets:Cash "missing.pdf"\\n\\n'
)
doc_txns = [
    f'{datetime.date(2020, 1, 3) + datetime.timedelta(days=i)} * "t{i}"\\n  Expenses:Food  10.00 USD\\n  Assets:Cash  -10.00 USD\\n'
    for i in range(650)
]
p2_main.write_text(doc_header + "".join(doc_txns), encoding="utf-8")
ns["clear_incremental_parse_cache"]()
doc_cold = inc_errors(str(p2_main))
results["p2_cold_missing_doc"] = doc_cold == stock_errors(str(p2_main)) and any("File does not exist" in m for m in doc_cold)

doc_txns[-1] = doc_txns[-1].replace("10.00", "20.00")
p2_main.write_text(doc_header + "".join(doc_txns), encoding="utf-8")
ns["invalidate_incremental_parse_cache"]([str(p2_main)])
doc_resume = inc_errors(str(p2_main))
results["p2_resume_missing_doc"] = doc_resume == stock_errors(str(p2_main)) and any("File does not exist" in m for m in doc_resume)

missing_pdf.write_bytes(b"%PDF-1.4")
results["p2_after_create_doc"] = inc_errors(str(p2_main)) == stock_errors(str(p2_main)) == []

missing_pdf.unlink()
doc_after_del = inc_errors(str(p2_main))
results["p2_after_delete_doc"] = doc_after_del == stock_errors(str(p2_main)) and any("File does not exist" in m for m in doc_after_del)

# 3. Configured option "documents" fallback must not reuse stale cached external file errors
p3_dir = Path(root_dir) / "p3"
p3_dir.mkdir()
(p3_dir / "docs").mkdir()
p3_main = p3_dir / "main.bean"
p3_pdf = p3_dir / "missing.pdf"
p3_main.write_text(
    'option "operating_currency" "USD"\\n'
    'option "documents" "docs"\\n'
    '2020-01-01 open Assets:Cash USD\\n'
    '2020-01-02 document Assets:Cash "missing.pdf"\\n',
    encoding="utf-8",
)
ns["clear_incremental_parse_cache"]()
p3_before = inc_errors(str(p3_main))
results["p3_before_create"] = p3_before == stock_errors(str(p3_main)) and any("File does not exist" in m for m in p3_before)

p3_pdf.write_bytes(b"%PDF-1.4")
results["p3_after_create"] = inc_errors(str(p3_main)) == stock_errors(str(p3_main)) == []

# 4. Swapping include order changes FIFO booking for same-date same-lineno entries
p4_dir = Path(root_dir) / "p4"
p4_dir.mkdir()
p4_main = p4_dir / "main.bean"
p4_a = p4_dir / "a.bean"
p4_b = p4_dir / "b.bean"
p4_filler = p4_dir / "filler.bean"
p4_a.write_text('2020-01-02 * "buy 10"\\n  Assets:Stock  1 AAPL {10.00 USD}\\n  Assets:Cash  -10.00 USD\\n', encoding="utf-8")
p4_b.write_text('2020-01-02 * "buy 20"\\n  Assets:Stock  1 AAPL {20.00 USD}\\n  Assets:Cash  -20.00 USD\\n', encoding="utf-8")
p4_filler.write_text(
    "".join(
        f'{datetime.date(2020, 1, 3) + datetime.timedelta(days=i)} * "f{i}"\\n  Expenses:Food  1.00 USD\\n  Assets:Cash  -1.00 USD\\n'
        for i in range(260)
    ) + '2021-01-01 * "sell fifo"\\n  Assets:Stock  -1 AAPL {}\\n  Assets:Cash  10.00 USD\\n',
    encoding="utf-8",
)
p4_header = (
    'option "operating_currency" "USD"\\n'
    'option "booking_method" "FIFO"\\n'
    '2020-01-01 open Assets:Cash USD\\n'
    '2020-01-01 open Assets:Stock AAPL\\n'
    '2020-01-01 open Expenses:Food USD\\n'
)
p4_main.write_text(p4_header + 'include "a.bean"\\ninclude "b.bean"\\ninclude "filler.bean"\\n', encoding="utf-8")
ns["clear_incremental_parse_cache"]()
results["p4_ab_order_ok"] = inc_errors(str(p4_main)) == stock_errors(str(p4_main)) == []

p4_main.write_text(p4_header + 'include "b.bean"\\ninclude "a.bean"\\ninclude "filler.bean"\\n', encoding="utf-8")
ns["invalidate_incremental_parse_cache"]([str(p4_main)])
p4_ba_got = inc_errors(str(p4_main))
p4_ba_exp = stock_errors(str(p4_main))
results["p4_ba_order_match"] = p4_ba_got == p4_ba_exp and len(p4_ba_got) == 1

# 5. Malformed check_commodity plugin config must fall back to stock loader error rather than crashing
p5_dir = Path(root_dir) / "p5"
p5_dir.mkdir()
p5_main = p5_dir / "main.bean"
p5_main.write_text(
    'plugin "beancount.plugins.check_commodity" "{"\\n'
    '2020-01-01 open Assets:Cash USD\\n',
    encoding="utf-8",
)
ns["clear_incremental_parse_cache"]()
p5_got = inc_errors(str(p5_main))
p5_exp = stock_errors(str(p5_main))
results["p5_bad_plugin_config_match"] = (
    len(p5_got) == len(p5_exp) == 1
    and 'Error applying plugin "beancount.plugins.check_commodity"' in p5_got[0]
)

print(json.dumps(results))
`;

		try {
			const script = fileURLToPath(new URL('../../node/beancheck.py', import.meta.url));
			const { stdout } = await execa(process.env['BEANCOUNT_PYTHON'] ?? 'python3', [
				'-c',
				probe,
				script,
				rootPath,
			]);
			const res = JSON.parse(stdout) as Record<string, boolean>;
			expect(res).toEqual({
				p1_initial_ok: true,
				p1_tail_precision_match: true,
				p1_suffix_trim_precision_match: true,
				p2_cold_missing_doc: true,
				p2_resume_missing_doc: true,
				p2_after_create_doc: true,
				p2_after_delete_doc: true,
				p3_before_create: true,
				p3_after_create: true,
				p4_ab_order_ok: true,
				p4_ba_order_match: true,
				p5_bad_plugin_config_match: true,
			});
		} finally {
			await rm(rootPath, { recursive: true, force: true });
		}
	});

	it('invalidates parse cache via Node BeancheckRpcClient even when stat signature is unchanged', async () => {
		const rootPath = await mkdtemp(join(tmpdir(), 'beancount-lsp-rpc-invalidate-'));
		const mainPath = join(rootPath, 'main.bean');
		const balanced = [
			'option "operating_currency" "USD"',
			'2020-01-01 open Assets:Cash USD',
			'2020-01-01 open Expenses:Food USD',
			'2020-01-02 * "lunch"',
			'  Expenses:Food  10.00 USD',
			'  Assets:Cash   -10.00 USD',
			'',
		].join('\n');
		// Exact same byte length so in-place write + restored mtime keeps (ino, mtime_ns, size) identical!
		const unbalanced = balanced.replace('10.00 USD', '20.00 USD');
		expect(Buffer.byteLength(unbalanced)).toBe(Buffer.byteLength(balanced));

		const pythonPath = process.env['BEANCOUNT_PYTHON'] ?? 'python3';
		const rpcClient = new BeancheckRpcClient(pythonPath, rootPath, new Logger('rpc-invalidate-test'));
		const fixedTime = new Date('2025-01-01T00:00:00.000Z');
		try {
			await writeFile(mainPath, balanced, 'utf8');
			await utimes(mainPath, fixedTime, fixedTime);
			const initialStat = await stat(mainPath);

			const first = await rpcClient.runBeancheck(mainPath, 'full', CancellationToken.None);
			expect(first.errors).toEqual([]);

			await writeFile(mainPath, unbalanced, 'utf8');
			await utimes(mainPath, fixedTime, fixedTime);
			const afterStat = await stat(mainPath);
			expect(afterStat.ino).toBe(initialStat.ino);
			expect(afterStat.size).toBe(initialStat.size);
			expect(afterStat.mtimeMs).toBe(initialStat.mtimeMs);

			await rpcClient.invalidateFiles([mainPath]);
			const second = await rpcClient.runBeancheck(mainPath, 'full', CancellationToken.None);
			expect(second.errors.length).toBe(1);
			expect(second.errors[0]!.message).toContain('Transaction does not balance');
		} finally {
			await rpcClient.dispose();
			await rm(rootPath, { recursive: true, force: true });
		}
	});

	it('isolates in-place mutations and deepcopy in two_stage user plugins across incremental edits', async () => {
		const rootPath = await mkdtemp(join(tmpdir(), 'beancount-lsp-tracked-stage2-'));
		const probe = `
import copy, datetime, json, os, sys
from decimal import Decimal

script_path, root = sys.argv[1], sys.argv[2]
sys.path.insert(0, os.path.dirname(script_path))
sys.path.insert(0, root)
import beancheck
from beancount import loader

# Custom plugin that exercises every hostile mutation pattern:
# 1) in-place entry.meta mutation
# 2) in-place entry.postings mutation + posting.meta mutation
# 3) in-place Open.currencies mutation (must NOT leak into tracked cache OR parse cache!)
# 4) in-place Custom.values mutation
# 5) in-place outer entries.append(...) out of chronological order
# 6) copy.deepcopy(entry)
# Toggleable via marker file so we verify mutations roll back cleanly and never leak!
plugin_code = """
import copy, datetime, os
from decimal import Decimal
from beancount.core import data, amount
from beancount.parser import grammar

__plugins__ = ["mutating_plugin"]

def mutating_plugin(entries, options_map):
    marker = os.path.join(os.path.dirname(options_map["filename"]), "mutate.flag")
    should_mutate = os.path.exists(marker)
    errors = []
    for e in list(entries):
        if isinstance(e, data.Open) and e.account == "Assets:Cash":
            assert list(e.currencies) == ["USD"], f"Leaked Open.currencies: {e.currencies}"
            cloned_open = copy.deepcopy(e)
            assert type(cloned_open.currencies) is list
            if should_mutate:
                e.currencies.append("EUR")
        elif isinstance(e, data.Custom) and e.type == "budget":
            assert len(e.values) == 1, f"Leaked Custom.values: {e.values}"
            if should_mutate:
                e.values.append(grammar.ValueType("mutated-custom", str))
        elif isinstance(e, data.Transaction) and e.narration == "seed":
            # Verify prior run's mutation never leaked into cached entry!
            assert "injected_by_plugin" not in e.meta, f"Leaked meta: {e.meta}"
            assert len(e.postings) == 2, f"Leaked postings: {e.postings}"
            assert "posting_tag" not in (e.postings[0].meta or {}), f"Leaked posting meta"
            cloned = copy.deepcopy(e)
            assert type(cloned.meta) is dict
            assert type(cloned.postings) is list
            if should_mutate:
                e.meta["injected_by_plugin"] = "yes"
                e.postings[0].meta["posting_tag"] = "mutated"
                e.postings.append(
                    data.Posting("Expenses:Fee", amount.Amount(Decimal("1.00"), "USD"), None, None, None, {})
                )
                e.postings.append(
                    data.Posting("Assets:Cash", amount.Amount(Decimal("-1.00"), "USD"), None, None, None, {})
                )
                # Append an earlier-dated transaction IN PLACE (out of chronological order!)
                early_txn = data.Transaction(
                    data.new_metadata("<plugin>", 1),
                    datetime.date(2020, 1, 2),
                    "*",
                    None,
                    "early injected",
                    data.EMPTY_SET,
                    data.EMPTY_SET,
                    [
                        data.Posting("Expenses:Fee", amount.Amount(Decimal("2.00"), "USD"), None, None, None, {}),
                        data.Posting("Assets:Cash", amount.Amount(Decimal("-2.00"), "USD"), None, None, None, {}),
                    ],
                )
                entries.append(early_txn)
    return entries, errors
"""

with open(os.path.join(root, "hostile_plugin.py"), "w", encoding="utf-8") as fh:
    fh.write(plugin_code)

main_path = os.path.join(root, "main.bean")
txns_path = os.path.join(root, "txns.bean")
marker_path = os.path.join(root, "mutate.flag")

main_content = '\\n'.join([
    'option "operating_currency" "USD"',
    'plugin "hostile_plugin"',
    '2020-01-01 open Assets:Cash USD',
    '2020-01-01 open Expenses:Food USD',
    '2020-01-01 open Expenses:Fee USD',
    '2020-01-01 open Equity:Opening USD',
    '2020-01-01 custom "budget" "food"',
    'include "txns.bean"',
    '',
])

def make_txns(tail_amt):
    lines = [
        '2020-01-03 * "seed"',
        '  Assets:Cash     100.00 USD',
        '  Equity:Opening -100.00 USD',
        '',
        '2020-01-04 balance Assets:Cash 97.00 USD',
        '',
    ]
    for i in range(1, 10):
        lines.extend([
            f'2020-02-{i:02d} * "meal {i}"',
            '  Expenses:Food  1.00 USD',
            '  Assets:Cash   -1.00 USD',
            '',
        ])
    lines.extend([
        '2020-03-01 * "tail edit"',
        f'  Expenses:Food  {tail_amt} USD',
        f'  Assets:Cash   -{tail_amt} USD',
        '',
    ])
    return '\\n'.join(lines)

def run_stock():
    saved_eval = beancheck._engine.evaluate
    beancheck._engine.evaluate = lambda *a, **kw: None
    try:
        return beancheck.run_beancheck(main_path, mode="full")
    finally:
        beancheck._engine.evaluate = saved_eval

def norm(res):
    out = dict(res)
    if "general" in out and isinstance(out["general"], dict):
        g = dict(out["general"])
        for k in ("commodities", "tags", "links", "payees", "narrations"):
            if k in g and isinstance(g[k], list):
                g[k] = sorted(g[k])
        if "accounts" in g and isinstance(g["accounts"], dict):
            g["accounts"] = {
                ak: {
                    **av,
                    "balance": sorted(av.get("balance", [])),
                    "balance_incl_subaccounts": sorted(av.get("balance_incl_subaccounts", [])),
                }
                for ak, av in g["accounts"].items()
            }
        out["general"] = g
    out["errors"] = sorted(out.get("errors", []), key=lambda x: (x.get("file", ""), x.get("line", 0), x.get("message", "")))
    return out

with open(main_path, "w", encoding="utf-8") as fh:
    fh.write(main_content)
with open(txns_path, "w", encoding="utf-8") as fh:
    fh.write(make_txns("5.00"))
with open(marker_path, "w", encoding="utf-8") as fh:
    fh.write("1")

loader.initialize(False)
beancheck.install_incremental_parse_cache(stat_validate=True)

# Run 1 (cold, mutating): seed gets -1 USD + early_txn -2 USD => balance on 2020-01-04 is 97.00 USD (0 errors!)
r1 = beancheck.run_beancheck(main_path, mode="full")
s1 = run_stock()

# Run 1b (repeat with identical files, still mutating): Open.currencies must NOT accumulate duplicates!
r1b = beancheck.run_beancheck(main_path, mode="full")

# Run 2 (incremental tail edit, still mutating): cached seed/Open/Custom must be clean before plugin runs again
with open(txns_path, "w", encoding="utf-8") as fh:
    fh.write(make_txns("6.00"))
beancheck.invalidate_incremental_parse_cache([txns_path])
r2 = beancheck.run_beancheck(main_path, mode="full")
s2 = run_stock()

# Run 3 (remove marker -> plugin stops mutating): balance on 2020-01-04 is now 100.00 USD != 97.00 USD,
# and Assets:Cash currencies returns to ["USD"]!
os.remove(marker_path)
with open(txns_path, "w", encoding="utf-8") as fh:
    fh.write(make_txns("7.00"))
beancheck.invalidate_incremental_parse_cache([txns_path])
r3 = beancheck.run_beancheck(main_path, mode="full")
s3 = run_stock()

# Directly inspect _incremental_parse_cache to ensure raw parsed Open.currencies and Custom.values were never mutated
main_norm = os.path.normcase(os.path.abspath(main_path))
cached_main_entries = beancheck._incremental_parse_cache[(main_norm, None)].raw_result[0]
raw_cash_open = next(e for e in cached_main_entries if isinstance(e, beancheck.Open) and e.account == "Assets:Cash")
raw_budget_custom = next(e for e in cached_main_entries if isinstance(e, beancheck.Custom) and e.type == "budget")

print(json.dumps({
    "r1_parity": norm(r1) == norm(s1) and len(r1["errors"]) == 0,
    "r1b_parity": norm(r1b) == norm(s1) and r1b["general"]["accounts"]["Assets:Cash"]["currencies"] == ["USD", "EUR"],
    "r2_parity": norm(r2) == norm(s2) and len(r2["errors"]) == 0,
    "r3_parity": norm(r3) == norm(s3) and len(r3["errors"]) == 1 and r3["general"]["accounts"]["Assets:Cash"]["currencies"] == ["USD"],
    "parse_cache_clean": raw_cash_open.currencies == ["USD"] and len(raw_budget_custom.values) == 1,
    "pipeline_mode": beancheck._engine._state.pipeline_mode,
}))
`;

		try {
			const script = fileURLToPath(new URL('../../node/beancheck.py', import.meta.url));
			const { stdout } = await execa(process.env['BEANCOUNT_PYTHON'] ?? 'python3', [
				'-c',
				probe,
				script,
				rootPath,
			]);
			const res = JSON.parse(stdout) as Record<string, unknown>;
			expect(res).toEqual({
				r1_parity: true,
				r1b_parity: true,
				r2_parity: true,
				r3_parity: true,
				parse_cache_clean: true,
				pipeline_mode: 'two_stage',
			});
		} finally {
			await rm(rootPath, { recursive: true, force: true });
		}
	});
});
