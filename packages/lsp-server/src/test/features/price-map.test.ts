import { describe, expect, it, vi } from 'vitest';

vi.mock('@bean-lsp/shared', () => ({
	Logger: class {
		debug() {}
		info() {}
		warn() {}
		error() {}
	},
}));
vi.mock('../../common/features/symbol-index', () => ({
	SymbolIndex: class {},
}));
vi.mock('../../common/features/symbol-extractors', () => ({
	SymbolKey: { TYPE: 's' },
	SymbolType: { PRICE: 9 },
}));
vi.mock('../../common/utils/ast-utils', () => ({
	findAllTransactions: async () => [],
}));
vi.mock('../../common/document-store', () => ({
	DocumentStore: class {},
}));
vi.mock('../../common/trees', () => ({
	Trees: class {},
}));
import { PriceMap } from '../../common/features/prices-index/price-map';
import { SymbolKey, SymbolType } from '../../common/features/symbol-extractors';
import { InMemoryDocumentStore } from '../utils/test-server-harness';

function sym(uri: string, name: string, line: number) {
	return {
		[SymbolKey.TYPE]: SymbolType.PRICE,
		_uri: uri,
		name,
		range: [line, 0, line, 10],
		kind: 1,
	};
}

describe('PriceMap correctness', () => {
	it('chooses latest and historical direct rate correctly', async () => {
		const uri = 'file:///prices.bean';
		const text = [
			'2024-01-01 price HOOL 100 USD',
			'2024-01-10 price HOOL 120 USD',
			'2024-01-20 price HOOL 150 USD',
		].join('\n');
		const docs = new InMemoryDocumentStore({ [uri]: text });
		const trees = {} as never;
		const declarations = [sym(uri, 'HOOL', 0), sym(uri, 'HOOL', 1), sym(uri, 'HOOL', 2)];
		const symbolIndex = {
			async getPricesDeclarations(query: { name?: string }) {
				return query?.name ? declarations.filter(d => d.name === query.name) : declarations;
			},
		} as unknown as import('../../common/features/symbol-index').SymbolIndex;

		const priceMap = new PriceMap(symbolIndex, trees, docs as never);
		const latest = await priceMap.getConvertedPrice('HOOL', 'USD');
		const historical = await priceMap.getConvertedPrice('HOOL', 'USD', '2024-01-15');
		const tooEarly = await priceMap.getConvertedPrice('HOOL', 'USD', '2023-12-31');

		expect(latest?.conversionRate.toString()).toBe('150');
		expect(historical?.conversionRate.toString()).toBe('120');
		expect(tooEarly).toBeUndefined();
	});

	it('invalidates caches and reflects edited prices', async () => {
		const uri = 'file:///prices.bean';
		const initial = [
			'2024-01-01 price HOOL 100 USD',
			'2024-01-10 price AAPL 200 USD',
		].join('\n');
		const docs = new InMemoryDocumentStore({ [uri]: initial });
		const trees = {} as never;
		const declarations = [sym(uri, 'HOOL', 0), sym(uri, 'AAPL', 1)];
		const symbolIndex = {
			async getPricesDeclarations(query: { name?: string }) {
				return query?.name ? declarations.filter(d => d.name === query.name) : declarations;
			},
		} as unknown as import('../../common/features/symbol-index').SymbolIndex;

		const priceMap = new PriceMap(symbolIndex, trees, docs as never);
		const first = await priceMap.getConvertedPrice('HOOL', 'AAPL');
		expect(first?.conversionRate.toString()).toBe('0.5');

		docs.set(
			uri,
			[
				'2024-01-01 price HOOL 300 USD',
				'2024-01-10 price AAPL 200 USD',
			].join('\n'),
		);

		const stale = await priceMap.getConvertedPrice('HOOL', 'AAPL');
		expect(stale?.conversionRate.toString()).toBe('0.5');

		priceMap.invalidateAllCaches();
		const refreshed = await priceMap.getConvertedPrice('HOOL', 'AAPL');
		expect(refreshed?.conversionRate.toString()).toBe('1.5');
	});

	it('isolates declarations and conversion caches by workspace', async () => {
		const oneUri = 'file:///one/prices.bean';
		const twoUri = 'file:///two/prices.bean';
		const docs = new InMemoryDocumentStore({
			[oneUri]: '2024-01-01 price HOOL 100 USD',
			[twoUri]: '2024-01-01 price HOOL 200 USD',
		});
		const declarations = [sym(oneUri, 'HOOL', 0), sym(twoUri, 'HOOL', 0)];
		const symbolIndex = {
			getWorkspaceForUri(uri: string) {
				return uri.startsWith('file:///one') ? 'file:///one' : 'file:///two';
			},
			async getPricesDeclarations(query: { name?: string }, scopeUri?: string) {
				return declarations.filter(declaration =>
					(!query.name || declaration.name === query.name)
					&& (!scopeUri || declaration._uri.startsWith(scopeUri))
				);
			},
		} as unknown as import('../../common/features/symbol-index').SymbolIndex;
		const priceMap = new PriceMap(symbolIndex, {} as never, docs as never);

		const one = await priceMap.getConvertedPrice('HOOL', 'USD', undefined, oneUri);
		const two = await priceMap.getConvertedPrice('HOOL', 'USD', undefined, twoUri);

		expect(one?.conversionRate.toString()).toBe('100');
		expect(two?.conversionRate.toString()).toBe('200');
	});

	it('uses AST-extracted priceAmount/priceCurrency with zero document reads and handles expressions/slashes', async () => {
		const uri = 'file:///ast-prices.bean';
		const retrieve = vi.fn(async () => {
			throw new Error('documents.retrieve should not be called for AST-populated price symbols');
		});
		const declarations = [
			{
				[SymbolKey.TYPE]: SymbolType.PRICE,
				_uri: uri,
				name: 'HOOL',
				date: '2024-01-01',
				priceAmount: '1,000.50',
				priceCurrency: 'USD',
				range: [0, 0, 0, 30],
				kind: 1,
			},
			{
				[SymbolKey.TYPE]: SymbolType.PRICE,
				_uri: uri,
				name: 'HOOL',
				date: '2024/01/10',
				priceAmount: '(100 + 20) * 10',
				priceCurrency: 'USD',
				range: [1, 0, 1, 35],
				kind: 1,
			},
			{
				[SymbolKey.TYPE]: SymbolType.PRICE,
				_uri: uri,
				name: 'EUR',
				date: '2024-01-05',
				priceAmount: '1.2',
				priceCurrency: 'USD',
				range: [2, 0, 2, 25],
				kind: 1,
			},
		];
		const symbolIndex = {
			async getPricesDeclarations(query: { name?: string }) {
				return query?.name ? declarations.filter(d => d.name === query.name) : declarations;
			},
			async getCommodityUsageCounts() {
				return new Map([['USD', 50], ['EUR', 5], ['HOOL', 2]]);
			},
		} as unknown as import('../../common/features/symbol-index').SymbolIndex;

		const priceMap = new PriceMap(symbolIndex, {} as never, { retrieve } as never);
		const latest = await priceMap.getPriceByCommodity('HOOL');
		const historical = await priceMap.getPriceByCommodity('HOOL', '2024-01-05');
		const indirect = await priceMap.getConvertedPrice('HOOL', 'EUR', '2024-01-10');
		const mainCurrency = await priceMap.getMostUsedCurrency();

		expect(retrieve).not.toHaveBeenCalled();
		expect(latest?.price).toEqual({ amount: '1200', currency: 'USD' });
		expect(historical?.price).toEqual({ amount: '1000.5', currency: 'USD' });
		expect(indirect?.path).toEqual(['HOOL', 'USD', 'EUR']);
		expect(indirect?.conversionRate.toFixed(2)).toBe('1000.00');
		expect(mainCurrency).toBe('USD');
	});

	it('invalidates only affected workspace scopes on targeted onPricesChanged notifications', async () => {
		const w1 = 'file:///w1';
		const w2 = 'file:///w2';
		let w1Price = '100';
		let w2Price = '200';
		let listener: ((scopes: ReadonlySet<string> | null) => void) | undefined;

		const getPricesDeclarations = vi.fn(async (_query: { name?: string }, scopeUri?: string) => {
			if (scopeUri?.startsWith(w1)) {
				return [{
					[SymbolKey.TYPE]: SymbolType.PRICE,
					_uri: `${w1}/prices.bean`,
					name: 'HOOL',
					date: '2024-01-01',
					priceAmount: w1Price,
					priceCurrency: 'USD',
					range: [0, 0, 0, 20],
					kind: 1,
				}];
			}
			return [{
				[SymbolKey.TYPE]: SymbolType.PRICE,
				_uri: `${w2}/prices.bean`,
				name: 'HOOL',
				date: '2024-01-01',
				priceAmount: w2Price,
				priceCurrency: 'USD',
				range: [0, 0, 0, 20],
				kind: 1,
			}];
		});

		const symbolIndex = {
			getWorkspaceForUri(uri: string) {
				return uri.startsWith(w1) ? w1 : w2;
			},
			onPricesChanged(cb: (scopes: ReadonlySet<string> | null) => void) {
				listener = cb;
				return () => {};
			},
			getPricesDeclarations,
		} as unknown as import('../../common/features/symbol-index').SymbolIndex;

		const priceMap = new PriceMap(symbolIndex, {} as never, {} as never);
		expect((await priceMap.getConvertedPrice('HOOL', 'USD', undefined, `${w1}/a.bean`))?.conversionRate.toString())
			.toBe('100');
		expect((await priceMap.getConvertedPrice('HOOL', 'USD', undefined, `${w2}/a.bean`))?.conversionRate.toString())
			.toBe('200');
		expect(getPricesDeclarations).toHaveBeenCalledTimes(2);

		// Only w1 prices changed -> w2 must stay cached without re-querying storage
		w1Price = '150';
		w2Price = '999';
		listener?.(new Set([`workspace:${w1}`]));

		expect((await priceMap.getConvertedPrice('HOOL', 'USD', undefined, `${w1}/a.bean`))?.conversionRate.toString())
			.toBe('150');
		expect((await priceMap.getConvertedPrice('HOOL', 'USD', undefined, `${w2}/a.bean`))?.conversionRate.toString())
			.toBe('200');
		expect(getPricesDeclarations).toHaveBeenCalledTimes(3);
	});

	it('refreshes getMostUsedCurrency after non-price transaction edits without invalidating the price graph', async () => {
		const uri = 'file:///ledger.bean';
		let aggregateVersion = 1;
		let counts = new Map<string, number>([['USD', 5], ['CNY', 2]]);

		const getPricesDeclarations = vi.fn(async () => [{
			[SymbolKey.TYPE]: SymbolType.PRICE,
			_uri: uri,
			name: 'HOOL',
			date: '2024-01-01',
			priceAmount: '100',
			priceCurrency: 'USD',
			range: [0, 0, 0, 20],
			kind: 1,
		}]);

		const symbolIndex = {
			getAggregateMutationVersion: () => aggregateVersion,
			getCommodityUsageCounts: vi.fn(async () => new Map(counts)),
			getPricesDeclarations,
		} as unknown as import('../../common/features/symbol-index').SymbolIndex;

		const priceMap = new PriceMap(symbolIndex, {} as never, {} as never);
		expect(await priceMap.getMostUsedCurrency(uri)).toBe('USD');
		expect(getPricesDeclarations).toHaveBeenCalledTimes(1);

		// Calling again without any SymbolIndex mutation hits cache
		expect(await priceMap.getMostUsedCurrency(uri)).toBe('USD');
		expect(symbolIndex.getCommodityUsageCounts).toHaveBeenCalledTimes(1);

		// Simulate regular transaction edits changing dominant currency to CNY (no price change)
		counts = new Map<string, number>([['USD', 5], ['CNY', 50]]);
		aggregateVersion++;

		expect(await priceMap.getMostUsedCurrency(uri)).toBe('CNY');
		expect(symbolIndex.getCommodityUsageCounts).toHaveBeenCalledTimes(2);
		// Price graph cache must remain untouched (no price declarations re-fetched)
		expect(getPricesDeclarations).toHaveBeenCalledTimes(1);
	});
});
