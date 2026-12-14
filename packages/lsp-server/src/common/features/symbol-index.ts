import { CancellationTokenSource } from 'vscode-languageserver';
import type { TextDocument } from 'vscode-languageserver-textdocument';
import type { Tree } from 'web-tree-sitter';
import { isInteresting, parallel, StopWatch } from '../common';
import type { DocumentStore } from '../document-store';
import type { StorageInstance } from '../startServer';
import type { Trees } from '../trees';
import { getSymbolsFromTree, type SymbolInfo, SymbolKey, SymbolType } from './symbol-extractors';

import { Logger } from '@bean-lsp/shared';
import { LRUMapWithDelete as LRUMap } from 'mnemonist';
import type { BeancountOptionsManager, SupportedOption } from '../utils/beancount-options';
import { globalEventBus, GlobalEvents } from '../utils/event-bus';
import type { SwrOptions } from '../utils/swr';
import { getRecoverableTopLevelNodes } from '../utils/top-level-nodes';
import { isUriWithin, normalizeUri } from '../utils/workspace-uri';
import { createAsciiFilterText, createFilterString } from './filter-text-utils';

type SymbolTypeValue = typeof SymbolType[keyof typeof SymbolType];

const AGGREGATED_SYMBOL_TYPES: ReadonlySet<SymbolTypeValue> = new Set([
	SymbolType.ACCOUNT_USAGE,
	SymbolType.ACCOUNT_DEFINITION,
	SymbolType.PAYEE,
	SymbolType.NARRATION,
	SymbolType.COMMODITY,
	SymbolType.TAG,
	SymbolType.LINK,
]);

class Queue {
	private readonly _queue = new Set<string>();

	enqueue(uri: string): void {
		if (isInteresting(uri) && !this._queue.has(uri)) {
			this._queue.add(uri);
		}
	}

	dequeue(uri: string): void {
		this._queue.delete(uri);
	}

	consume(n: number | undefined, filter: (uri: string) => boolean): string[] {
		if (n === undefined) {
			n = this._queue.size;
		}
		const result: string[] = [];
		for (const uri of this._queue) {
			if (!filter(uri)) {
				continue;
			}
			this._queue.delete(uri);
			if (result.push(uri) >= n) {
				break;
			}
		}
		return result;
	}
}

export type CompiledAccountCandidate = {
	name: string;
	partsRaw: string[];
	partsLower: string[];
	rootLower: string;
	segmentInitialsLower: string;
	segmentAcronymsLower?: string[];
};

export type FilterTextMeta = {
	filterText: string;
	lower: string;
	tokensLower: string[];
};

export type AccountCompletionSnapshot = {
	version: number;
	accountsNames: string[];
	accounts: CompiledAccountCandidate[];
	usageCounts: Map<string, number>;
	closedAccounts: Map<string, string>;
};

type AccountCompletionSnapshotCacheEntry = {
	version: number;
	hasAccountDefinitions: boolean;
	snapshot?: AccountCompletionSnapshot;
	buildPromise?: Promise<AccountCompletionSnapshot>;
};

type TypeAggregateEntry = {
	version: number;
	counts?: Map<string, number>;
	uniqueNames?: string[];
	buildPromise?: Promise<Map<string, number>>;
};

type ClosedAccountsCacheEntry = {
	version: number;
	closedAccounts?: Map<string, string>;
	buildPromise?: Promise<Map<string, string>>;
};

type FileSymbolSummary = {
	workspace: string | undefined;
	countsByType: Map<SymbolTypeValue, Map<string, number>>;
	hasAccountClose: boolean;
	hasPrices: boolean;
	priceSignature: string;
};

function buildFileSymbolSummary(symbols: readonly SymbolInfo[], workspace: string | undefined): FileSymbolSummary {
	const countsByType = new Map<SymbolTypeValue, Map<string, number>>();
	let hasAccountClose = false;
	const priceParts: string[] = [];

	for (let i = 0; i < symbols.length; i++) {
		const sym = symbols[i]!;
		const type = sym[SymbolKey.TYPE];
		if (AGGREGATED_SYMBOL_TYPES.has(type)) {
			let typeMap = countsByType.get(type);
			if (!typeMap) {
				typeMap = new Map<string, number>();
				countsByType.set(type, typeMap);
			}
			typeMap.set(sym.name, (typeMap.get(sym.name) ?? 0) + 1);
		} else if (type === SymbolType.ACCOUNT_CLOSE) {
			hasAccountClose = true;
		} else if (type === SymbolType.PRICE) {
			priceParts.push(`${sym.date ?? ''}\0${sym.name}\0${sym.priceAmount ?? ''}\0${sym.priceCurrency ?? ''}`);
		}
	}

	return {
		workspace,
		countsByType,
		hasAccountClose,
		hasPrices: priceParts.length > 0,
		priceSignature: priceParts.length > 0 ? priceParts.join('\n') : '',
	};
}

function applyCountMapDelta(
	target: Map<string, number>,
	removed: Map<string, number> | undefined,
	added: Map<string, number> | undefined,
): boolean {
	let changed = false;
	if (removed) {
		for (const [name, delta] of removed.entries()) {
			const addedCount = added?.get(name) ?? 0;
			const net = addedCount - delta;
			if (net === 0) continue;
			const next = (target.get(name) ?? 0) + net;
			if (next <= 0) {
				if (target.delete(name)) changed = true;
			} else {
				target.set(name, next);
				changed = true;
			}
		}
	}
	if (added) {
		for (const [name, delta] of added.entries()) {
			if (removed?.has(name)) continue;
			if (delta <= 0) continue;
			target.set(name, (target.get(name) ?? 0) + delta);
			changed = true;
		}
	}
	return changed;
}

function mapsHaveDifferentCounts(
	left: Map<string, number> | undefined,
	right: Map<string, number> | undefined,
): boolean {
	if (left === right) return false;
	const leftSize = left?.size ?? 0;
	const rightSize = right?.size ?? 0;
	if (leftSize !== rightSize) return true;
	if (leftSize === 0) return false;
	for (const [key, value] of left!.entries()) {
		if (right!.get(key) !== value) return true;
	}
	return false;
}

function computeSegmentAcronymLower(segmentRaw: string): string {
	let out = '';
	for (let i = 0; i < segmentRaw.length; i++) {
		const code = segmentRaw.charCodeAt(i);
		if ((code >= 0x41 && code <= 0x5A) || (code >= 0x30 && code <= 0x39)) {
			out += segmentRaw[i]!.toLowerCase();
		}
	}
	return out;
}

function compileAccountCandidates(accountsNames: readonly string[]): CompiledAccountCandidate[] {
	return accountsNames.map((name) => {
		const partsRaw = name.split(':');
		const partsLower = partsRaw.map((p) => p.toLowerCase());
		return {
			name,
			partsRaw,
			partsLower,
			rootLower: partsLower[0] || '',
			segmentInitialsLower: partsLower.map(part => part[0] || '').join(''),
			segmentAcronymsLower: partsRaw.map(computeSegmentAcronymLower),
		};
	});
}

export class SymbolIndex {
	private logger = new Logger('index');
	private workspaceUris: string[] = [];
	private readonly indexedTrees = new WeakSet<Tree>();
	private readonly indexedUris = new Map<string, string>();

	constructor(
		private readonly _documents: DocumentStore,
		private readonly _trees: Trees,
		private readonly _symbolInfoStorage: StorageInstance<SymbolInfo>,
		private readonly _optionsManager: BeancountOptionsManager,
	) {}

	setWorkspaceFolders(workspaceUris: readonly string[]): void {
		this.workspaceUris = [...workspaceUris].sort((left, right) =>
			normalizeUri(right).length - normalizeUri(left).length
		);
		this.invalidateAllAggregates();
		this.notifyPricesChanged(null);
	}

	getWorkspaceForUri(uri: string): string | undefined {
		return this.workspaceUris.find(workspaceUri => isUriWithin(uri, workspaceUri));
	}

	findAsync(query: Record<string, unknown>, scopeUri?: string): Promise<SymbolInfo[]> {
		const workspace = scopeUri ? this.getWorkspaceForUri(scopeUri) : undefined;
		const scopedQuery = workspace
			? { ...query, _workspace: workspace }
			: scopeUri
			? { ...query, _uri: scopeUri }
			: query;
		return this._symbolInfoStorage.findAsync(scopedQuery) as Promise<
			SymbolInfo[]
		>;
	}

	private readonly _syncQueue = new Queue();
	private readonly _asyncQueue = new Queue();

	// Pinyin filter configuration
	private _enablePinyin: boolean = true;

	// LRU cache for text to filter text & pre-tokenized metadata (sized for large ledgers)
	private readonly _filterTextCache = new LRUMap<string, FilterTextMeta>(16384);

	// Incremental per-file summaries & scoped aggregate caches
	private readonly _fileSummaries = new Map<string, FileSymbolSummary>();
	private _aggregateMutationVersion = 0;
	private readonly _typeAggregates = new Map<string, Map<SymbolTypeValue, TypeAggregateEntry>>();
	private readonly _closedAccountsCache = new Map<string, ClosedAccountsCacheEntry>();

	private _accountCompletionSnapshotVersionSource = 0;
	private readonly _accountCompletionSnapshots = new Map<string, AccountCompletionSnapshotCacheEntry>();

	// Fine-grained price revision tracking & listeners (for PriceMap)
	private _globalPriceRevision = 0;
	private readonly _scopePriceRevisions = new Map<string, number>();
	private readonly _priceChangeListeners = new Set<(scopeKeys: ReadonlySet<string> | null) => void>();

	public onPricesChanged(listener: (scopeKeys: ReadonlySet<string> | null) => void): () => void {
		this._priceChangeListeners.add(listener);
		return () => {
			this._priceChangeListeners.delete(listener);
		};
	}

	public getPriceRevision(scopeUri?: string): number {
		if (!scopeUri) return this._globalPriceRevision;
		const scopeKey = this.getScopeCacheKey(scopeUri);
		return this._scopePriceRevisions.get(scopeKey) ?? this._globalPriceRevision;
	}

	public getAggregateMutationVersion(): number {
		return this._aggregateMutationVersion;
	}

	public hasPricesInFile(uri: string): boolean {
		return this._fileSummaries.get(uri)?.hasPrices ?? false;
	}

	private notifyPricesChanged(scopeKeys: ReadonlySet<string> | null): void {
		this._globalPriceRevision++;
		if (scopeKeys === null) {
			for (const key of this._scopePriceRevisions.keys()) {
				this._scopePriceRevisions.set(key, this._globalPriceRevision);
			}
		} else {
			for (const key of scopeKeys) {
				this._scopePriceRevisions.set(key, this._globalPriceRevision);
			}
		}
		for (const listener of this._priceChangeListeners) {
			try {
				listener(scopeKeys);
			} catch (error) {
				this.logger.error(`Price change listener failed: ${error}`);
			}
		}
	}

	addSyncFile(uri: string): void {
		this._syncQueue.enqueue(uri);
	}

	addAsyncFile(uri: string): void {
		this._asyncQueue.enqueue(uri);
	}

	removeFile(uri: string): void {
		const key = normalizeUri(uri);
		uri = this.indexedUris.get(key) ?? uri;
		this.indexedUris.delete(key);
		this._syncQueue.dequeue(uri);
		this._asyncQueue.dequeue(uri);
		this._symbolInfoStorage.removeSync({ _uri: uri });
		this._optionsManager.clearOptionsForSource(key);

		const oldSummary = this._fileSummaries.get(uri);
		if (oldSummary) {
			this._fileSummaries.delete(uri);
			this.applyFileSummaryDelta(uri, oldSummary, undefined);
		} else {
			// Fallback for callers/tests that populate storage without going through _doIndex
			this.invalidateAllAggregates();
			this.notifyPricesChanged(null);
		}
	}

	private invalidateAllAggregates(): void {
		this._aggregateMutationVersion++;
		this._typeAggregates.clear();
		this._closedAccountsCache.clear();
		this._accountCompletionSnapshotVersionSource++;
		this._accountCompletionSnapshots.clear();
	}

	private applyFileSummaryDelta(
		uri: string,
		oldSummary: FileSymbolSummary | undefined,
		newSummary: FileSymbolSummary | undefined,
	): void {
		this._aggregateMutationVersion++;
		const mutationVersion = this._aggregateMutationVersion;

		const oldWorkspace = oldSummary?.workspace;
		const newWorkspace = newSummary?.workspace;

		// Build list of (scopeKey, removedSummary, addedSummary) tuples affected by this file update
		const scopeDeltas: Array<{
			scopeKey: string;
			removed: FileSymbolSummary | undefined;
			added: FileSymbolSummary | undefined;
		}> = [
			{ scopeKey: 'global', removed: oldSummary, added: newSummary },
			{ scopeKey: `uri:${uri}`, removed: oldSummary, added: newSummary },
		];
		if (oldWorkspace && oldWorkspace === newWorkspace) {
			scopeDeltas.push({ scopeKey: `workspace:${oldWorkspace}`, removed: oldSummary, added: newSummary });
		} else {
			if (oldWorkspace) {
				scopeDeltas.push({ scopeKey: `workspace:${oldWorkspace}`, removed: oldSummary, added: undefined });
			}
			if (newWorkspace) {
				scopeDeltas.push({ scopeKey: `workspace:${newWorkspace}`, removed: undefined, added: newSummary });
			}
		}

		// Apply incremental deltas per affected scope
		for (let i = 0; i < scopeDeltas.length; i++) {
			const { scopeKey, removed, added } = scopeDeltas[i]!;
			this.applyScopeDelta(scopeKey, removed, added, mutationVersion);
		}

		// Notify PriceMap only when price entries actually changed (or workspace ownership of prices changed)
		const pricesChanged = (oldSummary?.priceSignature ?? '') !== (newSummary?.priceSignature ?? '')
			|| (oldWorkspace !== newWorkspace && Boolean(oldSummary?.hasPrices || newSummary?.hasPrices));
		if (pricesChanged) {
			const affectedPriceScopes = new Set<string>(['global', `uri:${uri}`]);
			if (oldWorkspace) affectedPriceScopes.add(`workspace:${oldWorkspace}`);
			if (newWorkspace) affectedPriceScopes.add(`workspace:${newWorkspace}`);
			this.notifyPricesChanged(affectedPriceScopes);
		}
	}

	private applyScopeDelta(
		scopeKey: string,
		removed: FileSymbolSummary | undefined,
		added: FileSymbolSummary | undefined,
		mutationVersion: number,
	): void {
		const scopeTypes = this._typeAggregates.get(scopeKey);
		if (scopeTypes && scopeTypes.size > 0) {
			const touchedTypes = new Set<SymbolTypeValue>();
			if (removed) {
				for (const type of removed.countsByType.keys()) touchedTypes.add(type);
			}
			if (added) {
				for (const type of added.countsByType.keys()) touchedTypes.add(type);
			}

			for (const type of touchedTypes) {
				const entry = scopeTypes.get(type);
				if (!entry) continue;
				const removedMap = removed?.countsByType.get(type);
				const addedMap = added?.countsByType.get(type);
				if (!mapsHaveDifferentCounts(removedMap, addedMap)) continue;

				if (entry.counts) {
					const changed = applyCountMapDelta(entry.counts, removedMap, addedMap);
					if (changed) {
						entry.uniqueNames = undefined;
						entry.version = mutationVersion;
					}
				} else if (entry.buildPromise) {
					// In-flight build may have seen stale storage; mark dirty so it will not be cached
					entry.version = mutationVersion;
					scopeTypes.delete(type);
				}
			}
		}

		const closeChanged = Boolean(removed?.hasAccountClose || added?.hasAccountClose);
		if (closeChanged) {
			this._closedAccountsCache.delete(scopeKey);
		}

		const snapEntry = this._accountCompletionSnapshots.get(scopeKey);
		if (snapEntry) {
			const defChanged = mapsHaveDifferentCounts(
				removed?.countsByType.get(SymbolType.ACCOUNT_DEFINITION),
				added?.countsByType.get(SymbolType.ACCOUNT_DEFINITION),
			);
			const usageChanged = mapsHaveDifferentCounts(
				removed?.countsByType.get(SymbolType.ACCOUNT_USAGE),
				added?.countsByType.get(SymbolType.ACCOUNT_USAGE),
			);

			if (defChanged || usageChanged || closeChanged) {
				if (
					snapEntry.snapshot
					&& !defChanged
					&& !closeChanged
					&& snapEntry.hasAccountDefinitions
				) {
					// Fast path: only ACCOUNT_USAGE counts changed; reuse compiled accounts list & closedAccounts
					const nextUsageCounts = new Map(snapEntry.snapshot.usageCounts);
					const usageMutated = applyCountMapDelta(
						nextUsageCounts,
						removed?.countsByType.get(SymbolType.ACCOUNT_USAGE),
						added?.countsByType.get(SymbolType.ACCOUNT_USAGE),
					);
					if (usageMutated) {
						const nextVersion = ++this._accountCompletionSnapshotVersionSource;
						snapEntry.version = nextVersion;
						snapEntry.snapshot = {
							version: nextVersion,
							accountsNames: snapEntry.snapshot.accountsNames,
							accounts: snapEntry.snapshot.accounts,
							usageCounts: nextUsageCounts,
							closedAccounts: snapEntry.snapshot.closedAccounts,
						};
					}
				} else {
					this._accountCompletionSnapshotVersionSource++;
					this._accountCompletionSnapshots.delete(scopeKey);
				}
			}
		}
	}

	/**
	 * Sets whether Chinese pinyin fuzzy filter is enabled for completions.
	 * This affects precomputed filter text for symbols.
	 * @param enablePinyin Whether to enable pinyin filtering
	 */
	setEnablePinyin(enablePinyin: boolean): void {
		if (this._enablePinyin !== enablePinyin) {
			this._enablePinyin = enablePinyin;
			// Clear the filter text cache when configuration changes
			this._filterTextCache.clear();
			this.logger.debug(`Pinyin filter setting changed to: ${enablePinyin}, cache cleared`);
		}
	}

	async consume(): Promise<void> {
		const uris = this._syncQueue.consume(50, () => {
			return true;
		});

		await Promise.all(uris.map((uri) => this._createIndexTask(uri)()));
	}
	public async update(): Promise<void> {
		await this._currentUpdate;
		const uris = this._syncQueue.consume(undefined, () => true);
		this._currentUpdate = this._doUpdate(uris, false);
		return this._currentUpdate;
	}

	private _currentUpdate: Promise<void> | undefined;

	public async initFiles(_uris: string[]): Promise<void> {
		const uris = new Set(_uris);
		this.logger.debug(`[index] initializing index for ${uris.size} files.`);

		const firstUri = uris.values().next().value as string | undefined;
		if (firstUri) {
			this.addSyncFile(firstUri);
		}
		for (const uri of uris) {
			this.addAsyncFile(uri);
		}
	}

	public async unleashFiles(_suffixes: string[]): Promise<void> {
		await this.update();

		// async update all files that were taken from cache
		const asyncUpdate = async () => {
			const uris = this._asyncQueue.consume(10, () => true);
			if (uris.length === 0) {
				return;
			}
			await this._doUpdate(uris, true);
			await yieldToMain();
			asyncUpdate();
		};
		asyncUpdate();
	}

	private async _doUpdate(uris: string[], async: boolean): Promise<void> {
		if (uris.length !== 0) {
			// schedule a new task to update the cache for changed uris
			const sw = new StopWatch();
			const tasks = uris.map(this._createIndexTask, this);
			const stats = await parallel(tasks, 10, new CancellationTokenSource().token);

			let totalRetrieve = 0;
			let totalIndex = 0;
			for (const stat of stats) {
				totalRetrieve += stat.durationRetrieve;
				totalIndex += stat.durationIndex;
			}
			this.logger.debug(
				`[index] (${async ? 'async' : 'sync'}) added ${uris.length} files ${sw.elapsed()}ms (retrieval: ${
					Math.round(totalRetrieve)
				}ms, indexing: ${Math.round(totalIndex)}ms) (files: ${uris.map(String).join(', ')})`,
			);
			globalEventBus.emit(GlobalEvents.IndexTimeConsumed, {
				durationRetrieve: totalRetrieve,
				durationIndex: totalIndex,
				totalTime: totalIndex + totalRetrieve,
			});
		}
	}

	private _createIndexTask(uri: string): () => Promise<{ durationRetrieve: number; durationIndex: number }> {
		return async () => {
			const _t1Retrieve = performance.now();
			const document = await this._documents.retrieve(uri);
			const durationRetrieve = performance.now() - _t1Retrieve;
			// update index
			const _t1Index = performance.now();
			try {
				await this._doIndex(document);
			} catch (e: unknown) {
				this.logger.error(`FAILED to index ${uri}, ${e}`);
			}
			const durationIndex = performance.now() - _t1Index;

			return { durationRetrieve, durationIndex };
		};
	}

	private async _doIndex(document: TextDocument) {
		this.logger.debug(`[index] Indexing document: ${document.uri}`);
		const indexed = await this._trees.withParseTree(document, async tree => {
			const workspace = this.getWorkspaceForUri(document.uri);
			const key = normalizeUri(document.uri);
			const previousUri = this.indexedUris.get(key);
			if (
				previousUri === document.uri && this.indexedTrees.has(tree)
				&& this._fileSummaries.get(document.uri)?.workspace === workspace
			) {
				this.logger.debug(`[index] Skipping unchanged tree: ${document.uri}`);
				return false;
			}

			if (previousUri && previousUri !== document.uri) this.removeFile(previousUri);
			await this._processOptionsDirectives(document, tree);

			const symbols = await getSymbolsFromTree(document, tree);
			if (workspace) {
				for (const symbol of symbols) symbol._workspace = workspace;
			}

			this.logger.debug(`We Found ${symbols.length} symbols in ${document.uri}`);

			await this._symbolInfoStorage.replaceAsync(
				{ _uri: document.uri },
				symbols,
				symbol => symbol.name,
			);
			this.indexedUris.set(key, document.uri);
			this.indexedTrees.add(tree);

			const oldSummary = this._fileSummaries.get(document.uri);
			const newSummary = buildFileSymbolSummary(symbols, workspace);
			this._fileSummaries.set(document.uri, newSummary);
			this.applyFileSummaryDelta(document.uri, oldSummary, newSummary);
			return true;
		});
		if (indexed === undefined) {
			throw new Error(`Failed to get parse tree for document: ${document.uri}`);
		}
	}

	/**
	 * Process option directives in a document and register them in the options manager
	 * @param document The document to process
	 */
	private async _processOptionsDirectives(
		document: TextDocument,
		knownTree?: Tree,
	): Promise<void> {
		try {
			if (knownTree) {
				this._processOptionsFromTree(document, knownTree);
				return;
			}
			const processed = await this._trees.withParseTree(document, tree => {
				this._processOptionsFromTree(document, tree);
				return true;
			});
			if (!processed) {
				this.logger.warn(`No syntax tree available for options processing: ${document.uri}`);
			}
		} catch (error) {
			this.logger.error(`Error processing options in ${document.uri}: ${error}`);
		}
	}

	private _processOptionsFromTree(document: TextDocument, tree: Tree): void {
		const options = new Map<string, string>();

		for (const optionNode of getRecoverableTopLevelNodes(tree, 'option')) {
			const keyNode = optionNode.childForFieldName('key');
			const valueNode = optionNode.childForFieldName('value');

			if (!keyNode || !valueNode) {
				this.logger.warn(`Invalid option directive found in ${document.uri}`);
				continue;
			}

			let key = keyNode.text;
			let value = valueNode.text;

			key = key.replace(/^"(.*)"$/, '$1');
			value = value.replace(/^"(.*)"$/, '$1');

			options.set(key, value);
			this.logger.debug(`Found option in ${document.uri}: ${key} = ${value}`);
		}

		this._optionsManager.replaceOptionsForSource(normalizeUri(document.uri), options);

		if (options.size > 0) {
			this.logger.info(`Processed ${options.size} Beancount options in ${document.uri}`);
		}
	}

	private getScopeCacheKey(scopeUri?: string): string {
		if (!scopeUri) return 'global';
		const workspace = this.getWorkspaceForUri(scopeUri);
		return workspace ? `workspace:${workspace}` : `uri:${scopeUri}`;
	}

	private getOrCreateScopeTypeMap(scopeKey: string): Map<SymbolTypeValue, TypeAggregateEntry> {
		let scopeMap = this._typeAggregates.get(scopeKey);
		if (!scopeMap) {
			scopeMap = new Map();
			this._typeAggregates.set(scopeKey, scopeMap);
		}
		return scopeMap;
	}

	private async getOrHydrateTypeAggregate(
		type: SymbolTypeValue,
		scopeUri?: string,
	): Promise<TypeAggregateEntry> {
		const scopeKey = this.getScopeCacheKey(scopeUri);
		const scopeMap = this.getOrCreateScopeTypeMap(scopeKey);
		const cached = scopeMap.get(type);
		if (cached?.counts) {
			return cached;
		}
		if (cached?.buildPromise) {
			const counts = await cached.buildPromise;
			const current = scopeMap.get(type);
			if (current?.counts) return current;
			return { version: cached.version, counts };
		}

		const startVersion = this._aggregateMutationVersion;
		const entry: TypeAggregateEntry = { version: startVersion };
		entry.buildPromise = (async () => {
			const items = await this.findAsync({ [SymbolKey.TYPE]: type }, scopeUri);
			const counts = new Map<string, number>();
			for (let i = 0; i < items.length; i++) {
				const name = items[i]!.name;
				counts.set(name, (counts.get(name) ?? 0) + 1);
			}
			return counts;
		})();
		scopeMap.set(type, entry);

		try {
			const counts = await entry.buildPromise;
			if (this._aggregateMutationVersion === startVersion && scopeMap.get(type) === entry) {
				entry.counts = counts;
				return entry;
			}
			return { version: startVersion, counts };
		} finally {
			entry.buildPromise = undefined;
		}
	}

	private async getUniqueNamesByType(type: SymbolTypeValue, scopeUri?: string): Promise<string[]> {
		const entry = await this.getOrHydrateTypeAggregate(type, scopeUri);
		if (!entry.counts) return [];
		if (!entry.uniqueNames) {
			entry.uniqueNames = Array.from(entry.counts.keys());
		}
		return entry.uniqueNames.slice();
	}

	private async getUsageCountsByType(
		type: SymbolTypeValue,
		scopeUri?: string,
	): Promise<Map<string, number>> {
		const entry = await this.getOrHydrateTypeAggregate(type, scopeUri);
		return entry.counts ? new Map(entry.counts) : new Map();
	}

	public async getAccountDefinitions(scopeUri?: string): Promise<Readonly<SymbolInfo>[]> {
		this.logger.debug('[index] Getting account definitions');
		const accountDefinitions = await this.findAsync({
			[SymbolKey.TYPE]: SymbolType.ACCOUNT_DEFINITION,
		}, scopeUri);
		this.logger.debug(`[index] Found ${accountDefinitions.length} account definitions`);
		return accountDefinitions;
	}

	public async getCommodityDefinitions(scopeUri?: string): Promise<Readonly<SymbolInfo>[]> {
		this.logger.debug('[index] Getting commodity definitions');
		const commodityDefinitions = await this.findAsync({
			[SymbolKey.TYPE]: SymbolType.CURRENCY_DEFINITION,
		}, scopeUri);
		this.logger.debug(`[index] Found ${commodityDefinitions.length} commodity definitions`);
		return commodityDefinitions;
	}

	/**
	 * Gets all unique payees from the incremental scope aggregate cache.
	 */
	public async getPayees(_swr = false, _options?: SwrOptions, scopeUri?: string): Promise<string[]> {
		this.logger.debug('[index] Getting payees');
		return this.getUniqueNamesByType(SymbolType.PAYEE, scopeUri);
	}

	public async getCommodities(scopeUri?: string): Promise<string[]> {
		this.logger.debug('[index] Getting commodities');
		return this.getUniqueNamesByType(SymbolType.COMMODITY, scopeUri);
	}

	public async getTags(scopeUri?: string): Promise<string[]> {
		this.logger.debug('[index] Getting tags');
		return this.getUniqueNamesByType(SymbolType.TAG, scopeUri);
	}

	/**
	 * Gets all unique links from the index
	 */
	public async getLinks(scopeUri?: string): Promise<string[]> {
		this.logger.debug('[index] Getting links');
		return this.getUniqueNamesByType(SymbolType.LINK, scopeUri);
	}

	/**
	 * Gets all unique narrations from the incremental scope aggregate cache.
	 */
	public async getNarrations(_swr = false, _options?: SwrOptions, scopeUri?: string): Promise<string[]> {
		this.logger.debug('[index] Getting narrations');
		return this.getUniqueNamesByType(SymbolType.NARRATION, scopeUri);
	}

	/**
	 * Gets the usage count for each account across all documents
	 *
	 * @returns A Map of account names to their usage counts
	 */
	public async getAccountUsageCounts(scopeUri?: string): Promise<Map<string, number>> {
		this.logger.debug('[index] Getting account usage counts');
		return this.getUsageCountsByType(SymbolType.ACCOUNT_USAGE, scopeUri);
	}

	public async getPayeeUsageCounts(scopeUri?: string): Promise<Map<string, number>> {
		this.logger.debug('[index] Getting payee usage counts');
		return this.getUsageCountsByType(SymbolType.PAYEE, scopeUri);
	}

	public async getNarrationUsageCounts(scopeUri?: string): Promise<Map<string, number>> {
		this.logger.debug('[index] Getting narration usage counts');
		return this.getUsageCountsByType(SymbolType.NARRATION, scopeUri);
	}

	public async getCommodityUsageCounts(scopeUri?: string): Promise<Map<string, number>> {
		this.logger.debug('[index] Getting commodity usage counts');
		return this.getUsageCountsByType(SymbolType.COMMODITY, scopeUri);
	}

	public async getTagUsageCounts(scopeUri?: string): Promise<Map<string, number>> {
		this.logger.debug('[index] Getting tag usage counts');
		return this.getUsageCountsByType(SymbolType.TAG, scopeUri);
	}

	public async getLinkUsageCounts(scopeUri?: string): Promise<Map<string, number>> {
		this.logger.debug('[index] Getting link usage counts');
		return this.getUsageCountsByType(SymbolType.LINK, scopeUri);
	}

	/**
	 * Gets all closed accounts with their closing dates
	 *
	 * @returns A Map of account names to their closing dates
	 */
	public async getClosedAccounts(scopeUri?: string): Promise<Map<string, string>> {
		this.logger.debug('[index] Getting closed accounts');
		const scopeKey = this.getScopeCacheKey(scopeUri);
		const cached = this._closedAccountsCache.get(scopeKey);
		if (cached?.closedAccounts) {
			return new Map(cached.closedAccounts);
		}
		if (cached?.buildPromise) {
			return new Map(await cached.buildPromise);
		}

		const startVersion = this._aggregateMutationVersion;
		const entry: ClosedAccountsCacheEntry = { version: startVersion };
		entry.buildPromise = (async () => {
			const closedAccounts = await this.findAsync({
				[SymbolKey.TYPE]: SymbolType.ACCOUNT_CLOSE,
			}, scopeUri);
			const accountClosingDates = new Map<string, string>();
			for (const account of closedAccounts) {
				if (account.date) {
					accountClosingDates.set(account.name, account.date);
				}
			}
			return accountClosingDates;
		})();
		this._closedAccountsCache.set(scopeKey, entry);

		try {
			const closed = await entry.buildPromise;
			if (this._aggregateMutationVersion === startVersion && this._closedAccountsCache.get(scopeKey) === entry) {
				entry.closedAccounts = closed;
			}
			return new Map(closed);
		} finally {
			entry.buildPromise = undefined;
		}
	}

	public async getAccountCompletionSnapshot(scopeUri?: string): Promise<AccountCompletionSnapshot> {
		const cacheKey = this.getScopeCacheKey(scopeUri);
		const cached = this._accountCompletionSnapshots.get(cacheKey);
		if (cached) {
			if (cached.snapshot) return cached.snapshot;
			if (cached.buildPromise) return cached.buildPromise;
		}

		const version = ++this._accountCompletionSnapshotVersionSource;
		const entry: AccountCompletionSnapshotCacheEntry = {
			version,
			hasAccountDefinitions: false,
		};
		entry.buildPromise = this._buildAccountCompletionSnapshot(scopeUri, entry, version);
		this._accountCompletionSnapshots.set(cacheKey, entry);
		try {
			const snapshot = await entry.buildPromise;
			if (
				this._accountCompletionSnapshots.get(cacheKey) === entry
				&& entry.version === version
			) {
				entry.snapshot = snapshot;
			}
			return snapshot;
		} finally {
			entry.buildPromise = undefined;
		}
	}

	private async _buildAccountCompletionSnapshot(
		scopeUri: string | undefined,
		entry: AccountCompletionSnapshotCacheEntry,
		buildVersion: number,
	): Promise<AccountCompletionSnapshot> {
		const aggStartVersion = this._aggregateMutationVersion;
		const scopeKey = this.getScopeCacheKey(scopeUri);
		const scopeTypes = this._typeAggregates.get(scopeKey);
		const cachedDefCounts = scopeTypes?.get(SymbolType.ACCOUNT_DEFINITION)?.counts;
		const cachedUsageCounts = scopeTypes?.get(SymbolType.ACCOUNT_USAGE)?.counts;
		const cachedClosed = this._closedAccountsCache.get(scopeKey)?.closedAccounts;

		const [accountDefinitions, accountUsageSymbols, closedAccountSymbols] = await Promise.all([
			cachedDefCounts
				? Promise.resolve(null)
				: this.findAsync({ [SymbolKey.TYPE]: SymbolType.ACCOUNT_DEFINITION }, scopeUri),
			cachedUsageCounts
				? Promise.resolve(null)
				: this.findAsync({ [SymbolKey.TYPE]: SymbolType.ACCOUNT_USAGE }, scopeUri),
			cachedClosed
				? Promise.resolve(null)
				: this.findAsync({ [SymbolKey.TYPE]: SymbolType.ACCOUNT_CLOSE }, scopeUri),
		]);

		let usageCounts: Map<string, number>;
		if (cachedUsageCounts) {
			usageCounts = new Map(cachedUsageCounts);
		} else {
			usageCounts = new Map<string, number>();
			for (const usage of accountUsageSymbols!) {
				usageCounts.set(usage.name, (usageCounts.get(usage.name) || 0) + 1);
			}
		}

		let closedAccounts: Map<string, string>;
		if (cachedClosed) {
			closedAccounts = new Map(cachedClosed);
		} else {
			closedAccounts = new Map<string, string>();
			for (const account of closedAccountSymbols!) {
				if (account.date) {
					closedAccounts.set(account.name, account.date);
				}
			}
		}

		let accountsNames: string[];
		let defCounts: Map<string, number> | undefined;
		if (cachedDefCounts) {
			entry.hasAccountDefinitions = cachedDefCounts.size > 0;
			accountsNames = cachedDefCounts.size > 0
				? Array.from(cachedDefCounts.keys())
				: Array.from(usageCounts.keys());
		} else {
			defCounts = new Map<string, number>();
			for (const account of accountDefinitions!) {
				defCounts.set(account.name, (defCounts.get(account.name) || 0) + 1);
			}
			entry.hasAccountDefinitions = defCounts.size > 0;
			accountsNames = defCounts.size > 0
				? Array.from(defCounts.keys())
				: Array.from(usageCounts.keys());
		}

		// Populate per-type aggregate caches if no mutation occurred while querying
		if (this._aggregateMutationVersion === aggStartVersion) {
			const map = this.getOrCreateScopeTypeMap(scopeKey);
			if (!cachedUsageCounts && !map.get(SymbolType.ACCOUNT_USAGE)?.counts) {
				map.set(SymbolType.ACCOUNT_USAGE, {
					version: aggStartVersion,
					counts: new Map(usageCounts),
				});
			}
			if (defCounts && !map.get(SymbolType.ACCOUNT_DEFINITION)?.counts) {
				map.set(SymbolType.ACCOUNT_DEFINITION, {
					version: aggStartVersion,
					counts: defCounts,
				});
			}
			if (!cachedClosed && !this._closedAccountsCache.get(scopeKey)?.closedAccounts) {
				this._closedAccountsCache.set(scopeKey, {
					version: aggStartVersion,
					closedAccounts: new Map(closedAccounts),
				});
			}
		}

		const accounts = compileAccountCandidates(accountsNames);

		return {
			version: buildVersion,
			accountsNames,
			accounts,
			usageCounts,
			closedAccounts,
		};
	}

	public async getPricesDeclarations(query: { name?: string } = {}, scopeUri?: string): Promise<SymbolInfo[]> {
		this.logger.debug('[index] Getting prices declarations');
		const pricesDeclarations = await this.findAsync({
			[SymbolKey.TYPE]: SymbolType.PRICE,
			...query,
		}, scopeUri);
		this.logger.debug(`[index] Found ${pricesDeclarations.length} prices declarations`);
		return pricesDeclarations;
	}

	/**
	 * Get a specific Beancount option value
	 * @param name Option name
	 * @returns Option value and metadata, or undefined if not found
	 */
	public getOption(name: SupportedOption, scopeUri?: string) {
		return this._optionsManager.getOption(name, scopeUri);
	}

	/**
	 * Gets filter text and pre-tokenized lowercase metadata for completion matching.
	 */
	public getFilterTextMeta(text: string): FilterTextMeta {
		const cached = this._filterTextCache.get(text);
		if (cached !== undefined) {
			return cached;
		}

		let filterText: string;
		if (this._enablePinyin) {
			const asciiFilterText = createAsciiFilterText(text);
			const pinyinFilterText = createFilterString(text, true);
			filterText = `${asciiFilterText} ${pinyinFilterText}`;
		} else {
			filterText = createAsciiFilterText(text);
		}

		const lower = filterText.toLowerCase();
		const tokensLower = lower.split(/\s+/).filter(Boolean);
		const meta: FilterTextMeta = { filterText, lower, tokensLower };
		this._filterTextCache.set(text, meta);
		return meta;
	}

	/**
	 * Gets filter text for a given text string.
	 * Uses LRU caching to avoid repeated computation.
	 * The filter text is computed based on the current pinyin filter setting.
	 *
	 * @param text The text to get filter text for
	 * @returns Filter text string for completion matching
	 */
	public getFilterText(text: string): string {
		return this.getFilterTextMeta(text).filterText;
	}
}

async function yieldToMain() {
	await (globalThis as unknown as { scheduler?: { yield?: () => Promise<void> } })?.scheduler?.yield?.();
}
