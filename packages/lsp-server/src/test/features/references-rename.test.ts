import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ClientCapabilities, ErrorCodes, RenameFile, ResourceOperationKind } from 'vscode-languageserver';
import Parser from 'web-tree-sitter';

const positionKinds = new Map<string, string>();
const posKey = (line: number, character: number) => `${line}:${character}`;
vi.stubGlobal('__VSCODE__', false);

vi.mock('@bean-lsp/shared', () => ({
	Logger: class {
		debug() {}
		info() {}
		warn() {}
		error() {}
	},
	CustomMessages: {},
	LANGUAGE_ID: 'beancount',
}));

vi.mock('../../common/features/symbol-index', () => ({
	SymbolIndex: class {},
}));

vi.mock('../../common/utils/tag-directives', () => ({
	getTagDirectiveIndex: vi.fn(),
}));

vi.mock('../../common/features/symbol-extractors', () => {
	const SymbolType = {
		ACCOUNT_USAGE: 0,
		ACCOUNT_DEFINITION: 1,
		ACCOUNT_CLOSE: 2,
		PAYEE: 3,
		NARRATION: 4,
		COMMODITY: 5,
		TAG: 6,
		PUSHTAG: 7,
		POPTAG: 8,
		PRICE: 9,
		LINK: 10,
		CURRENCY_DEFINITION: 11,
	} as const;
	const SymbolKey = { TYPE: 's' } as const;
	return {
		SymbolType,
		SymbolKey,
		getRange: (symbol: { range: [number, number, number, number] }) => ({
			start: { line: symbol.range[0], character: symbol.range[1] },
			end: { line: symbol.range[2], character: symbol.range[3] },
		}),
	};
});

vi.mock('../../common/features/position-utils', () => ({
	getRangeAtPosition: async (_t: unknown, d: { getText(): string; offsetAt(p: { line: number; character: number }): number; positionAt(n: number): { line: number; character: number } }, p: { line: number; character: number }) => {
		const text = d.getText();
		const offset = d.offsetAt(p);
		const kind = positionKinds.get(posKey(p.line, p.character));
		if (kind === 'payee' || kind === 'narration') {
			const left = text.lastIndexOf('"', offset);
			const right = text.indexOf('"', offset);
			if (left >= 0 && right > left) {
				return { start: d.positionAt(left), end: d.positionAt(right + 1) };
			}
		}
		let start = offset;
		let end = offset;
		while (start > 0 && !/\s/.test(text[start - 1]!)) start--;
		while (end < text.length && !/\s/.test(text[end]!)) end++;
		return { start: d.positionAt(start), end: d.positionAt(end) };
	},
	getAccountAtPosition: async (_t: unknown, _d: unknown, p: { line: number; character: number }) =>
		positionKinds.get(posKey(p.line, p.character)) === 'account' ? 'Assets:Cash' : null,
	getCommodityAtPosition: async (_t: unknown, _d: unknown, p: { line: number; character: number }) =>
		positionKinds.get(posKey(p.line, p.character)) === 'commodity' ? 'USD' : null,
	getTagAtPosition: async (_t: unknown, _d: unknown, p: { line: number; character: number }) =>
		positionKinds.get(posKey(p.line, p.character)) === 'tag' ? 'oldtag' : null,
	getPushTagAtPosition: async () => null,
	getPopTagAtPosition: async () => null,
	getLinkAtPosition: async (_t: unknown, _d: unknown, p: { line: number; character: number }) =>
		positionKinds.get(posKey(p.line, p.character)) === 'link' ? 'oldlink' : null,
	getPayeeAtPosition: async (_t: unknown, _d: unknown, p: { line: number; character: number }) =>
		positionKinds.get(posKey(p.line, p.character)) === 'payee' ? 'Old Payee' : null,
	getNarrationAtPosition: async (_t: unknown, _d: unknown, p: { line: number; character: number }) =>
		positionKinds.get(posKey(p.line, p.character)) === 'narration' ? 'Old Narration' : null,
}));

import { DocumentStore } from '../../common/document-store';
import { ReferencesFeature } from '../../common/features/references';
import { RenameFeature } from '../../common/features/rename';
import { SymbolKey, SymbolType } from '../../common/features/symbol-extractors';
import { SourceSnapshotService } from '../../common/ledger/source-snapshot-service';
import { InMemoryDocumentStore, makeFakeConnection, positionAt, rangeForOccurrence } from '../utils/test-server-harness';

function makeSymbol(
	type: typeof SymbolType[keyof typeof SymbolType],
	uri: string,
	name: string,
	range: [number, number, number, number],
) {
	return { [SymbolKey.TYPE]: type, _uri: uri, name, range, kind: 1 };
}

function compact(range: { start: { line: number; character: number }; end: { line: number; character: number } }): [number, number, number, number] {
	return [range.start.line, range.start.character, range.end.line, range.end.character];
}

describe('references + rename correctness', () => {
	const uri = 'file:///main.bean';
	const text = [
		'2024-01-01 open Assets:Cash',
		'2024-01-01 commodity USD',
		'2024-01-02 * "Old Payee" "Old Narration" #oldtag ^oldlink',
		'  Assets:Cash  1 USD',
		'  Income:Salary',
	].join('\n');
	const docs = new InMemoryDocumentStore({ [uri]: text });
	const trees = { invalidateCache() {} } as never;

	const accountDef = makeSymbol(SymbolType.ACCOUNT_DEFINITION, uri, 'Assets:Cash', compact(rangeForOccurrence(text, 'Assets:Cash', 0)));
	const accountUse = makeSymbol(SymbolType.ACCOUNT_USAGE, uri, 'Assets:Cash', compact(rangeForOccurrence(text, 'Assets:Cash', 1)));
	const commodityDef = makeSymbol(SymbolType.CURRENCY_DEFINITION, uri, 'USD', compact(rangeForOccurrence(text, 'USD', 0)));
	const commodityUse = makeSymbol(SymbolType.COMMODITY, uri, 'USD', compact(rangeForOccurrence(text, 'USD', 1)));
	const tagUse = makeSymbol(SymbolType.TAG, uri, 'oldtag', compact(rangeForOccurrence(text, '#oldtag', 0)));
	const linkUse = makeSymbol(SymbolType.LINK, uri, 'oldlink', compact(rangeForOccurrence(text, '^oldlink', 0)));
	const payeeUse = makeSymbol(SymbolType.PAYEE, uri, 'Old Payee', compact(rangeForOccurrence(text, '"Old Payee"', 0)));
	const narrationUse = makeSymbol(SymbolType.NARRATION, uri, 'Old Narration', compact(rangeForOccurrence(text, '"Old Narration"', 0)));
	const all = [accountDef, accountUse, commodityDef, commodityUse, tagUse, linkUse, payeeUse, narrationUse];

	const addAsyncFileSpy = vi.fn();
	const symbolIndex = {
		async findAsync(query: Record<string, unknown>) {
			return all.filter((s) => {
				if (query[SymbolKey.TYPE] !== undefined && s[SymbolKey.TYPE] !== query[SymbolKey.TYPE]) return false;
				if (query['name'] !== undefined && s.name !== query['name']) return false;
				return true;
			});
		},
		async getAccountDefinitions() { return [accountDef]; },
		async getCommodityDefinitions() { return [commodityDef]; },
		addAsyncFile: addAsyncFileSpy,
	} as unknown as import('../../common/features/symbol-index').SymbolIndex;

	beforeEach(() => {
		positionKinds.clear();
		addAsyncFileSpy.mockReset();
	});

	it('honors includeDeclaration for account references', async () => {
		const feature = new ReferencesFeature(docs as never, trees, symbolIndex);
		const pos = positionAt(text, 'Assets:Cash', text.indexOf('Assets:Cash', text.indexOf('Assets:Cash') + 1) - text.indexOf('Assets:Cash'));
		positionKinds.set(posKey(pos.line, pos.character), 'account');
		const withoutDef = await feature.onReferences({ textDocument: { uri }, position: pos, context: { includeDeclaration: false } });
		const withDef = await feature.onReferences({ textDocument: { uri }, position: pos, context: { includeDeclaration: true } });
		expect(withoutDef).toHaveLength(1);
		expect(withDef).toHaveLength(2);
	});

	it('includes commodity definitions when includeDeclaration=true', async () => {
		const feature = new ReferencesFeature(docs as never, trees, symbolIndex);
		const secondUsdIndex = text.indexOf('USD', text.indexOf('USD') + 1);
		const pos = positionAt(text, 'USD', secondUsdIndex - text.indexOf('USD'));
		positionKinds.set(posKey(pos.line, pos.character), 'commodity');
		const refs = await feature.onReferences({ textDocument: { uri }, position: pos, context: { includeDeclaration: true } });
		expect(refs).toHaveLength(2);
	});

	it('rename preserves tag/link/payee/narration wrappers', async () => {
		const rename = new RenameFeature(docs as never, trees, symbolIndex);
		const tagPos = positionAt(text, '#oldtag', 1);
		const linkPos = positionAt(text, '^oldlink', 1);
		const payeePos = positionAt(text, 'Old Payee');
		const narrationPos = positionAt(text, 'Old Narration');
		positionKinds.set(posKey(tagPos.line, tagPos.character), 'tag');
		positionKinds.set(posKey(linkPos.line, linkPos.character), 'link');
		positionKinds.set(posKey(payeePos.line, payeePos.character), 'payee');
		positionKinds.set(posKey(narrationPos.line, narrationPos.character), 'narration');

		const tagEdit = await (rename as any).onRename({ textDocument: { uri }, position: tagPos, newName: '#newtag' });
		expect(Object.values(tagEdit.changes).flat().some((e: any) => e.newText === '#newtag')).toBe(true);
		const linkEdit = await (rename as any).onRename({ textDocument: { uri }, position: linkPos, newName: '^newlink' });
		expect(Object.values(linkEdit.changes).flat().some((e: any) => e.newText === '^newlink')).toBe(true);
		const payeeEdit = await (rename as any).onRename({ textDocument: { uri }, position: payeePos, newName: '"ACME \\"Store\\""' });
		expect(Object.values(payeeEdit.changes).flat().some((e: any) => e.newText === '"ACME \\"Store\\""')).toBe(true);
		const narrationEdit = await (rename as any).onRename({ textDocument: { uri }, position: narrationPos, newName: '"New Narration"' });
		expect(Object.values(narrationEdit.changes).flat().some((e: any) => e.newText === '"New Narration"')).toBe(true);
	});

	it('rename invalidates affected document/tree caches and does not enqueue async reindex', async () => {
		const secondaryUri = 'file:///secondary.bean';
		const removeFileSpy = vi.spyOn(docs, 'removeFile');
		const invalidateCacheSpy = vi.fn();
		const treesWithInvalidate = { invalidateCache: invalidateCacheSpy } as never;
		const rename = new RenameFeature(docs as never, treesWithInvalidate, symbolIndex);
		const tagPos = positionAt(text, '#oldtag', 1);
		positionKinds.set(posKey(tagPos.line, tagPos.character), 'tag');

		const refsSpy = vi.spyOn(ReferencesFeature.prototype, 'onReferences').mockResolvedValue([
			{ uri, range: rangeForOccurrence(text, '#oldtag', 0) },
			{
				uri: secondaryUri,
				range: {
					start: { line: 0, character: 0 },
					end: { line: 0, character: 7 },
				},
			},
		] as any);
		const defsSpy = vi.spyOn((rename as any).definitions, 'getDefinition').mockResolvedValue(null);

		try {
			const edit = await (rename as any).onRename({ textDocument: { uri }, position: tagPos, newName: '#newtag' });
			expect(edit).toBeTruthy();
			expect(removeFileSpy).toHaveBeenCalledWith(uri);
			expect(removeFileSpy).toHaveBeenCalledWith(secondaryUri);
			expect(invalidateCacheSpy).toHaveBeenCalledWith(uri);
			expect(invalidateCacheSpy).toHaveBeenCalledWith(secondaryUri);
			expect(addAsyncFileSpy).not.toHaveBeenCalled();
		} finally {
			refsSpy.mockRestore();
			defsSpy.mockRestore();
			removeFileSpy.mockRestore();
		}
	});

	describe('account documents', () => {
		const mainFile = 'file:///workspace/ledger/main.bean';
		const ledger = [
			'option "documents" "../statements"',
			'option "documents" "/archive"',
			'option "documents" "../statements/."',
		].join('\n');
		const statement = '2024-02-29 statement.pdf';
		const oldStatement = 'file:///workspace/statements/Assets/Cash/2024-02-29%20statement.pdf';
		const newStatement = 'file:///workspace/statements/Assets/Wallet/2024-02-29%20statement.pdf';
		const supportsRename = {
			documentChanges: true,
			resourceOperations: [ResourceOperationKind.Rename],
		};
		let parser: Parser;

		beforeAll(async () => {
			await Parser.init({
				wasmBinary: readFileSync(
					new URL('../../../node_modules/web-tree-sitter/tree-sitter.wasm', import.meta.url),
				),
			});
			parser = new Parser();
			parser.setLanguage(
				await Parser.Language.load(
					fileURLToPath(
						new URL('../../../../tree-sitter-beancount/tree-sitter-beancount.wasm', import.meta.url),
					),
				),
			);
		});

		function setup(workspaceEdit: NonNullable<ClientCapabilities['workspace']>['workspaceEdit'], reachable = true) {
			const { connection, listeners } = makeFakeConnection();
			const subscribe = () => ({ dispose() {} });
			const documents = new DocumentStore(Object.assign(connection, {
				onDidOpenTextDocument: subscribe,
				onDidChangeTextDocument: subscribe,
				onDidCloseTextDocument: subscribe,
				onWillSaveTextDocument: subscribe,
				onWillSaveTextDocumentWaitUntil: subscribe,
				onDidSaveTextDocument: subscribe,
			}));
			documents.setInitializeParams({ capabilities: { workspace: { workspaceEdit } } } as never);
			vi.spyOn(documents, 'retrieve').mockImplementation(uri => docs.retrieve(uri));
			const listFiles = vi.spyOn(documents, 'listDocumentFiles').mockImplementation(async directory =>
				directory.endsWith('/statements/Assets/Cash')
					? [statement, '2023-02-29 invalid date.pdf', 'notes.txt']
					: ['2024-01-01 receipt.pdf']
			);
			const findConflict = vi.spyOn(documents, 'findDocumentConflict').mockResolvedValue(null);
			const removeFile = vi.spyOn(documents, 'removeFile');
			const withParseTree = vi.fn(async (mainUri: string, visit: (tree: Parser.Tree) => unknown) => {
				expect(mainUri).toBe(mainFile);
				const tree = parser.parse(ledger);
				try {
					return visit(tree);
				} finally {
					tree.delete();
				}
			});
			const workspace = { uri: 'file:///', name: 'workspace' };
			const sources = new SourceSnapshotService(documents, workspace.uri, mainFile);
			if (reachable) {
				sources.update(mainFile, ledger + '\ninclude "../../main.bean"', undefined, 'disk');
				sources.update(uri, text, undefined, 'disk');
			}
			const feature = new RenameFeature(
				documents,
				{ invalidateCache() {}, withParseTree } as never,
				symbolIndex,
				async () => ({ id: sources.snapshot.contextId, workspace, mainFileUri: mainFile, sources }),
			);
			feature.register(connection);
			const position = positionAt(text, 'Assets:Cash', 2);
			positionKinds.set(posKey(position.line, position.character), 'account');
			const requestRename = (newName = 'Assets:Wallet') =>
				listeners['rename']![0]!({ textDocument: { uri }, position, newName });
			return { listFiles, findConflict, removeFile, requestRename, withParseTree };
		}

		it('moves dated documents from each distinct root declared in the main ledger', async () => {
			const { listFiles, findConflict, requestRename } = setup(supportsRename);
			const edit = await requestRename();
			const archiveOld = 'file:///archive/Assets/Cash/2024-01-01%20receipt.pdf';
			const archiveNew = 'file:///archive/Assets/Wallet/2024-01-01%20receipt.pdf';
			expect(listFiles.mock.calls).toEqual([
				['file:///workspace/statements/Assets/Cash'],
				['file:///archive/Assets/Cash'],
			]);
			expect(findConflict).toHaveBeenCalledExactlyOnceWith([newStatement, archiveNew]);
			expect(edit).toEqual({
				documentChanges: [
					RenameFile.create(oldStatement, newStatement, { overwrite: false }),
					RenameFile.create(archiveOld, archiveNew, { overwrite: false }),
					expect.objectContaining({ textDocument: { uri, version: null }, edits: expect.any(Array) }),
				],
			});
		});

		it.each([
			undefined,
			{ documentChanges: true },
			{ resourceOperations: [ResourceOperationKind.Rename] },
		])('falls back to a text-only edit without both client capabilities (%j)', async capability => {
			const { requestRename, listFiles, withParseTree } = setup(capability);
			expect(await requestRename()).toEqual({ changes: { [uri]: expect.any(Array) } });
			expect(listFiles).not.toHaveBeenCalled();
			expect(withParseTree).not.toHaveBeenCalled();
		});

		it('rejects the whole rename before invalidating caches when a destination exists', async () => {
			const { findConflict, removeFile, requestRename } = setup(supportsRename);
			findConflict.mockResolvedValue(newStatement);
			await expect(requestRename()).rejects.toMatchObject({
				code: ErrorCodes.InvalidParams,
				message: expect.stringContaining('/Assets/Wallet/2024-02-29 statement.pdf'),
			});
			expect(removeFile).not.toHaveBeenCalled();
		});

		it('keeps attachment lookup off for unrelated files in the same workspace', async () => {
			const { requestRename, listFiles } = setup(supportsRename, false);
			expect(await requestRename()).toEqual({ changes: { [uri]: expect.any(Array) } });
			expect(listFiles).not.toHaveBeenCalled();
		});
	});

	it('rename rejects invalid wrapper-prefixed or malformed names', async () => {
		const rename = new RenameFeature(docs as never, trees, symbolIndex);
		const tagPos = positionAt(text, '#oldtag', 1);
		const commodityPos = positionAt(text, 'USD', 1);
		const payeePos = positionAt(text, 'Old Payee');
		positionKinds.set(posKey(tagPos.line, tagPos.character), 'tag');
		positionKinds.set(posKey(commodityPos.line, commodityPos.character), 'commodity');
		positionKinds.set(posKey(payeePos.line, payeePos.character), 'payee');

		await expect((rename as any).onRename({ textDocument: { uri }, position: tagPos, newName: 'badtag' }))
			.rejects.toMatchObject({ code: ErrorCodes.InvalidParams });
		await expect((rename as any).onRename({ textDocument: { uri }, position: tagPos, newName: '#bad tag' }))
			.rejects.toMatchObject({ code: ErrorCodes.InvalidParams });
		await expect((rename as any).onRename({ textDocument: { uri }, position: commodityPos, newName: 'usd lower' }))
			.rejects.toMatchObject({ code: ErrorCodes.InvalidParams });
		await expect((rename as any).onRename({ textDocument: { uri }, position: payeePos, newName: 'bad\nname' }))
			.rejects.toMatchObject({ code: ErrorCodes.InvalidParams });
	});
});
