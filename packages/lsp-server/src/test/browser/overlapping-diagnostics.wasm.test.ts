import { createFileTree, installBeancount } from 'beancount-wasm/runtime';
// eslint-disable-next-line import-x/no-nodejs-modules -- Node hosts the WASM integration test.
import { readFile } from 'node:fs/promises';
// eslint-disable-next-line import-x/no-nodejs-modules -- Node hosts the WASM integration test.
import { fileURLToPath } from 'node:url';
import { loadPyodide } from 'pyodide';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Parser from 'web-tree-sitter';
import type { DocumentStore } from '../../common/document-store';
import { DiagnosticsFeature } from '../../common/features/diagnostics';
import type { BeancountError, BeancountFlag, RealBeancountManager } from '../../common/features/types';
import { Trees } from '../../common/trees';
import { BeancountOptionsManager } from '../../common/utils/beancount-options';
import { InMemoryDocumentStore, makeFakeConnection } from '../utils/test-server-harness';

let parser: Parser;
let query: Parser.Query;
vi.mock('@bean-lsp/shared', () => ({
	getParser: () => parser,
	Logger: class {
		debug() {}
		info() {}
		error() {}
	},
}));
vi.mock('../../common/language', () => ({
	TreeQuery: {
		getQueryByTokenName: () => ({ matches: (tree: Parser.Tree) => query.matches(tree.rootNode) }),
	},
}));

describe.runIf(process.env['BEANCOUNT_WASM_PARSE_INTEGRATION'] === '1')('overlapping transaction diagnostics', () => {
	beforeAll(async () => {
		await Parser.init({
			wasmBinary: await readFile(
				new URL('../../../node_modules/web-tree-sitter/tree-sitter.wasm', import.meta.url),
			),
		});
		const language = await Parser.Language.load(
			fileURLToPath(new URL('../../../../tree-sitter-beancount/tree-sitter-beancount.wasm', import.meta.url)),
		);
		parser = new Parser();
		parser.setLanguage(language);
		query = language.query(
			await readFile(new URL('../../common/language/queries/transaction_detail.scm', import.meta.url), 'utf8'),
		);
	});

	afterAll(() => {
		query.delete();
		parser.delete();
	});

	it.each(['v2', 'v3'] as const)('publishes three distinct problems with %s', async version => {
		const content = await readFile(new URL('../fixtures/overlapping-diagnostics.bean', import.meta.url), 'utf8');
		const pyodide = await loadPyodide();
		await installBeancount(pyodide, { version, inline: 'only' });
		createFileTree(pyodide, { root: '/work' }).reset([{ name: 'main.bean', content }]);
		pyodide.globals['set'](
			'beancheck_code',
			await readFile(new URL('../../node/beancheck.py', import.meta.url), 'utf8'),
		);
		const raw = JSON.parse(pyodide.runPython(`
import json
ns = {"__name__": "beancheck_wasm_test"}
exec(beancheck_code, ns)
result = ns["run_beancheck"]("/work/main.bean", mode="diagnostics")
json.dumps({key: result[key] for key in ("errors", "flags")})
`)) as { errors: BeancountError[]; flags: BeancountFlag[] };

		expect(raw.errors).toHaveLength(2);
		expect(raw.flags).toHaveLength(1);

		const uri = 'file:///work/main.bean';
		const documents = new InMemoryDocumentStore({ [uri]: content }) as unknown as DocumentStore;
		const trees = new Trees(documents);
		const manager = {
			isEnabled: () => true,
			getEvaluationState: () => ({ diagnosticsStatus: 'fresh', sourceRevision: 1, diagnosticsRevision: 1 }),
			getErrors: () => raw.errors,
			getFlagged: () => raw.flags,
		} as unknown as RealBeancountManager;
		const feature = new DiagnosticsFeature(documents, trees, new BeancountOptionsManager(), manager);
		const { connection, sentDiagnostics } = makeFakeConnection();
		try {
			await feature['validateAllDocuments'](connection);
			const local = sentDiagnostics.at(-1)!.diagnostics;
			expect(local.map(d => d.code).sort()).toEqual(['flagged-transaction', 'unbalanced-transaction']);

			feature['updateDiagnosticsFromBeancount']();
			await feature['validateAllDocuments'](connection);
			const published = sentDiagnostics.at(-1)!;
			expect(published.uri).toBe(uri);
			expect(published.diagnostics).toHaveLength(3);
			for (const diagnostic of published.diagnostics) {
				expect(diagnostic.source).toBe('beancount-lsp (beancheck)');
				expect(diagnostic.range.start.line).toBe(2);
			}
			for (const diagnostic of local) {
				expect(published.diagnostics.find(d => d.code === diagnostic.code)?.range).toEqual(diagnostic.range);
			}
			expect(published.diagnostics.map(d => d.message).sort()).toEqual([
				"Invalid reference to unknown account 'Expenses:Food'",
				'Transaction does not balance: (-1 USD)',
				'Transaction has flag WARNING (Lunch)',
			]);
		} finally {
			trees.dispose();
		}
	}, 30_000);
});
