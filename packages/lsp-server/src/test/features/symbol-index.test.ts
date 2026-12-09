import { describe, expect, it, vi } from 'vitest';
import { SymbolKind } from 'vscode-languageserver';

vi.mock('@bean-lsp/shared', () => ({
	Logger: class {
		debug() {}
		error() {}
	},
}));

vi.mock('../../common/language', () => ({
	TreeQuery: {
		getQueryByTokenName: vi.fn(),
	},
}));

import { type SymbolInfo, SymbolKey, SymbolType } from '../../common/features/symbol-extractors';
import { SymbolIndex } from '../../common/features/symbol-index';

function createSymbol(
	type: SymbolInfo[typeof SymbolKey.TYPE],
	name: string,
	uri: string,
	workspace?: string,
	date?: string,
): SymbolInfo {
	return {
		[SymbolKey.TYPE]: type,
		_uri: uri,
		_workspace: workspace,
		name,
		range: [0, 0, 0, name.length],
		kind: SymbolKind.Struct,
		date,
	};
}

function createIndex(symbols: SymbolInfo[]) {
	const storage = {
		findAsync: vi.fn(async (query: Record<string, unknown>) =>
			symbols.filter(symbol =>
				Object.entries(query).every(([key, value]) => symbol[key as keyof SymbolInfo] === value)
			)
		),
		removeSync: vi.fn(),
	};
	const index = new SymbolIndex(
		{} as never,
		{} as never,
		storage as never,
		{ clearOptionsForSource: vi.fn() } as never,
	);
	return { index, storage };
}

describe('SymbolIndex account completion snapshots', () => {
	it('reuses one snapshot for all documents in the same workspace', async () => {
		const workspace = 'file:///workspace';
		const symbols = [
			createSymbol(SymbolType.ACCOUNT_DEFINITION, 'Assets:Cash', `${workspace}/main.bean`, workspace),
			createSymbol(SymbolType.ACCOUNT_USAGE, 'Assets:Cash', `${workspace}/other.bean`, workspace),
		];
		const { index, storage } = createIndex(symbols);
		index.setWorkspaceFolders([workspace]);

		const first = await index.getAccountCompletionSnapshot(`${workspace}/main.bean`);
		const repeated = await Promise.all(
			Array.from(
				{ length: 99 },
				(_, offset) => index.getAccountCompletionSnapshot(`${workspace}/nested/${offset}.bean`),
			),
		);

		expect(repeated.every(snapshot => snapshot === first)).toBe(true);
		expect(first.accountsNames).toEqual(['Assets:Cash']);
		expect(first.usageCounts.get('Assets:Cash')).toBe(1);
		expect(storage.findAsync).toHaveBeenCalledTimes(3);
	});

	it('keeps snapshots isolated between workspaces', async () => {
		const firstWorkspace = 'file:///first';
		const secondWorkspace = 'file:///second';
		const { index, storage } = createIndex([
			createSymbol(SymbolType.ACCOUNT_DEFINITION, 'Assets:First', `${firstWorkspace}/main.bean`, firstWorkspace),
			createSymbol(
				SymbolType.ACCOUNT_DEFINITION,
				'Assets:Second',
				`${secondWorkspace}/main.bean`,
				secondWorkspace,
			),
		]);
		index.setWorkspaceFolders([firstWorkspace, secondWorkspace]);

		const first = await index.getAccountCompletionSnapshot(`${firstWorkspace}/main.bean`);
		const second = await index.getAccountCompletionSnapshot(`${secondWorkspace}/main.bean`);

		expect(first.accountsNames).toEqual(['Assets:First']);
		expect(second.accountsNames).toEqual(['Assets:Second']);
		expect(storage.findAsync).toHaveBeenCalledTimes(6);
	});

	it('uses exact document scopes outside configured workspaces', async () => {
		const { index, storage } = createIndex([
			createSymbol(SymbolType.ACCOUNT_DEFINITION, 'Assets:First', 'file:///first.bean'),
			createSymbol(SymbolType.ACCOUNT_DEFINITION, 'Assets:Second', 'file:///second.bean'),
		]);

		const first = await index.getAccountCompletionSnapshot('file:///first.bean');
		const firstAgain = await index.getAccountCompletionSnapshot('file:///first.bean');
		const second = await index.getAccountCompletionSnapshot('file:///second.bean');

		expect(firstAgain).toBe(first);
		expect(first.accountsNames).toEqual(['Assets:First']);
		expect(second.accountsNames).toEqual(['Assets:Second']);
		expect(storage.findAsync).toHaveBeenCalledTimes(6);
	});

	it('coalesces concurrent snapshot builds for the same scope', async () => {
		const workspace = 'file:///workspace';
		const { index, storage } = createIndex([
			createSymbol(SymbolType.ACCOUNT_DEFINITION, 'Assets:Cash', `${workspace}/main.bean`, workspace),
		]);
		index.setWorkspaceFolders([workspace]);

		const [first, second] = await Promise.all([
			index.getAccountCompletionSnapshot(`${workspace}/main.bean`),
			index.getAccountCompletionSnapshot(`${workspace}/other.bean`),
		]);

		expect(second).toBe(first);
		expect(storage.findAsync).toHaveBeenCalledTimes(3);
	});

	it('invalidates cached snapshots when indexed data is removed', async () => {
		const uri = 'file:///main.bean';
		const { index, storage } = createIndex([
			createSymbol(SymbolType.ACCOUNT_DEFINITION, 'Assets:Cash', uri),
		]);

		const first = await index.getAccountCompletionSnapshot(uri);
		index.removeFile(uri);
		const second = await index.getAccountCompletionSnapshot(uri);

		expect(second).not.toBe(first);
		expect(second.version).toBeGreaterThan(first.version);
		expect(storage.findAsync).toHaveBeenCalledTimes(6);
	});

	it('does not let an invalidated in-flight build overwrite the new snapshot', async () => {
		const uri = 'file:///main.bean';
		let releaseFirstBuild!: () => void;
		const firstBuildBlocked = new Promise<void>(resolve => {
			releaseFirstBuild = resolve;
		});
		let callCount = 0;
		const storage = {
			findAsync: vi.fn(async (query: Record<string, unknown>) => {
				const callNumber = ++callCount;
				if (callNumber <= 3) await firstBuildBlocked;
				const name = callNumber <= 3 ? 'Assets:Old' : 'Assets:New';
				return query[SymbolKey.TYPE] === SymbolType.ACCOUNT_DEFINITION
					? [createSymbol(SymbolType.ACCOUNT_DEFINITION, name, uri)]
					: [];
			}),
			removeSync: vi.fn(),
		};
		const index = new SymbolIndex(
			{} as never,
			{} as never,
			storage as never,
			{ clearOptionsForSource: vi.fn() } as never,
		);

		const staleBuild = index.getAccountCompletionSnapshot(uri);
		index.removeFile(uri);
		const current = await index.getAccountCompletionSnapshot(uri);
		releaseFirstBuild();
		const stale = await staleBuild;
		const cached = await index.getAccountCompletionSnapshot(uri);

		expect(stale.accountsNames).toEqual(['Assets:Old']);
		expect(current.accountsNames).toEqual(['Assets:New']);
		expect(cached).toBe(current);
		expect(storage.findAsync).toHaveBeenCalledTimes(6);
	});
});

describe('SymbolIndex incremental aggregates and targeted price change notifications', () => {
	it('maintains payee/narration/tag/link/commodity/account counts incrementally without full storage rescans', async () => {
		const DataStore = (await import('@bean-lsp/storage')).default;
		const { TextDocument } = await import('vscode-languageserver-textdocument');
		const { TreeQuery } = await import('../../common/language');

		const workspace1 = 'file:///w1';
		const workspace2 = 'file:///w2';
		const w1Uri = `${workspace1}/txns.bean`;
		const w2Uri = `${workspace2}/txns.bean`;

		const storage = new DataStore<SymbolInfo>();
		storage.ensureIndexAsync('_uri');
		storage.ensureIndexAsync('_workspace');
		storage.ensureIndexAsync(SymbolKey.TYPE);
		storage.ensureIndexAsync('name');
		const findSpy = vi.spyOn(storage, 'findAsync');

		const docs = new Map<string, ReturnType<typeof TextDocument.create>>();
		const treesByDoc = new Map<string, object>();

		const setDocSymbols = (uri: string, version: number, matches: Array<{ captures: Array<{ name: string; node: unknown }> }>) => {
			const doc = TextDocument.create(uri, 'beancount', version, '');
			const fakeTree = {
				id: `${uri}@${version}`,
				rootNode: { namedChildren: [] },
				_matches: matches,
			};
			docs.set(uri, doc);
			treesByDoc.set(uri, fakeTree);
		};

		const makeNode = (text: string, line = 0, extra: Record<string, unknown> = {}) => ({
			text,
			startPosition: { row: line, column: 0 },
			endPosition: { row: line, column: text.length },
			childForFieldName: () => null,
			...extra,
		});

		const makePriceNode = (amountText: string, currencyText: string, line = 0) => ({
			text: `2024-01-01 price HOOL ${amountText} ${currencyText}`,
			startPosition: { row: line, column: 0 },
			endPosition: { row: line, column: 30 },
			childForFieldName: (field: string) =>
				field === 'amount'
					? {
						text: `${amountText} ${currencyText}`,
						lastNamedChild: { type: 'currency', text: currencyText },
					}
					: null,
		});

		vi.mocked(TreeQuery.getQueryByTokenName).mockReturnValue({
			matches: async (tree: { _matches: unknown[] }) => tree._matches,
		} as never);

		const documentStore = {
			retrieve: async (uri: string) => docs.get(uri)!,
		};
		const trees = {
			withParseTree: async <T>(doc: { uri: string }, cb: (tree: unknown) => Promise<T> | T) =>
				cb(treesByDoc.get(doc.uri)),
		};

		const index = new SymbolIndex(
			documentStore as never,
			trees as never,
			storage as never,
			{ clearOptionsForSource: vi.fn(), replaceOptionsForSource: vi.fn() } as never,
		);
		index.setWorkspaceFolders([workspace1, workspace2]);

		const priceNotifications: Array<ReadonlySet<string> | null> = [];
		index.onPricesChanged((scopes) => priceNotifications.push(scopes));

		setDocSymbols(w1Uri, 1, [
			{ captures: [{ name: 'date', node: makeNode('2024-01-01') }, { name: 'account_definition', node: makeNode('Assets:Cash') }] },
			{ captures: [{ name: 'account_usage', node: makeNode('Assets:Cash') }] },
			{ captures: [{ name: 'payee', node: makeNode('"Coffee Shop"') }, { name: 'narration', node: makeNode('"Latte"') }] },
			{ captures: [{ name: 'tag', node: makeNode('#work') }] },
			{ captures: [{ name: 'link', node: makeNode('^inv-1') }] },
			{ captures: [{ name: 'currency', node: makeNode('USD') }] },
			{
				captures: [
					{ name: 'date', node: makeNode('2024-01-01') },
					{ name: 'name', node: makeNode('HOOL') },
					{ name: 'price', node: makePriceNode('100', 'USD') },
				],
			},
		]);
		setDocSymbols(w2Uri, 1, [
			{ captures: [{ name: 'date', node: makeNode('2024-01-01') }, { name: 'account_definition', node: makeNode('Assets:Bank') }] },
			{ captures: [{ name: 'payee', node: makeNode('"Grocery"') }, { name: 'narration', node: makeNode('"Apples"') }] },
		]);

		index.addSyncFile(w1Uri);
		index.addSyncFile(w2Uri);
		await index.update();

		// Initial indexing of w1 had a price; w2 did not
		expect(priceNotifications).toHaveLength(1);
		expect(priceNotifications[0]?.has(`workspace:${workspace1}`)).toBe(true);
		expect(priceNotifications[0]?.has(`workspace:${workspace2}`)).toBe(false);

		// Hydrate caches for w1 and w2
		expect(await index.getPayees(true, undefined, w1Uri)).toEqual(['Coffee Shop']);
		expect((await index.getPayeeUsageCounts(w1Uri)).get('Coffee Shop')).toBe(1);
		expect(await index.getNarrations(true, undefined, w1Uri)).toEqual(['Latte']);
		expect(await index.getTags(w1Uri)).toEqual(['work']);
		expect(await index.getLinks(w1Uri)).toEqual(['inv-1']);
		expect(await index.getCommodities(w1Uri)).toEqual(['USD']);
		const snap1Before = await index.getAccountCompletionSnapshot(w1Uri);
		const snap2Before = await index.getAccountCompletionSnapshot(w2Uri);
		expect(snap1Before.usageCounts.get('Assets:Cash')).toBe(1);

		// Subsequent reads hit memory directly with zero storage.findAsync calls
		const callsAfterHydrate = findSpy.mock.calls.length;
		await index.getPayees(true, undefined, w1Uri);
		await index.getPayeeUsageCounts(w1Uri);
		await index.getNarrations(true, undefined, w1Uri);
		await index.getNarrationUsageCounts(w1Uri);
		await index.getTags(w1Uri);
		await index.getTagUsageCounts(w1Uri);
		await index.getLinks(w1Uri);
		await index.getLinkUsageCounts(w1Uri);
		await index.getCommodities(w1Uri);
		await index.getCommodityUsageCounts(w1Uri);
		await index.getAccountCompletionSnapshot(w1Uri);
		expect(findSpy.mock.calls.length).toBe(callsAfterHydrate);

		// Edit w1 transaction (same price, same open account, updated payee/usage/tag):
		// - Must NOT trigger onPricesChanged
		// - Must update aggregates incrementally with ZERO findAsync calls
		// - Must reuse compiled accounts array on snap1 and leave snap2 completely untouched
		setDocSymbols(w1Uri, 2, [
			{ captures: [{ name: 'date', node: makeNode('2024-01-01') }, { name: 'account_definition', node: makeNode('Assets:Cash') }] },
			{ captures: [{ name: 'account_usage', node: makeNode('Assets:Cash') }] },
			{ captures: [{ name: 'account_usage', node: makeNode('Assets:Cash') }] },
			{ captures: [{ name: 'payee', node: makeNode('"Tea House"') }, { name: 'narration', node: makeNode('"Matcha"') }] },
			{ captures: [{ name: 'tag', node: makeNode('#personal') }] },
			{ captures: [{ name: 'currency', node: makeNode('USD') }] },
			{ captures: [{ name: 'currency', node: makeNode('EUR') }] },
			{
				captures: [
					{ name: 'date', node: makeNode('2024-01-01') },
					{ name: 'name', node: makeNode('HOOL') },
					{ name: 'price', node: makePriceNode('100', 'USD') },
				],
			},
		]);
		index.addSyncFile(w1Uri);
		await index.update();

		expect(priceNotifications).toHaveLength(1);
		expect(await index.getPayees(true, undefined, w1Uri)).toEqual(['Tea House']);
		expect((await index.getPayeeUsageCounts(w1Uri)).get('Coffee Shop')).toBeUndefined();
		expect((await index.getPayeeUsageCounts(w1Uri)).get('Tea House')).toBe(1);
		expect(await index.getNarrations(true, undefined, w1Uri)).toEqual(['Matcha']);
		expect(await index.getTags(w1Uri)).toEqual(['personal']);
		expect(await index.getLinks(w1Uri)).toEqual([]);
		expect((await index.getCommodities(w1Uri)).sort()).toEqual(['EUR', 'USD']);

		const snap1After = await index.getAccountCompletionSnapshot(w1Uri);
		const snap2After = await index.getAccountCompletionSnapshot(w2Uri);
		expect(snap1After.usageCounts.get('Assets:Cash')).toBe(2);
		expect(snap1After.accounts).toBe(snap1Before.accounts);
		expect(snap2After).toBe(snap2Before);
		expect(findSpy.mock.calls.length).toBe(callsAfterHydrate);

		// Now modify the price in w1 -> must fire targeted price change notification for w1 only
		setDocSymbols(w1Uri, 3, [
			{ captures: [{ name: 'date', node: makeNode('2024-01-01') }, { name: 'account_definition', node: makeNode('Assets:Cash') }] },
			{
				captures: [
					{ name: 'date', node: makeNode('2024-01-01') },
					{ name: 'name', node: makeNode('HOOL') },
					{ name: 'price', node: makePriceNode('125', 'USD') },
				],
			},
		]);
		index.addSyncFile(w1Uri);
		await index.update();
		expect(priceNotifications).toHaveLength(2);
		expect(priceNotifications[1]?.has(`workspace:${workspace1}`)).toBe(true);
		expect(priceNotifications[1]?.has(`workspace:${workspace2}`)).toBe(false);
	});
});
