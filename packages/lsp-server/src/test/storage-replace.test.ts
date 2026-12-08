import DataStore from '@bean-lsp/storage';
import { describe, expect, it } from 'vitest';

type StoredSymbol = {
	_uri: string;
	s: number;
	name: string;
	range: number[];
};

describe('DataStore.replaceAsync', () => {
	it('inserts normally when no matching documents exist', async () => {
		const store = new DataStore<StoredSymbol>();
		store.ensureIndexAsync('_uri');
		store.ensureIndexAsync('name');

		const inserted = await store.replaceAsync(
			{ _uri: 'a' },
			[{ _uri: 'a', s: 1, name: 'first', range: [1] }],
			doc => doc.name,
		);

		expect(inserted).toHaveLength(1);
		expect(await store.findAsync({ _uri: 'a', name: 'first' })).toEqual(inserted);
	});

	it('reuses IDs only when every indexed value is unchanged', async () => {
		const store = new DataStore<StoredSymbol>();
		store.ensureIndexAsync('_uri');
		store.ensureIndexAsync('s');
		store.ensureIndexAsync('name');
		const inserted = await store.insertAsync([
			{ _uri: 'a', s: 1, name: 'same', range: [1] },
			{ _uri: 'a', s: 1, name: 'same', range: [2] },
			{ _uri: 'a', s: 2, name: 'collision', range: [3] },
			{ _uri: 'a', s: 3, name: 'removed', range: [4] },
			{ _uri: 'b', s: 1, name: 'outside', range: [5] },
		]);
		const reusableIds = new Set(inserted.slice(0, 2).map(doc => doc._id));
		const collisionId = inserted[2]!._id;
		const outsideId = inserted[4]!._id;

		const replacements = await store.replaceAsync(
			{ _uri: 'a' },
			[
				{ _uri: 'a', s: 1, name: 'same', range: [10] },
				{ _uri: 'a', s: 1, name: 'same', range: [20] },
				{ _uri: 'a', s: 4, name: 'collision', range: [30] },
				{ _uri: 'a', s: 5, name: 'added', range: [40] },
			],
			doc => doc.name,
		);

		expect(new Set(replacements.slice(0, 2).map(doc => doc._id))).toEqual(reusableIds);
		expect(replacements[2]?._id).not.toBe(collisionId);
		expect(await store.findAsync({ _uri: 'a', s: 3 })).toEqual([]);
		expect(await store.findAsync({ _uri: 'a', s: 2 })).toEqual([]);
		expect((await store.findAsync({ _uri: 'a', name: 'same' })).map(doc => doc.range).sort())
			.toEqual([[10], [20]]);
		expect((await store.findAsync({ _uri: 'b' }))[0]?._id).toBe(outsideId);
		expect(await store.countAsync()).toBe(5);
	});

	it('supports removing every matching document', async () => {
		const store = new DataStore<StoredSymbol>();
		store.ensureIndexAsync('_uri');
		await store.insertAsync([
			{ _uri: 'a', s: 1, name: 'one', range: [1] },
			{ _uri: 'b', s: 1, name: 'two', range: [2] },
		]);

		await store.replaceAsync({ _uri: 'a' }, [], doc => doc.name);

		expect(await store.findAsync({ _uri: 'a' })).toEqual([]);
		expect(await store.countAsync()).toBe(1);
	});

	it('intersects multiple equality indices and range bounds accurately', async () => {
		type WorkspaceSymbol = StoredSymbol & { _workspace: string };
		const store = new DataStore<WorkspaceSymbol>();
		store.ensureIndexAsync('_uri');
		store.ensureIndexAsync('_workspace');
		store.ensureIndexAsync('s');
		store.ensureIndexAsync('name');

		await store.insertAsync([
			{ _uri: 'w1/a', _workspace: 'w1', s: 1, name: 'USD', range: [1] },
			{ _uri: 'w1/b', _workspace: 'w1', s: 2, name: 'USD', range: [2] },
			{ _uri: 'w1/c', _workspace: 'w1', s: 3, name: 'EUR', range: [3] },
			{ _uri: 'w2/a', _workspace: 'w2', s: 1, name: 'USD', range: [4] },
		]);

		const exact = await store.findAsync({ _workspace: 'w1', s: 1, name: 'USD' });
		expect(exact.map(d => d._uri)).toEqual(['w1/a']);

		const empty = await store.findAsync({ _workspace: 'w1', s: 1, name: 'JPY' });
		expect(empty).toEqual([]);

		const ranged = await store.findAsync({ _workspace: 'w1', s: { $gte: 2, $lte: 3 } });
		expect(ranged.map(d => d._uri).sort()).toEqual(['w1/b', 'w1/c']);
	});

	it('backfills index when ensureIndexAsync is called after insert', async () => {
		const store = new DataStore<StoredSymbol>();
		await store.insertAsync([
			{ _uri: 'a', s: 1, name: 'alpha', range: [1] },
			{ _uri: 'b', s: 2, name: 'beta', range: [2] },
		]);

		store.ensureIndexAsync('name');
		const found = await store.findAsync({ name: 'beta' });
		expect(found).toHaveLength(1);
		expect(found[0]?._uri).toBe('b');
	});
});
