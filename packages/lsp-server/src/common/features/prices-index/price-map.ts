import { Logger } from '@bean-lsp/shared';
import Big from 'big.js';
import { DocumentStore } from '../../document-store';
import { Trees } from '../../trees';
import { findAllTransactions } from '../../utils/ast-utils';
import { parseExpression } from '../../utils/expression-parser';
import { SymbolInfo } from '../symbol-extractors';
import { SymbolIndex } from '../symbol-index';

// 创建日志记录器
const logger = new Logger('price-map');

const SIMPLE_DECIMAL_RE = /^\d+(?:\.\d+)?$/;
const SIMPLE_COMMA_DECIMAL_RE = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/;

function normalizeDate(date: string): string {
	return date.includes('/') ? date.replaceAll('/', '-') : date;
}

function formatDateYmd(date: Date): string {
	const year = date.getFullYear();
	const month = String(date.getMonth() + 1).padStart(2, '0');
	const day = String(date.getDate()).padStart(2, '0');
	return `${year}-${month}-${day}`;
}

/**
 * Binary search on an array sorted by `date` DESCENDING (newest first, preserving
 * declaration order for ties). Returns the first entry with `entry.date <= targetDate`.
 */
function findFirstAtOrBeforeDate<T extends { date: string }>(
	sortedDesc: readonly T[],
	targetDate: string,
): T | undefined {
	let lo = 0;
	let hi = sortedDesc.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (sortedDesc[mid]!.date > targetDate) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	return lo < sortedDesc.length ? sortedDesc[lo] : undefined;
}

function parsePriceAmountFast(rawAmount: string): { amount: string; rate: Big } {
	if (SIMPLE_DECIMAL_RE.test(rawAmount)) {
		const rate = new Big(rawAmount);
		return { amount: rate.toString(), rate };
	}
	if (SIMPLE_COMMA_DECIMAL_RE.test(rawAmount)) {
		const cleaned = rawAmount.replaceAll(',', '');
		const rate = new Big(cleaned);
		return { amount: rate.toString(), rate };
	}
	const rate = parseExpression(rawAmount);
	return { amount: rate.toString(), rate };
}

interface PriceDeclaration {
	name: string;
	date: string;
	price: { amount: string; currency: string };
}

interface PriceConversionPath {
	path: string[];
	rate: Big;
}

interface IndexedPriceEntry {
	date: string; // normalized YYYY-MM-DD
	rawDate: string; // original date string
	name: string;
	amount: string;
	rate: Big;
	currency: string;
}

interface IndexedConversionEdge {
	date: string; // normalized YYYY-MM-DD (or "")
	rate: Big | null;
	inverseOf?: Big;
}

function resolveEdgeRate(edge: IndexedConversionEdge): Big {
	if (edge.rate === null) {
		edge.rate = new Big(1).div(edge.inverseOf!);
	}
	return edge.rate;
}

interface ScopePriceIndex {
	byCommodity: Map<string, IndexedPriceEntry[]>;
	directEdges: Map<string, Map<string, IndexedConversionEdge[]>>;
	allCurrencies: string[];
	adjacency: Map<string, Set<string>>;
}

// 用于基准货币和目标货币对
type BaseQuote = [string, string];

/**
 * Bellman-Ford algorithm implementation for finding the optimal currency conversion path
 * Based on the implementation in Fava
 */
class BellmanFord {
	private table: Map<string, [Big, string | null]> = new Map();
	private searched = false;

	constructor(
		private readonly allNodes: string[],
		private readonly edges: Map<string, Set<string>>,
		private readonly getRate: (baseQuote: BaseQuote) => Big | null,
		private readonly start: string,
	) {
		for (const node of allNodes) {
			// Use 0 to represent infinity (since we're finding max path, not min path)
			this.table.set(node, [new Big(0), null]);
		}
		// Distance to self is 1 (identity)
		this.table.set(start, [new Big(1), null]);
	}

	getPath(endNode: string): string[] {
		if (!this.searched) {
			this.search();
		}

		const result: string[] = [endNode];
		let current = this.table.get(endNode);

		while (current && current[1] !== null && current[1] !== this.start) {
			if (result.includes(current[1])) {
				return result.reverse();
			}

			result.push(current[1]);
			current = this.table.get(current[1]);
		}

		if (current && current[1] !== null) {
			result.push(current[1]);
		}

		return result.reverse();
	}

	updateTable(): boolean {
		let updated = false;

		for (const fromNode of this.allNodes) {
			const fromEntry = this.table.get(fromNode);
			if (!fromEntry || fromEntry[0].eq(0)) {
				continue;
			}

			const fromValue = fromEntry[0];
			const toNodes = this.edges.get(fromNode);
			if (!toNodes) continue;

			for (const toNode of toNodes) {
				if (toNode === this.start) {
					continue;
				}

				const rate = this.getRate([fromNode, toNode]);
				if (!rate) {
					continue;
				}

				const targetValue = fromValue.times(rate);
				const toEntry = this.table.get(toNode);

				if (!toEntry || this.start === toNode) {
					continue;
				}

				if (toEntry[0].eq(0) || targetValue.minus(toEntry[0]).abs().gt(0.001)) {
					const existingPath = this.getPath(toNode);
					if (existingPath.includes(fromNode)) {
						continue;
					}

					this.table.set(toNode, [targetValue, fromNode]);
					updated = true;
				}
			}
		}

		return updated;
	}

	search(): Map<string, [Big, string | null]> {
		if (this.searched) {
			return this.table;
		}

		this.searched = true;
		let updated = true;
		let iterations = 0;
		const maxIterations = this.allNodes.length - 1;

		while (updated && iterations < maxIterations) {
			updated = this.updateTable();
			iterations++;
		}

		return this.table;
	}
}

export class PriceMap {
	private mainCurrency: string | null = null;
	private scopedMainCurrencies = new Map<string, string | null>();
	private currencyUsageCaches = new Map<string, Map<string, number>>();
	private currencyUsageVersions = new Map<string, number>();
	private lastCurrencyUsageUpdates = new Map<string, number>();
	private allowedCurrencies: Set<string> | null = null;
	private scopedAllowedCurrencies = new Map<string, Set<string> | null>();

	// Per-scope indexed price graph (built once per actual price change, queried in O(1)/O(log K))
	private priceIndexes = new Map<string, ScopePriceIndex>();
	private priceIndexUpdatedAt = new Map<string, number>();
	private priceIndexBuilds = new Map<string, Promise<ScopePriceIndex>>();
	private readonly GRAPH_CACHE_TTL = 5 * 60 * 1000; // 5分钟缓存过期时间
	private cacheEpoch = 0;

	// Conversion path cache per scope
	private conversionPathCaches = new Map<string, Map<string, Map<string, PriceConversionPath>>>();
	private unsubscribePricesChanged?: () => void;

	constructor(
		private readonly symbolIndex: SymbolIndex,
		private readonly trees: Trees,
		private readonly documents: DocumentStore,
	) {
		this.unsubscribePricesChanged = this.symbolIndex.onPricesChanged?.((scopeKeys) => {
			this.invalidateScopes(scopeKeys);
		});
	}

	dispose(): void {
		this.unsubscribePricesChanged?.();
		this.unsubscribePricesChanged = undefined;
	}

	/**
	 * Sets the main currency
	 * @param currency The currency code
	 */
	setMainCurrency(currency: string, scopeUri?: string): void {
		if (scopeUri) {
			const scopeKey = this.getScopeKey(scopeUri);
			this.scopedMainCurrencies.set(scopeKey, currency || null);
			this.invalidateConversionCaches(scopeKey);
			return;
		}
		if (this.mainCurrency !== currency) {
			this.mainCurrency = currency;
			this.invalidateConversionCaches();
		}
	}

	/**
	 * Sets the allowed currencies for conversion
	 * @param currencies List of allowed currency codes
	 */
	setAllowedCurrencies(currencies: string[], scopeUri?: string): void {
		if (scopeUri) {
			const scopeKey = this.getScopeKey(scopeUri);
			this.scopedAllowedCurrencies.set(
				scopeKey,
				currencies.length > 0 ? new Set(currencies) : null,
			);
			this.invalidateConversionCaches(scopeKey);
			return;
		}
		this.allowedCurrencies = currencies.length > 0 ? new Set(currencies) : null;
		this.invalidateConversionCaches();
	}

	private isCurrencyAllowed(commodity: string, scopeUri?: string): boolean {
		const allowed = scopeUri && this.scopedAllowedCurrencies.has(this.getScopeKey(scopeUri))
			? this.scopedAllowedCurrencies.get(this.getScopeKey(scopeUri)) ?? null
			: this.allowedCurrencies;
		if (!allowed) {
			return true;
		}
		return allowed.has(commodity);
	}

	private invalidateConversionCaches(scopeKey?: string): void {
		this.cacheEpoch++;
		if (scopeKey) {
			this.priceIndexes.delete(scopeKey);
			this.priceIndexUpdatedAt.delete(scopeKey);
			this.priceIndexBuilds.delete(scopeKey);
			this.conversionPathCaches.delete(scopeKey);
			return;
		}
		this.priceIndexes.clear();
		this.priceIndexUpdatedAt.clear();
		this.priceIndexBuilds.clear();
		this.conversionPathCaches.clear();
	}

	private getScopeKey(scopeUri?: string): string {
		if (!scopeUri) return 'global';
		const workspace = this.symbolIndex.getWorkspaceForUri?.(scopeUri);
		return workspace ? `workspace:${workspace}` : `uri:${scopeUri}`;
	}

	/**
	 * Gets the main currency
	 * @returns The main currency code
	 */
	async getMainCurrency(scopeUri?: string): Promise<string> {
		const scopeKey = scopeUri ? this.getScopeKey(scopeUri) : undefined;
		if (scopeKey && this.scopedMainCurrencies.has(scopeKey)) {
			return this.scopedMainCurrencies.get(scopeKey) ?? this.getMostUsedCurrency(scopeUri);
		}
		if (this.mainCurrency) {
			return this.mainCurrency;
		}
		return this.getMostUsedCurrency(scopeUri);
	}

	/**
	 * Gets the most frequently used currency
	 * @returns The most frequently used currency code
	 */
	async getMostUsedCurrency(scopeUri?: string): Promise<string> {
		const scopeKey = this.getScopeKey(scopeUri);
		const cachedUsage = this.currencyUsageCaches.get(scopeKey);
		const symbolVersion = this.symbolIndex.getAggregateMutationVersion?.();
		const now = Date.now();
		const cacheValid = cachedUsage
			&& cachedUsage.size > 0
			&& (symbolVersion !== undefined
				? this.currencyUsageVersions.get(scopeKey) === symbolVersion
				: now - (this.lastCurrencyUsageUpdates.get(scopeKey) ?? 0) < 10 * 60 * 1000);
		if (cacheValid) {
			return this.pickMostUsedCurrency(cachedUsage);
		}

		const currencyUsage = new Map<string, number>();

		try {
			// Fast path: reuse O(1) incremental commodity usage counts from SymbolIndex
			// instead of scanning every workspace document with findAllTransactions.
			if (typeof this.symbolIndex.getCommodityUsageCounts === 'function') {
				const indexedCounts = await this.symbolIndex.getCommodityUsageCounts(scopeUri);
				for (const [currency, count] of indexedCounts.entries()) {
					currencyUsage.set(currency, count * 2);
				}
				const priceIndex = await this._getOrBuildPriceIndex(scopeUri);
				for (const [commodity, entries] of priceIndex.byCommodity.entries()) {
					currencyUsage.set(commodity, (currencyUsage.get(commodity) ?? 0) + entries.length);
				}
			} else {
				// Legacy fallback for simplified mocks without getCommodityUsageCounts
				const priceIndex = await this._getOrBuildPriceIndex(scopeUri);
				for (const [commodity, entries] of priceIndex.byCommodity.entries()) {
					currencyUsage.set(commodity, (currencyUsage.get(commodity) ?? 0) + entries.length);
					for (const entry of entries) {
						currencyUsage.set(entry.currency, (currencyUsage.get(entry.currency) ?? 0) + 1);
					}
				}

				if (typeof this.symbolIndex.getCommodities === 'function') {
					const commodityDefinitions = await this.symbolIndex.getCommodities(scopeUri);
					for (const commodity of commodityDefinitions) {
						if (commodity) {
							currencyUsage.set(commodity, (currencyUsage.get(commodity) ?? 0) + 3);
						}
					}
				}

				if (typeof this.documents?.all === 'function') {
					const scopeWorkspace = scopeUri ? this.symbolIndex.getWorkspaceForUri?.(scopeUri) : undefined;
					const documents = this.documents.all().filter(document => {
						if (!scopeUri) return true;
						return scopeWorkspace
							? this.symbolIndex.getWorkspaceForUri?.(document.uri) === scopeWorkspace
							: document.uri === scopeUri;
					});

					for (const document of documents) {
						try {
							await this.trees.withParseTree(document, async tree => {
								const transactions = await findAllTransactions(tree, document);
								for (const transaction of transactions) {
									for (const posting of transaction.postings) {
										if (posting.amount?.currency) {
											const currency = posting.amount.currency;
											currencyUsage.set(currency, (currencyUsage.get(currency) || 0) + 2);
										}
										if (posting.cost?.currency) {
											const currency = posting.cost.currency;
											currencyUsage.set(currency, (currencyUsage.get(currency) || 0) + 2);
										}
										if (posting.price?.currency) {
											const currency = posting.price.currency;
											currencyUsage.set(currency, (currencyUsage.get(currency) || 0) + 1);
										}
									}
								}
							});
						} catch (error) {
							logger.error(`Error analyzing transactions in document: ${error}`);
						}
					}
				}
			}
		} catch (error) {
			logger.error(`Error counting currency usage: ${error}`);
		}

		this.currencyUsageCaches.set(scopeKey, currencyUsage);
		if (symbolVersion !== undefined) {
			this.currencyUsageVersions.set(scopeKey, symbolVersion);
		}
		this.lastCurrencyUsageUpdates.set(scopeKey, now);

		return this.pickMostUsedCurrency(currencyUsage);
	}

	private pickMostUsedCurrency(currencyUsage: Map<string, number>): string {
		let mostUsedCurrency = 'USD';
		let maxUsage = 0;

		for (const [currency, usage] of currencyUsage.entries()) {
			if (usage > maxUsage) {
				maxUsage = usage;
				mostUsedCurrency = currency;
			}
		}

		return mostUsedCurrency;
	}

	private toPriceDeclaration(entry: IndexedPriceEntry): PriceDeclaration {
		return {
			name: entry.name,
			date: entry.rawDate,
			price: {
				amount: entry.amount,
				currency: entry.currency,
			},
		};
	}

	/**
	 * Get price information for a specific commodity on a specific date
	 * @param commodity The commodity code
	 * @param date The date, if not specified uses the latest price
	 * @returns The price declaration object
	 */
	async getPriceByCommodity(
		commodity: string,
		date?: string,
		scopeUri?: string,
	): Promise<PriceDeclaration | undefined> {
		if (!commodity) {
			return undefined;
		}

		const priceIndex = await this._getOrBuildPriceIndex(scopeUri);
		const entries = priceIndex.byCommodity.get(commodity);
		if (!entries || entries.length === 0) {
			return undefined;
		}

		if (!date) {
			return this.toPriceDeclaration(entries[0]!);
		}

		const match = findFirstAtOrBeforeDate(entries, normalizeDate(date));
		return match ? this.toPriceDeclaration(match) : undefined;
	}

	/**
	 * Get all historical prices for a specific commodity
	 * @param commodity The commodity code
	 * @returns Price list sorted by date (from newest to oldest)
	 */
	async getPriceHistoryByCommodity(commodity: string, scopeUri?: string): Promise<PriceDeclaration[]> {
		if (!commodity) {
			return [];
		}

		const priceIndex = await this._getOrBuildPriceIndex(scopeUri);
		const entries = priceIndex.byCommodity.get(commodity);
		if (!entries || entries.length === 0) {
			return [];
		}

		return entries.map(entry => this.toPriceDeclaration(entry));
	}

	/**
	 * Calculate the target currency price for a specific commodity on a specific date
	 * @param commodity The source commodity code
	 * @param targetCurrency The target currency code
	 * @param date The date, if not specified uses the latest price
	 * @returns The conversion result, including path and rate
	 */
	async getConvertedPrice(commodity: string, targetCurrency: string, date?: string, scopeUri?: string): Promise<
		{
			path: string[];
			conversionRate: Big;
		} | undefined
	> {
		if (!commodity || !targetCurrency) {
			return undefined;
		}

		if (commodity === targetCurrency) {
			return {
				path: [commodity],
				conversionRate: new Big(1),
			};
		}

		const priceIndex = await this._getOrBuildPriceIndex(scopeUri);

		// Fast direct path from commodity's own price entries (O(1) / O(log K))
		const entries = priceIndex.byCommodity.get(commodity);
		if (entries && entries.length > 0) {
			const directEntry = date ? findFirstAtOrBeforeDate(entries, normalizeDate(date)) : entries[0];
			if (directEntry && directEntry.currency === targetCurrency) {
				return {
					path: [commodity, targetCurrency],
					conversionRate: directEntry.rate,
				};
			}
		}

		// Need multi-level or inverse conversion
		const conversionPath = await this._findOptimalConversionPath(
			commodity,
			targetCurrency,
			date,
			scopeUri,
			priceIndex,
		);
		if (!conversionPath) {
			return undefined;
		}

		return {
			path: conversionPath.path,
			conversionRate: conversionPath.rate,
		};
	}

	/**
	 * Build or return the cached indexed price graph for a scope.
	 */
	private async _getOrBuildPriceIndex(scopeUri?: string): Promise<ScopePriceIndex> {
		const scopeKey = this.getScopeKey(scopeUri);
		const now = Date.now();
		const cached = this.priceIndexes.get(scopeKey);
		if (cached && now - (this.priceIndexUpdatedAt.get(scopeKey) ?? 0) < this.GRAPH_CACHE_TTL) {
			return cached;
		}

		const inflight = this.priceIndexBuilds.get(scopeKey);
		if (inflight) {
			return inflight;
		}

		const startEpoch = this.cacheEpoch;
		const buildPromise = this._buildPriceIndex(scopeUri);
		this.priceIndexBuilds.set(scopeKey, buildPromise);
		try {
			const built = await buildPromise;
			if (this.cacheEpoch === startEpoch && this.priceIndexBuilds.get(scopeKey) === buildPromise) {
				this.priceIndexes.set(scopeKey, built);
				this.priceIndexUpdatedAt.set(scopeKey, Date.now());
			}
			return built;
		} finally {
			if (this.priceIndexBuilds.get(scopeKey) === buildPromise) {
				this.priceIndexBuilds.delete(scopeKey);
			}
		}
	}

	private async _buildPriceIndex(scopeUri?: string): Promise<ScopePriceIndex> {
		logger.debug('Building indexed currency conversion graph');
		const byCommodity = new Map<string, IndexedPriceEntry[]>();
		const directEdges = new Map<string, Map<string, IndexedConversionEdge[]>>();
		const adjacency = new Map<string, Set<string>>();

		const allPriceDeclarations = await this.symbolIndex.getPricesDeclarations({}, scopeUri);

		const addDirectEdge = (from: string, to: string, edge: IndexedConversionEdge) => {
			let toMap = directEdges.get(from);
			if (!toMap) {
				toMap = new Map();
				directEdges.set(from, toMap);
			}
			let list = toMap.get(to);
			if (!list) {
				list = [];
				toMap.set(to, list);
				let adj = adjacency.get(from);
				if (!adj) {
					adj = new Set();
					adjacency.set(from, adj);
				}
				adj.add(to);
			}
			list.push(edge);
		};

		for (let i = 0; i < allPriceDeclarations.length; i++) {
			const declaration = allPriceDeclarations[i]!;
			try {
				const parsed = await this._parsePriceDeclarationFast(declaration);
				if (!parsed || !parsed.name || !parsed.currency) {
					continue;
				}

				let commodityList = byCommodity.get(parsed.name);
				if (!commodityList) {
					commodityList = [];
					byCommodity.set(parsed.name, commodityList);
				}
				commodityList.push(parsed);

				if (parsed.rate.lte(0)) {
					continue;
				}

				// Forward edge (rate already parsed)
				addDirectEdge(parsed.name, parsed.currency, {
					date: parsed.date,
					rate: parsed.rate,
				});
				// Reverse edge (defer Big(1).div(rate) until actually queried!)
				addDirectEdge(parsed.currency, parsed.name, {
					date: parsed.date,
					rate: null,
					inverseOf: parsed.rate,
				});
			} catch (error) {
				logger.warn(`Skipping invalid price declaration: ${error}`);
			}
		}

		// Sort each commodity's history and each (from -> to) edge list by normalized date DESCENDING
		const compareDesc = (a: { date: string }, b: { date: string }) =>
			a.date < b.date ? 1 : a.date > b.date ? -1 : 0;

		for (const list of byCommodity.values()) {
			if (list.length > 1) {
				list.sort(compareDesc);
			}
		}
		for (const toMap of directEdges.values()) {
			for (const list of toMap.values()) {
				if (list.length > 1) {
					list.sort(compareDesc);
				}
			}
		}

		const allCurrencies = Array.from(directEdges.keys());
		logger.debug(
			`Indexed price graph built with ${allCurrencies.length} currencies (${allPriceDeclarations.length} prices)`,
		);

		return {
			byCommodity,
			directEdges,
			allCurrencies,
			adjacency,
		};
	}

	/**
	 * Get the direct conversion rate between two currencies on or before a specific date in O(1)/O(log K).
	 */
	private getDirectRate(
		baseQuote: BaseQuote,
		priceIndex: ScopePriceIndex,
		normalizedDate?: string,
	): Big | null {
		const [from, to] = baseQuote;
		if (from === to) {
			return new Big(1);
		}

		const edges = priceIndex.directEdges.get(from)?.get(to);
		if (!edges || edges.length === 0) {
			return null;
		}

		if (!normalizedDate) {
			return resolveEdgeRate(edges[0]!);
		}

		const match = findFirstAtOrBeforeDate(edges, normalizedDate);
		return match ? resolveEdgeRate(match) : null;
	}

	/**
	 * Find the optimal conversion path between two currencies using Bellman-Ford algorithm
	 */
	private async _findOptimalConversionPath(
		fromCommodity: string,
		toCurrency: string,
		date?: string,
		scopeUri?: string,
		knownIndex?: ScopePriceIndex,
	): Promise<PriceConversionPath | undefined> {
		const scopeKey = this.getScopeKey(scopeUri);
		const normalizedDate = date ? normalizeDate(date) : undefined;
		let conversionPathCache = this.conversionPathCaches.get(scopeKey);
		if (!conversionPathCache) {
			conversionPathCache = new Map();
			this.conversionPathCaches.set(scopeKey, conversionPathCache);
		}

		const fromCacheKey = `${fromCommodity}:${normalizedDate || 'latest'}`;
		const cachedToMap = conversionPathCache.get(fromCacheKey);
		if (cachedToMap && cachedToMap.has(toCurrency)) {
			logger.debug(`Using cached conversion path from ${fromCommodity} to ${toCurrency}`);
			return cachedToMap.get(toCurrency);
		}

		logger.debug(`Finding optimal conversion path from ${fromCommodity} to ${toCurrency}`);

		const priceIndex = knownIndex ?? await this._getOrBuildPriceIndex(scopeUri);

		// Try direct edge (including reverse edge) first in O(log K)
		const directRate = this.getDirectRate([fromCommodity, toCurrency], priceIndex, normalizedDate);
		if (directRate) {
			const result: PriceConversionPath = {
				path: [fromCommodity, toCurrency],
				rate: directRate,
			};

			if (!conversionPathCache.has(fromCacheKey)) {
				conversionPathCache.set(fromCacheKey, new Map());
			}
			conversionPathCache.get(fromCacheKey)?.set(toCurrency, result);
			return result;
		}

		if (!priceIndex.directEdges.has(fromCommodity) || !priceIndex.directEdges.has(toCurrency)) {
			return undefined;
		}

		const bf = new BellmanFord(
			priceIndex.allCurrencies.filter((currency) =>
				this.isCurrencyAllowed(currency, scopeUri) || currency === fromCommodity || currency === toCurrency
			),
			priceIndex.adjacency,
			(baseQuote) => this.getDirectRate(baseQuote, priceIndex, normalizedDate),
			fromCommodity,
		);

		const table = bf.search();
		const targetEntry = table.get(toCurrency);
		if (!targetEntry || targetEntry[0].eq(0)) {
			return undefined;
		}

		const pathArray = bf.getPath(toCurrency);
		const rate = targetEntry[0];
		const result: PriceConversionPath = {
			path: pathArray,
			rate,
		};

		if (!conversionPathCache.has(fromCacheKey)) {
			conversionPathCache.set(fromCacheKey, new Map());
		}
		conversionPathCache.get(fromCacheKey)?.set(toCurrency, result);

		logger.debug(`Found conversion path: ${pathArray.join(' -> ')} with rate ${rate.toString()}`);
		return result;
	}

	/**
	 * Get price trend data for charting
	 * @param commodity The commodity code
	 * @param targetCurrency The target currency (optional)
	 * @param days Number of days, default 30
	 * @returns Price trend data
	 */
	async getPriceTrend(commodity: string, targetCurrency?: string, days: number = 30, scopeUri?: string): Promise<{
		dates: string[];
		prices: number[];
		currency: string;
	}> {
		const priceIndex = await this._getOrBuildPriceIndex(scopeUri);
		const entries = priceIndex.byCommodity.get(commodity);

		if (!entries || entries.length === 0) {
			return { dates: [], prices: [], currency: targetCurrency || '' };
		}

		const startDate = new Date();
		startDate.setDate(startDate.getDate() - days);
		const startDateStr = formatDateYmd(startDate);

		let effectiveTargetCurrency = targetCurrency;
		if (!effectiveTargetCurrency) {
			effectiveTargetCurrency = await this.getMainCurrency(scopeUri);
		}

		// Collect recent entries within [startDateStr, ...] (entries are sorted descending, so we can break early!)
		const recentDesc: IndexedPriceEntry[] = [];
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i]!;
			if (!entry.date) continue;
			if (entry.date < startDateStr) break;
			recentDesc.push(entry);
		}

		const latestEntry = entries[0]!;
		if (
			latestEntry.currency
			&& (!effectiveTargetCurrency || latestEntry.currency === effectiveTargetCurrency)
		) {
			const dates: string[] = [];
			const prices: number[] = [];
			// Reverse to chronological ascending order
			for (let i = recentDesc.length - 1; i >= 0; i--) {
				const entry = recentDesc[i]!;
				dates.push(entry.rawDate);
				prices.push(entry.rate.toNumber());
			}
			return {
				dates,
				prices,
				currency: latestEntry.currency,
			};
		}

		const nonNullTargetCurrency = effectiveTargetCurrency || '';
		const dates: string[] = [];
		const prices: number[] = [];

		// Iterate ascending so output is already sorted chronologically
		for (let i = recentDesc.length - 1; i >= 0; i--) {
			const priceData = recentDesc[i]!;
			const convertedPrice = await this.getConvertedPrice(
				commodity,
				nonNullTargetCurrency,
				priceData.rawDate,
				scopeUri,
			);
			if (convertedPrice) {
				dates.push(priceData.rawDate);
				prices.push(convertedPrice.conversionRate.toNumber());
			}
		}

		return {
			dates,
			prices,
			currency: nonNullTargetCurrency,
		};
	}

	/**
	 * Fast path: use AST-extracted priceAmount & priceCurrency directly from SymbolInfo
	 * (zero document retrieval, zero regex). Falls back to line parsing for legacy symbols.
	 */
	private async _parsePriceDeclarationFast(node: SymbolInfo): Promise<IndexedPriceEntry | null> {
		if (node.date && node.name && node.priceAmount && node.priceCurrency) {
			const { amount, rate } = parsePriceAmountFast(node.priceAmount);
			return {
				date: normalizeDate(node.date),
				rawDate: node.date,
				name: node.name,
				amount,
				rate,
				currency: node.priceCurrency,
			};
		}

		const legacy = await this._parsePriceDeclarationFromDocument(node);
		const { amount, rate } = parsePriceAmountFast(legacy.price.amount);
		return {
			date: normalizeDate(legacy.date),
			rawDate: legacy.date,
			name: legacy.name,
			amount,
			rate,
			currency: legacy.price.currency,
		};
	}

	/**
	 * Legacy fallback: retrieve document line and regex-parse when SymbolInfo does not
	 * carry AST-extracted priceAmount/priceCurrency fields.
	 */
	private async _parsePriceDeclarationFromDocument(node: SymbolInfo): Promise<PriceDeclaration> {
		const document = await this.documents.retrieve(node._uri);

		const lineRange = {
			start: { line: node.range[0], character: 0 },
			end: { line: node.range[0], character: Number.MAX_SAFE_INTEGER },
		};
		const lineContent = document.getText(lineRange);
		const priceLine = lineContent.trim();

		const dateMatch = priceLine.match(/^(\d{4}[-/]\d{2}[-/]\d{2})/);
		if (!dateMatch || dateMatch.length < 2 || !dateMatch[1]) {
			throw new Error(`Failed to parse date from price line: ${priceLine}`);
		}
		const date = String(dateMatch[1]);

		const priceRegex = /price\s+([A-Z][A-Z0-9._-]*)\s+([-+0-9.,()*/\s]+)\s+([A-Z][A-Z0-9._-]*)/;
		const priceMatch = priceLine.match(priceRegex);

		if (!priceMatch || priceMatch.length < 4) {
			throw new Error(`Failed to parse price components from line: ${priceLine}`);
		}

		const commodity: string = priceMatch[1] || '';
		const amountExpression: string = priceMatch[2] || '';
		const currency: string = priceMatch[3] || '';

		if (!commodity || !amountExpression || !currency) {
			throw new Error(`Missing required price components in line: ${priceLine}`);
		}

		const amountValue = parseExpression(amountExpression);
		const amount: string = amountValue.toString();

		if (commodity !== node.name) {
			logger.warn(`Extracted commodity ${commodity} doesn't match expected ${node.name}, using node.name`);
			return {
				name: node.name,
				date,
				price: { amount, currency },
			};
		}

		return {
			name: commodity,
			date,
			price: { amount, currency },
		};
	}

	/**
	 * Invalidate caches only for the affected scopes (or all scopes when scopeKeys is null).
	 */
	invalidateScopes(scopeKeys: ReadonlySet<string> | null): void {
		if (scopeKeys === null) {
			this.invalidateAllCaches();
			return;
		}
		this.cacheEpoch++;
		for (const scopeKey of scopeKeys) {
			this.currencyUsageCaches.delete(scopeKey);
			this.currencyUsageVersions.delete(scopeKey);
			this.lastCurrencyUsageUpdates.delete(scopeKey);
			this.priceIndexes.delete(scopeKey);
			this.priceIndexUpdatedAt.delete(scopeKey);
			this.priceIndexBuilds.delete(scopeKey);
			this.conversionPathCaches.delete(scopeKey);
		}
	}

	/**
	 * Invalidates all caches
	 */
	invalidateAllCaches(): void {
		this.currencyUsageCaches.clear();
		this.currencyUsageVersions.clear();
		this.lastCurrencyUsageUpdates.clear();
		this.invalidateConversionCaches();
	}
}
