import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { CancellationToken, type Diagnostic, type FoldingRange, type SemanticTokensDelta } from 'vscode-languageserver';
import { TextDocument } from 'vscode-languageserver-textdocument';
import Parser, { type Tree } from 'web-tree-sitter';

const mockState = vi.hoisted(() => ({
	parser: null as Parser | null,
	semanticTokenQuery: null as Parser.Query | null,
	transactionDetailQuery: null as Parser.Query | null,
	foldingQuery: null as Parser.Query | null,
}));

vi.mock('@bean-lsp/shared', async () => {
	const actual = await vi.importActual<typeof import('@bean-lsp/shared')>('@bean-lsp/shared');
	return {
		...actual,
		getParser: async () => mockState.parser!,
		Logger: class {
			debug() {}
			info() {}
			warn() {}
			error() {}
		},
	};
});

vi.mock('@bean-lsp/shared/parser', () => ({
	getParser: async () => mockState.parser!,
}));

vi.mock('../../common/language', () => ({
	TreeQuery: {
		getQueryByTokenName: (name: string) => ({
			matches: async (
				tree: Tree,
				startPos?: Parser.Point,
				endPos?: Parser.Point,
			) => {
				const q = name === 'semantic_tokens'
					? mockState.semanticTokenQuery!
					: name === 'transaction_detail'
					? mockState.transactionDetailQuery!
					: mockState.foldingQuery!;
				if (startPos && endPos) {
					return q.matches(tree.rootNode, startPos, endPos);
				}
				return q.matches(tree.rootNode);
			},
			captures: async (tree: Tree) => {
				const q = name === 'folding' ? mockState.foldingQuery! : mockState.semanticTokenQuery!;
				return q.captures(tree.rootNode);
			},
		}),
	},
}));

import { CodeActionFeature } from '../../common/features/code-actions';
import { reparseWithPlaceholder } from '../../common/features/completions/completion-fallback';
import { DiagnosticsFeature } from '../../common/features/diagnostics';
import { createFilterString } from '../../common/features/filter-text-utils';
import { FoldingRangeFeature } from '../../common/features/folding-ranges';
import { SemanticTokenFeature } from '../../common/features/semantic-token';
import { SourceSnapshotService } from '../../common/ledger/source-snapshot-service';
import { Trees } from '../../common/trees';
import { BeancountOptionsManager } from '../../common/utils/beancount-options';
import { getRecoverableTopLevelNodes } from '../../common/utils/top-level-nodes';

let parser: Parser;
let language: Parser.Language;

function computeSequentialEdit(
	oldDoc: TextDocument,
	range: { start: { line: number; character: number }; end: { line: number; character: number } },
	text: string,
): { newDoc: TextDocument; edit: Parser.Edit; rangeOffset: number; rangeLength: number } {
	const rangeOffset = oldDoc.offsetAt(range.start);
	const endOffset = oldDoc.offsetAt(range.end);
	const rangeLength = endOffset - rangeOffset;
	const newText = oldDoc.getText().slice(0, rangeOffset) + text + oldDoc.getText().slice(endOffset);
	const newDoc = TextDocument.create(oldDoc.uri, 'beancount', oldDoc.version + 1, newText);
	const newEndPosition = newDoc.positionAt(rangeOffset + text.length);
	const edit: Parser.Edit = {
		startIndex: rangeOffset,
		oldEndIndex: endOffset,
		newEndIndex: rangeOffset + text.length,
		startPosition: { row: range.start.line, column: range.start.character },
		oldEndPosition: { row: range.end.line, column: range.end.character },
		newEndPosition: { row: newEndPosition.line, column: newEndPosition.character },
	};
	return { newDoc, edit, rangeOffset, rangeLength };
}

function createFakeDocumentStore(initialDoc: TextDocument) {
	let doc = initialDoc;
	const change2Listeners: Array<(e: unknown) => void> = [];
	const closeListeners: Array<(e: { document: TextDocument }) => void> = [];
	return {
		get doc() {
			return doc;
		},
		retrieve: async (_uri: string) => doc,
		onDidChangeContent2: (cb: (e: unknown) => void) => {
			change2Listeners.push(cb);
			return { dispose() {} };
		},
		onDidClose: (cb: (e: { document: TextDocument }) => void) => {
			closeListeners.push(cb);
			return { dispose() {} };
		},
		applySingleEdit(
			range: { start: { line: number; character: number }; end: { line: number; character: number } },
			text: string,
		) {
			const { newDoc, edit, rangeOffset, rangeLength } = computeSequentialEdit(doc, range, text);
			doc = newDoc;
			const event = {
				document: newDoc,
				fullContent: false,
				changes: [{ range, rangeOffset, rangeLength, text }],
				sequentialEdits: [edit],
			};
			for (const cb of change2Listeners) cb(event);
			return newDoc;
		},
		applyMultiEdit(
			edits: Array<{
				range: { start: { line: number; character: number }; end: { line: number; character: number } };
				text: string;
			}>,
		) {
			const sequentialEdits: Parser.Edit[] = [];
			const changes: Array<{
				range: { start: { line: number; character: number }; end: { line: number; character: number } };
				rangeOffset: number;
				rangeLength: number;
				text: string;
			}> = [];
			let cur = doc;
			for (const item of edits) {
				const step = computeSequentialEdit(cur, item.range, item.text);
				sequentialEdits.push(step.edit);
				changes.push({
					range: item.range,
					rangeOffset: step.rangeOffset,
					rangeLength: step.rangeLength,
					text: item.text,
				});
				cur = step.newDoc;
			}
			const finalDoc = TextDocument.create(doc.uri, 'beancount', doc.version + 1, cur.getText());
			doc = finalDoc;
			const event = {
				document: finalDoc,
				fullContent: false,
				changes,
				sequentialEdits,
			};
			for (const cb of change2Listeners) cb(event);
			return finalDoc;
		},
	};
}

function generateSampleLedger(txnCount: number): string {
	const lines: string[] = [
		'2025-01-01 open Assets:Cash CNY',
		'2025-01-01 open Expenses:Food CNY',
		'2025-01-01 open Expenses:Coffee CNY',
		'',
	];
	for (let i = 0; i < txnCount; i++) {
		const day = String((i % 28) + 1).padStart(2, '0');
		lines.push(`2025-02-${day} * "商家${i}" "咖啡😀 #${i}" #tag${i % 5}`);
		lines.push(`  Expenses:Food  ${(i + 1).toFixed(2)} CNY`);
		lines.push(`  Assets:Cash  -${(i + 1).toFixed(2)} CNY`);
		lines.push('');
	}
	return lines.join('\n');
}

function applySemanticDelta(previous: number[], delta: SemanticTokensDelta): number[] {
	const result = previous.slice();
	// LSP SemanticTokensEdit positions are relative to the previous array; apply in reverse order
	const sorted = [...delta.edits].sort((a, b) => b.start - a.start);
	for (const edit of sorted) {
		result.splice(edit.start, edit.deleteCount, ...(edit.data ?? []));
	}
	return result;
}

function decodeAbsoluteTokens(data: number[]): Array<[number, number, number, number, number]> {
	const out: Array<[number, number, number, number, number]> = [];
	let line = 0;
	let char = 0;
	for (let i = 0; i < data.length; i += 5) {
		const dl = data[i]!;
		const ds = data[i + 1]!;
		line += dl;
		char = dl === 0 ? char + ds : ds;
		out.push([line, char, data[i + 2]!, data[i + 3]!, data[i + 4]!]);
	}
	return out;
}

function sortDiagnostics(diags: Diagnostic[]): Diagnostic[] {
	return [...diags].sort((a, b) =>
		a.range.start.line - b.range.start.line
		|| a.range.start.character - b.range.start.character
		|| String(a.code ?? '').localeCompare(String(b.code ?? ''))
		|| String(a.message).localeCompare(String(b.message))
	);
}

beforeAll(async () => {
	await Parser.init({
		wasmBinary: readFileSync(
			fileURLToPath(new URL('../../../node_modules/web-tree-sitter/tree-sitter.wasm', import.meta.url)),
		),
	});
	language = await Parser.Language.load(
		fileURLToPath(new URL('../../../../tree-sitter-beancount/tree-sitter-beancount.wasm', import.meta.url)),
	);
	parser = new Parser();
	parser.setLanguage(language);
	mockState.parser = parser;
	mockState.semanticTokenQuery = language.query(
		readFileSync(
			fileURLToPath(new URL('../../common/language/queries/semantic_tokens.scm', import.meta.url)),
			'utf8',
		),
	);
	mockState.transactionDetailQuery = language.query(
		readFileSync(
			fileURLToPath(new URL('../../common/language/queries/transaction_detail.scm', import.meta.url)),
			'utf8',
		),
	);
	mockState.foldingQuery = language.query(
		readFileSync(
			fileURLToPath(new URL('../../common/language/queries/folding.scm', import.meta.url)),
			'utf8',
		),
	);
});

describe('multi-change incremental parsing and TreeDelta', () => {
	it('incrementally parses multi-change notifications and computes TreeDelta', async () => {
		const uri = 'file:///multi-edit.bean';
		const initial = generateSampleLedger(30);
		const store = createFakeDocumentStore(TextDocument.create(uri, 'beancount', 1, initial));
		const trees = new Trees(store as never);

		const firstLease = await trees.acquireParseTree(store.doc);
		expect(firstLease).toBeDefined();
		firstLease!.dispose();

		// Apply two simultaneous edits in one notification (like auto-align or multi-cursor)
		const newDoc = store.applyMultiEdit([
			{
				range: { start: { line: 5, character: 17 }, end: { line: 5, character: 21 } },
				text: '99.50',
			},
			{
				range: { start: { line: 6, character: 16 }, end: { line: 6, character: 20 } },
				text: '99.50',
			},
		]);

		const secondLease = await trees.acquireParseTree(newDoc);
		expect(secondLease).toBeDefined();
		const delta = trees.getTreeDelta(secondLease!.tree);
		expect(delta).toBeDefined();
		expect(delta!.lineDelta).toBe(0);
		expect(delta!.dirtyNewStartRow).toBeLessThanOrEqual(5);
		expect(delta!.dirtyNewEndRow).toBeGreaterThanOrEqual(6);

		const fullReference = parser.parse(newDoc.getText());
		expect(secondLease!.tree.rootNode.toString()).toBe(fullReference.rootNode.toString());
		fullReference.delete();
		secondLease!.dispose();
		trees.dispose();
	});
});

describe('incremental semantic tokens, delta, and range equivalence', () => {
	it('matches full recomputation bit-for-bit across insertions, edits, deletions, and unclosed quotes', async () => {
		const uri = 'file:///sem-inc.bean';
		const initial = generateSampleLedger(60);
		const store = createFakeDocumentStore(TextDocument.create(uri, 'beancount', 1, initial));
		const trees = new Trees(store as never);
		const feature = new SemanticTokenFeature(store as never, trees);

		type FeatureInternal = {
			provideSemanticToken(
				params: { textDocument: { uri: string } },
			): Promise<{ resultId?: string; data: number[] }>;
			provideSemanticTokenDelta(params: {
				textDocument: { uri: string };
				previousResultId: string;
			}): Promise<SemanticTokensDelta | { resultId?: string; data: number[] }>;
			provideSemanticTokenRange(params: {
				textDocument: { uri: string };
				range: { start: { line: number; character: number }; end: { line: number; character: number } };
			}): Promise<{ data: number[] }>;
		};
		const f = feature as unknown as FeatureInternal;

		const verifyEquivalence = async (prevResult: { resultId?: string; data: number[] } | null) => {
			// Compute delta first if previous exists (must run before full replaces cache? No, full updates cache too,
			// so test delta against previousResultId directly!)
			if (prevResult?.resultId) {
				const deltaResp = await f.provideSemanticTokenDelta({
					textDocument: { uri },
					previousResultId: prevResult.resultId,
				});
				expect('edits' in deltaResp).toBe(true);
				const reconstructed = applySemanticDelta(prevResult.data, deltaResp as SemanticTokensDelta);

				// Compare with brand-new fresh feature (no incremental state)
				const freshTrees = new Trees(createFakeDocumentStore(store.doc) as never);
				const freshFeature = new SemanticTokenFeature(store as never, freshTrees) as unknown as FeatureInternal;
				const expectedFull = await freshFeature.provideSemanticToken({ textDocument: { uri } });
				freshTrees.dispose();

				expect(reconstructed).toEqual(expectedFull.data);
				const fullFromCache = await f.provideSemanticToken({ textDocument: { uri } });
				expect(fullFromCache.data).toEqual(expectedFull.data);

				// Also verify range query on a middle viewport slice [40..80]
				const rangeResp = await f.provideSemanticTokenRange({
					textDocument: { uri },
					range: { start: { line: 40, character: 0 }, end: { line: 80, character: 0 } },
				});
				const expectedAbs = decodeAbsoluteTokens(expectedFull.data).filter(t => t[0] >= 40 && t[0] <= 80);
				const actualRangeAbs = decodeAbsoluteTokens(rangeResp.data);
				expect(actualRangeAbs).toEqual(expectedAbs);

				return fullFromCache;
			}
			const full = await f.provideSemanticToken({ textDocument: { uri } });
			return full;
		};

		let prev = await verifyEquivalence(null);

		// 1. Edit a single amount in the middle (lineDelta = 0)
		store.applySingleEdit(
			{ start: { line: 50, character: 15 }, end: { line: 50, character: 20 } },
			'123.45',
		);
		prev = await verifyEquivalence(prev);

		// 2. Insert a brand-new 4-line transaction in the middle (lineDelta = +4)
		store.applySingleEdit(
			{ start: { line: 48, character: 0 }, end: { line: 48, character: 0 } },
			'2025-03-01 * "新商家" "新咖啡"\n  Expenses:Coffee  18.50 CNY\n  Assets:Cash  -18.50 CNY\n\n',
		);
		prev = await verifyEquivalence(prev);

		// 3. Delete two transactions (lineDelta = -8)
		store.applySingleEdit(
			{ start: { line: 20, character: 0 }, end: { line: 28, character: 0 } },
			'',
		);
		prev = await verifyEquivalence(prev);

		// 4. Introduce an unclosed string quote (syntax error affecting subsequent lines)
		store.applySingleEdit(
			{ start: { line: 100, character: 15 }, end: { line: 100, character: 15 } },
			'"unclosed',
		);
		prev = await verifyEquivalence(prev);

		// 5. Close the string quote again
		store.applySingleEdit(
			{ start: { line: 100, character: 24 }, end: { line: 100, character: 24 } },
			'" ',
		);
		await verifyEquivalence(prev);

		trees.dispose();
	});
});

describe('incremental folding ranges equivalence', () => {
	it('matches folding.scm baseline across edits and line insertions/deletions', async () => {
		const uri = 'file:///folding-inc.bean';
		const initial = generateSampleLedger(40);
		const store = createFakeDocumentStore(TextDocument.create(uri, 'beancount', 1, initial));
		const trees = new Trees(store as never);
		const feature = new FoldingRangeFeature(store as never, trees);

		const expectMatchesBaseline = async () => {
			const actual = await feature.provideFoldingRanges({ textDocument: { uri } });
			const refTree = parser.parse(store.doc.getText());
			const captures = mockState.foldingQuery!.captures(refTree.rootNode);
			const expected: FoldingRange[] = captures.map(c => ({
				startLine: c.node.startPosition.row,
				endLine: c.node.endPosition.row,
				startCharacter: c.node.startPosition.column,
				endCharacter: c.node.endPosition.column,
				kind: c.name,
			}));
			refTree.delete();
			expect(actual).toEqual(expected);
		};

		await expectMatchesBaseline();

		store.applySingleEdit(
			{ start: { line: 40, character: 0 }, end: { line: 40, character: 0 } },
			'2025-03-01 balance Assets:Cash 100.00 CNY\n\n',
		);
		await expectMatchesBaseline();

		store.applySingleEdit(
			{ start: { line: 12, character: 0 }, end: { line: 20, character: 0 } },
			'',
		);
		await expectMatchesBaseline();

		trees.dispose();
	});
});

describe('incremental local diagnostics equivalence', () => {
	it('matches full diagnostics across unbalanced, flagged, incomplete balance, and invalid root edits', async () => {
		const uri = 'file:///diag-inc.bean';
		const initial = generateSampleLedger(30);
		const store = createFakeDocumentStore(TextDocument.create(uri, 'beancount', 1, initial));
		const trees = new Trees(store as never);

		const createDiagFeature = (t: Trees) =>
			new DiagnosticsFeature(
				store as never,
				t,
				BeancountOptionsManager.getInstance(),
				undefined,
			);

		type DiagInternals = {
			computeLocalDiagnostics(
				document: TextDocument,
				token: CancellationToken,
				config: { tolerance: number; warnOnIncompleteTransaction: boolean },
			): Promise<Diagnostic[]>;
		};

		const diagConfig = { tolerance: 0.005, warnOnIncompleteTransaction: true };
		const incrementalDiag = createDiagFeature(trees) as unknown as DiagInternals;

		const expectMatchesFull = async () => {
			const actual = await incrementalDiag.computeLocalDiagnostics(store.doc, CancellationToken.None, diagConfig);

			const freshTrees = new Trees(createFakeDocumentStore(store.doc) as never);
			const freshDiag = createDiagFeature(freshTrees) as unknown as DiagInternals;
			const expected = await freshDiag.computeLocalDiagnostics(store.doc, CancellationToken.None, diagConfig);
			freshTrees.dispose();

			expect(sortDiagnostics(actual)).toEqual(sortDiagnostics(expected));
			return actual;
		};

		expect(await expectMatchesFull()).toHaveLength(0);

		// 1. Make transaction unbalanced
		store.applySingleEdit(
			{ start: { line: 21, character: 17 }, end: { line: 21, character: 21 } },
			'999.00',
		);
		const afterUnbalanced = await expectMatchesFull();
		expect(afterUnbalanced.some(d => d.code === 'unbalanced-transaction')).toBe(true);

		// 2. Insert flagged transaction + incomplete balance + invalid root account
		store.applySingleEdit(
			{ start: { line: 40, character: 0 }, end: { line: 40, character: 0 } },
			[
				'2025-03-01 ! "Flagged"',
				'  Wallet:Cash  -10.00 CNY',
				'  Expenses:Food  10.00 CNY',
				'',
				'2025-03-02 balance Assets:Cash',
				'',
			].join('\n'),
		);
		const afterMixed = await expectMatchesFull();
		expect(afterMixed.some(d => d.code === 'flagged-transaction')).toBe(true);
		expect(afterMixed.some(d => d.code === 'invalid-root-account')).toBe(true);
		expect(afterMixed.some(d => d.code === 'balance-missing-amount')).toBe(true);

		// 3. Fix the unbalanced transaction back to balanced
		store.applySingleEdit(
			{ start: { line: 21, character: 17 }, end: { line: 21, character: 23 } },
			'5.00',
		);
		await expectMatchesFull();

		trees.dispose();
	});

	it('performs full balance scan when file shrinks from >10000 lines back to <=10000 lines', async () => {
		const uri = 'file:///diag-shrink-balance.bean';
		// Incomplete balance line near the top + padding comments pushing lineCount > 10000
		const header = [
			'2025-01-01 open Assets:Cash CNY',
			'2025-01-02 balance Assets:Cash',
		];
		const padding = Array.from({ length: 10005 }, (_, i) => `; pad ${i}`);
		const initial = [...header, ...padding].join('\n');
		const store = createFakeDocumentStore(TextDocument.create(uri, 'beancount', 1, initial));
		expect(store.doc.lineCount).toBeGreaterThan(10000);

		const trees = new Trees(store as never);
		type DiagInternals = {
			computeLocalDiagnostics(
				document: TextDocument,
				token: CancellationToken,
				config: { tolerance: number; warnOnIncompleteTransaction: boolean },
			): Promise<Diagnostic[]>;
		};
		const diagConfig = { tolerance: 0.005, warnOnIncompleteTransaction: true };
		const incrementalDiag = new DiagnosticsFeature(
			store as never,
			trees,
			BeancountOptionsManager.getInstance(),
			undefined,
		) as unknown as DiagInternals;

		// Above 10,000 lines: balance scan is skipped even though tree hasError() === true
		const overLimit = await incrementalDiag.computeLocalDiagnostics(store.doc, CancellationToken.None, diagConfig);
		expect(overLimit.some(d => d.code === 'balance-missing-amount')).toBe(false);

		// Delete 20 padding lines from the tail -> file shrinks to <= 10,000 lines via incremental edit
		const tailStart = store.doc.lineCount - 20;
		store.applySingleEdit(
			{ start: { line: tailStart, character: 0 }, end: { line: store.doc.lineCount - 1, character: 20 } },
			'',
		);
		expect(store.doc.lineCount).toBeLessThanOrEqual(10000);

		// Must rescan full document and report the incomplete balance line at row 1
		const underLimit = await incrementalDiag.computeLocalDiagnostics(store.doc, CancellationToken.None, diagConfig);
		const missingBalance = underLimit.filter(d => d.code === 'balance-missing-amount');
		expect(missingBalance).toHaveLength(1);
		expect(missingBalance[0]!.range.start.line).toBe(1);

		trees.dispose();
	});
});

describe('completion fallback local window on large documents', () => {
	it('matches full reparse context detection on a >15KB ledger', async () => {
		const base = generateSampleLedger(200);
		const suffix = '2025-04-01 * "午餐"\n  Assets:';
		const fullText = base + suffix;
		expect(fullText.length).toBeGreaterThan(15000);

		const document = TextDocument.create('file:///large.bean', 'beancount', 1, fullText);
		const sourceTree = parser.parse(fullText);
		const position = document.positionAt(fullText.length);
		const logger = { debug: vi.fn() };

		const windowed = await reparseWithPlaceholder(
			logger,
			document,
			position,
			'Assets:Bank',
			'account',
			['posting'],
			sourceTree,
		);
		const withoutTree = await reparseWithPlaceholder(
			logger,
			document,
			position,
			'Assets:Bank',
			'account',
			['posting'],
		);

		expect(windowed?.ancestorTypes.has('posting')).toBe(true);
		expect(withoutTree?.ancestorTypes.has('posting')).toBe(true);
		expect(sourceTree.rootNode.text).toBe(fullText);
		sourceTree.delete();
	});
});

describe('filter-text-utils fast paths', () => {
	it('preserves ASCII tokens and single-pass Chinese pinyin tokens', () => {
		expect(createFilterString('Assets:Bank:Checking')).toBe('assets:bank:checking assets bank checking abc');
		expect(createFilterString('Expenses:Food-Coffee')).toBe('expenses:food-coffee expenses food coffee efc');

		const cn = createFilterString('Assets:支付宝');
		expect(cn).toContain('assets:支付宝');
		expect(cn).toContain('zhifubao');
		expect(cn).toContain('zfb');
	});
});

describe('CodeActionFeature O(log N) lookup', () => {
	it('finds expression calculation action without full-tree scan', async () => {
		const uri = 'file:///actions.bean';
		const text = generateSampleLedger(40) + '\n2025-04-01 * "Calc"\n  Expenses:Food  10 + 20 CNY\n  Assets:Cash\n';
		const doc = TextDocument.create(uri, 'beancount', 1, text);
		const store = createFakeDocumentStore(doc);
		const trees = new Trees(store as never);
		const feature = new CodeActionFeature(store as never, trees);

		const lines = text.split('\n');
		const targetLine = lines.findIndex(l => l.includes('10 + 20'));
		const col = lines[targetLine]!.indexOf('10 + 20');

		type CodeActionInternal = {
			onCodeAction(params: {
				textDocument: { uri: string };
				range: { start: { line: number; character: number }; end: { line: number; character: number } };
				context: { diagnostics: Diagnostic[] };
			}): Promise<Array<{ title: string }>>;
		};
		const actions = await (feature as unknown as CodeActionInternal).onCodeAction({
			textDocument: { uri },
			range: { start: { line: targetLine, character: col }, end: { line: targetLine, character: col + 7 } },
			context: { diagnostics: [] },
		});

		expect(actions.some(a => a.title.includes('Calculate expression: 10 + 20 -> 30'))).toBe(true);
		trees.dispose();
	});
});

describe('SourceSnapshotService incremental include graph cache', () => {
	it('reuses includeGraph and reachableUris when includes do not change, and updates when they do', async () => {
		const root = 'file:///ledger';
		const main = `${root}/main.bean`;
		const sub1 = `${root}/sub1.bean`;
		const sub2 = `${root}/sub2.bean`;

		const docs = new Map<string, TextDocument>([
			[main, TextDocument.create(main, 'beancount', 1, 'include "sub1.bean"\n2025-01-01 open Assets:Cash\n')],
			[sub1, TextDocument.create(sub1, 'beancount', 1, '2025-01-01 open Expenses:Food\n')],
			[sub2, TextDocument.create(sub2, 'beancount', 1, '2025-01-01 open Income:Salary\n')],
		]);
		const fakeStore = {
			retrieve: async (u: string) => docs.get(u)!,
			isOpen: (u: string) => u === main,
		};

		const service = new SourceSnapshotService(fakeStore as never, root, main);
		const s1 = await service.reset([main, sub1, sub2]);
		expect(s1.reachableUris).toEqual(new Set([main, sub1]));

		// Edit a non-include line in sub1
		service.update(sub1, '2025-01-01 open Expenses:Food CNY\n', 2, 'open-buffer');
		const s2 = service.snapshot;
		expect(s2.includeGraph).toBe(s1.includeGraph);
		expect(s2.reachableUris).toBe(s1.reachableUris);

		// Now add an include in main
		service.update(main, 'include "sub1.bean"\ninclude "sub2.bean"\n', 2, 'open-buffer');
		const s3 = service.snapshot;
		expect(s3.includeGraph).not.toBe(s1.includeGraph);
		expect(s3.reachableUris).toEqual(new Set([main, sub1, sub2]));
	});
});

describe('Org/Markdown section container support', () => {
	function generateSectionedLedger(txnCount: number): string {
		const lines: string[] = [
			'* Setup',
			'option "operating_currency" "CNY"',
			'include "accounts.bean"',
			'2025-01-01 open Assets:Bank:Checking CNY',
			'2025-01-01 open Expenses:Food CNY',
			'2025-01-01 open Equity:Opening-Balances CNY',
			'2025-01-02 pad Assets:Bank:Checking Equity:Opening-Balances',
			'2025-01-03 balance Assets:Bank:Checking 1000.00 CNY',
			'',
			'* 2025 Ledger',
			'** Q1 Transactions',
		];
		for (let i = 0; i < txnCount; i++) {
			const month = String((i % 3) + 1).padStart(2, '0');
			const day = String((i % 28) + 1).padStart(2, '0');
			lines.push(`2025-${month}-${day} * "Merchant ${i}" "Item ${i}"`);
			lines.push(`  Expenses:Food  ${(i + 1).toFixed(2)} CNY`);
			lines.push(`  Assets:Bank:Checking  -${(i + 1).toFixed(2)} CNY`);
			lines.push('');
		}
		lines.push('## Summary');
		lines.push('2025-04-01 * "Calc"');
		lines.push('  Expenses:Food  10 + 20 CNY');
		lines.push('  Assets:Bank:Checking  -30 CNY');
		lines.push('');
		return lines.join('\n');
	}

	it('getRecoverableTopLevelNodes discovers directives nested inside Org/Markdown sections', () => {
		const text = generateSectionedLedger(5);
		const tree = parser.parse(text);

		expect(getRecoverableTopLevelNodes(tree, 'option').length).toBe(1);
		expect(getRecoverableTopLevelNodes(tree, 'include').length).toBe(1);
		expect(getRecoverableTopLevelNodes(tree, 'open').length).toBe(3);
		expect(getRecoverableTopLevelNodes(tree, 'pad').length).toBe(1);
		expect(getRecoverableTopLevelNodes(tree, 'balance').length).toBe(1);
		expect(getRecoverableTopLevelNodes(tree, 'transaction').length).toBe(6);

		tree.delete();
	});

	it('keeps TreeDelta tight and preserves Folding/SemanticTokens/Diagnostics equivalence inside nested sections', async () => {
		const uri = 'file:///sectioned-incremental.bean';
		const initialText = generateSectionedLedger(60);
		const store = createFakeDocumentStore(TextDocument.create(uri, 'beancount', 1, initialText));
		const trees = new Trees(store as never);

		const folding = new FoldingRangeFeature(store as never, trees);
		type SemanticInternal = {
			provideSemanticToken(
				params: { textDocument: { uri: string } },
			): Promise<{ resultId?: string; data: number[] }>;
		};
		type DiagInternals = {
			computeLocalDiagnostics(
				document: TextDocument,
				token: CancellationToken,
				config: { tolerance: number; warnOnIncompleteTransaction: boolean },
			): Promise<Diagnostic[]>;
		};
		const semantic = new SemanticTokenFeature(store as never, trees) as unknown as SemanticInternal;
		const diagConfig = { tolerance: 0.005, warnOnIncompleteTransaction: true };
		const diagnostics = new DiagnosticsFeature(
			store as never,
			trees,
			BeancountOptionsManager.getInstance(),
			undefined,
		) as unknown as DiagInternals;

		// Warm all caches on initial version
		const initialFold = await folding.provideFoldingRanges({ textDocument: { uri } });
		const fullFoldTree = parser.parse(initialText);
		const expectedInitialFold = mockState.foldingQuery!.captures(fullFoldTree.rootNode).map(c => ({
			startLine: c.node.startPosition.row,
			endLine: c.node.endPosition.row,
			startCharacter: c.node.startPosition.column,
			endCharacter: c.node.endPosition.column,
			kind: 'folding',
		}));
		expect(initialFold).toEqual(expectedInitialFold);
		fullFoldTree.delete();

		await semantic.provideSemanticToken({ textDocument: { uri } });
		expect(await diagnostics.computeLocalDiagnostics(store.doc, CancellationToken.None, diagConfig)).toHaveLength(
			0,
		);

		// Edit a transaction deep inside `** Q1 Transactions` (creating an unbalanced txn + adding a line)
		const lines = initialText.split('\n');
		const midLine = lines.findIndex(l => l.includes('"Merchant 30"'));
		expect(midLine).toBeGreaterThan(100);

		store.applySingleEdit(
			{ start: { line: midLine + 1, character: 0 }, end: { line: midLine + 1, character: 0 } },
			'  Expenses:Food  1.00 CNY\n',
		);

		// Verify TreeDelta stayed localized to the edited transaction rather than expanding to the whole section
		const delta = await trees.withParseTree(store.doc, tree => trees.getTreeDelta(tree));
		expect(delta).toBeDefined();
		expect(delta!.dirtyNewEndRow - delta!.dirtyNewStartRow).toBeLessThan(10);
		expect(delta!.lineDelta).toBe(1);

		// 1. Folding ranges equivalence
		const incFold = await folding.provideFoldingRanges({ textDocument: { uri } });
		const freshTree = parser.parse(store.doc.getText());
		const expectedFold = mockState.foldingQuery!.captures(freshTree.rootNode).map(c => ({
			startLine: c.node.startPosition.row,
			endLine: c.node.endPosition.row,
			startCharacter: c.node.startPosition.column,
			endCharacter: c.node.endPosition.column,
			kind: 'folding',
		}));
		expect(incFold).toEqual(expectedFold);
		freshTree.delete();

		// 2. Semantic tokens equivalence
		const incTokens = await semantic.provideSemanticToken({ textDocument: { uri } });
		const freshStore = createFakeDocumentStore(store.doc);
		const freshTrees = new Trees(freshStore as never);
		const freshSemantic = new SemanticTokenFeature(freshStore as never, freshTrees) as unknown as SemanticInternal;
		const freshTokens = await freshSemantic.provideSemanticToken({ textDocument: { uri } });
		expect(incTokens.data).toEqual(freshTokens.data);

		// 3. Diagnostics equivalence
		const incDiags = await diagnostics.computeLocalDiagnostics(store.doc, CancellationToken.None, diagConfig);
		const freshDiagnostics = new DiagnosticsFeature(
			freshStore as never,
			freshTrees,
			BeancountOptionsManager.getInstance(),
			undefined,
		) as unknown as DiagInternals;
		const freshDiags = await freshDiagnostics.computeLocalDiagnostics(
			store.doc,
			CancellationToken.None,
			diagConfig,
		);
		expect(sortDiagnostics(incDiags)).toEqual(sortDiagnostics(freshDiags));
		expect(incDiags.some(d => typeof d.message === 'string' && d.message.includes('does not balance'))).toBe(true);

		trees.dispose();
		freshTrees.dispose();
	});

	it('CodeActionFeature finds normalize and expression actions inside nested sections', async () => {
		const uri = 'file:///sectioned-actions.bean';
		const text = generateSectionedLedger(10)
			+ '2025-04-02 * "NormalizeMe"\n  Expenses:Food  10 CNY\n  Assets:Bank:Checking  -10.00 CNY\n';
		const store = createFakeDocumentStore(TextDocument.create(uri, 'beancount', 1, text));
		const trees = new Trees(store as never);
		const feature = new CodeActionFeature(store as never, trees);

		type CodeActionInternal = {
			onCodeAction(params: {
				textDocument: { uri: string };
				range: { start: { line: number; character: number }; end: { line: number; character: number } };
				context: { diagnostics: Diagnostic[] };
			}): Promise<Array<{ title: string }>>;
		};

		const lines = text.split('\n');
		const txnLine = lines.findIndex(l => l.includes('"NormalizeMe"'));
		const normalizeActions = await (feature as unknown as CodeActionInternal).onCodeAction({
			textDocument: { uri },
			range: { start: { line: txnLine + 1, character: 2 }, end: { line: txnLine + 1, character: 10 } },
			context: { diagnostics: [] },
		});
		expect(normalizeActions.some(a => a.title === 'Normalize amounts in transaction')).toBe(true);

		const calcLine = lines.findIndex(l => l.includes('10 + 20'));
		const calcCol = lines[calcLine]!.indexOf('10 + 20');
		const calcActions = await (feature as unknown as CodeActionInternal).onCodeAction({
			textDocument: { uri },
			range: { start: { line: calcLine, character: calcCol }, end: { line: calcLine, character: calcCol + 7 } },
			context: { diagnostics: [] },
		});
		expect(calcActions.some(a => a.title.includes('Calculate expression: 10 + 20 -> 30'))).toBe(true);

		trees.dispose();
	});

	it('completion fallback extracts a local AST window inside a large Org section', async () => {
		const text = generateSectionedLedger(80) + '2025-05-01 * "Incomplete"\n  Exp';
		expect(text.length).toBeGreaterThan(4000);
		const document = TextDocument.create('file:///sectioned-completion.bean', 'beancount', 1, text);
		const sourceTree = parser.parse(text);
		const position = document.positionAt(text.length);
		const logger = { debug: vi.fn() };

		const result = await reparseWithPlaceholder(
			logger,
			document,
			position,
			'Assets:Bank',
			'account',
			['posting'],
			sourceTree,
		);
		expect(result?.ancestorTypes.has('posting')).toBe(true);
		sourceTree.delete();
	});
});
