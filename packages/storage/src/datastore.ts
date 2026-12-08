import { customAlphabet } from 'nanoid/non-secure';
import { Index } from './data-index';
import type { Document, IndexableValue } from './types';

type DataStoreOptions = {
	/**
	 * Automatically create indices for fields mentioned in this array
	 */
	indices?: string[];
};

// MongoDB-like query operators with better typing
type ComparisonOperator<T> = {
	$gt?: T;
	$gte?: T;
	$lt?: T;
	$lte?: T;
	$ne?: T;
	$in?: T[];
	$nin?: T[];
};

type QueryValue = unknown | ComparisonOperator<unknown>;

type Query<T> =
	& {
		[K in keyof T]?: QueryValue;
	}
	& {
		[key: string]: QueryValue;
	};

class DataStore<Schema> {
	private data = new Map<string, Document<Schema>>();
	// Change to use the new Index class
	private indices: Map<string, Index<Schema>> = new Map();
	private indexEntries: Array<[string, Index<Schema>]> = [];

	private idGenerator = customAlphabet('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ', 10);

	private generateId(): string {
		return this.idGenerator(10);
	}

	constructor(options: DataStoreOptions = {}) {
		// Create indices for any fields specified in options
		if (options.indices) {
			for (const field of options.indices) {
				this.ensureIndexAsync(field);
			}
		}
	}

	/**
	 * Ensures an index exists for the specified field
	 * @param fieldName Field to create an index for
	 */
	ensureIndexAsync(fieldName: string): void {
		if (!this.indices.has(fieldName)) {
			const index = new Index<Schema>(fieldName);
			this.indices.set(fieldName, index);
			// Backfill existing documents if ensureIndexAsync is called after inserts
			for (const [id, doc] of this.data.entries()) {
				index.add(id, doc[fieldName as keyof Schema]);
			}
			this.indexEntries = Array.from(this.indices.entries());
		}
	}

	/**
	 * Get the discreteness value for a specific index
	 * @param fieldName The field name of the index
	 * @returns Discreteness value between 0 and 1, or -1 if index doesn't exist
	 */
	getIndexDiscreteness(fieldName: string): number {
		const index = this.indices.get(fieldName);
		if (!index) return -1;

		return index.getDiscreteness();
	}

	/**
	 * Insert multiple documents into the datastore
	 * @param docs Documents to insert
	 * @returns Array of inserted documents with IDs
	 */
	async insertAsync<T extends Schema>(docs: T[]): Promise<Document<T>[]> {
		const insertedDocs: Document<T>[] = [];
		for (const doc of docs) {
			insertedDocs.push(this.insertOne(doc));
		}
		return insertedDocs;
	}

	/**
	 * Replace matching documents, reusing IDs when all indexed values are equal.
	 * The reuse key only narrows candidate lookup; indexed values are always
	 * verified before an existing document is updated in place.
	 */
	async replaceAsync<T extends Schema>(
		query: Query<Schema>,
		docs: T[],
		getReuseKey: (doc: Schema) => unknown,
	): Promise<Document<T>[]> {
		const existingDocuments = this.findSync(query);
		if (existingDocuments.length === 0) return this.insertAsync(docs);

		const existingByKey = new Map<unknown, Document<Schema>[]>();
		for (const existing of existingDocuments) {
			const key = getReuseKey(existing);
			const bucket = existingByKey.get(key);
			if (bucket) bucket.push(existing);
			else existingByKey.set(key, [existing]);
		}

		const replacements: Document<T>[] = [];
		for (const doc of docs) {
			const bucket = existingByKey.get(getReuseKey(doc));
			let reusableIndex = -1;
			if (bucket) {
				for (let index = bucket.length - 1; index >= 0; index--) {
					if (this.haveEqualIndexValues(bucket[index]!, doc)) {
						reusableIndex = index;
						break;
					}
				}
			}
			if (!bucket || reusableIndex < 0) {
				replacements.push(this.insertOne(doc));
				continue;
			}

			const reusable = bucket[reusableIndex]!;
			const last = bucket.pop();
			if (reusableIndex < bucket.length) bucket[reusableIndex] = last!;
			const replacement = { ...doc, _id: reusable._id } as Document<T>;
			this.data.set(reusable._id, replacement as Document<Schema>);
			replacements.push(replacement);
		}

		for (const bucket of existingByKey.values()) {
			for (const existing of bucket) this.removeOne(existing._id);
		}
		return replacements;
	}

	private haveEqualIndexValues(left: Schema, right: Schema): boolean {
		const entries = this.indexEntries;
		for (let i = 0; i < entries.length; i++) {
			const [field, index] = entries[i]!;
			const leftValue = left[field as keyof Schema];
			const rightValue = right[field as keyof Schema];
			const leftIndexable = index.isIndexable(leftValue);
			const rightIndexable = index.isIndexable(rightValue);
			if (!leftIndexable && !rightIndexable) continue;
			if (!leftIndexable || !rightIndexable) return false;
			if (leftValue !== rightValue && !(Number.isNaN(leftValue) && Number.isNaN(rightValue))) return false;
		}
		return true;
	}

	/**
	 * Insert a single document
	 * @param doc Document to insert
	 * @returns Inserted document with ID
	 */
	private insertOne<T extends Schema>(doc: T): Document<T> {
		const _id = this.generateId();
		const newDoc = { ...doc, _id } as Document<T>;
		this.data.set(_id, newDoc);

		// Update indices
		const entries = this.indexEntries;
		for (let i = 0; i < entries.length; i++) {
			const [field, index] = entries[i]!;
			const value = doc[field as keyof Schema];
			index.add(_id, value);
		}

		return newDoc;
	}

	/**
	 * Remove a single document by ID
	 * @param id Document ID to remove
	 */
	private removeOne(id: string): void {
		const doc = this.data.get(id);
		if (doc) {
			this.data.delete(id);
			// Update indices
			const entries = this.indexEntries;
			for (let i = 0; i < entries.length; i++) {
				const [field, index] = entries[i]!;
				const value = doc[field as keyof Schema];
				index.remove(id, value as IndexableValue);
			}
		}
	}

	public async findAsync(query: Query<Schema>): Promise<Document<Schema>[]> {
		return this.findSync(query);
	}

	public removeSync(query: Query<Schema>): void {
		const docs = this.findSync(query);
		for (const doc of docs) {
			this.removeOne(doc._id);
		}
	}

	/**
	 * Remove multiple documents by their IDs
	 * @param ids Array of document IDs to remove
	 */
	public async removeAsync(query: Query<Schema>): Promise<void> {
		const docs = this.findSync(query);
		for (const doc of docs) {
			this.removeOne(doc._id);
		}
	}

	/**
	 * Check if a document field matches a query value, handling MongoDB-like operators
	 * @param docValue Document field value
	 * @param queryValue Query value or operator
	 */
	private matchesValue(docValue: unknown, queryValue: QueryValue): boolean {
		if (queryValue === null || typeof queryValue !== 'object' || Array.isArray(queryValue)) {
			return docValue === queryValue;
		}

		const opValueEntries = Object.entries(queryValue as Record<string, unknown>);
		for (const [op, opValue] of opValueEntries) {
			switch (op) {
				case '$gt': {
					const a = docValue as string & number & bigint;
					const b = opValue as string & number & bigint;
					if (!(a > b)) return false;
					break;
				}
				case '$gte': {
					const a = docValue as string & number & bigint;
					const b = opValue as string & number & bigint;
					if (!(a >= b)) return false;
					break;
				}
				case '$lt': {
					const a = docValue as string & number & bigint;
					const b = opValue as string & number & bigint;
					if (!(a < b)) return false;
					break;
				}
				case '$lte': {
					const a = docValue as string & number & bigint;
					const b = opValue as string & number & bigint;
					if (!(a <= b)) return false;
					break;
				}
				case '$ne': {
					if (docValue === opValue) return false;
					break;
				}
				case '$in': {
					if (!Array.isArray(opValue) || !opValue.includes(docValue)) return false;
					break;
				}
				case '$nin': {
					if (!Array.isArray(opValue) || opValue.includes(docValue)) return false;
					break;
				}
				default: {
					const docObj = docValue as Record<string, unknown>;
					if (op[0] !== '$' && docObj?.[op] !== opValue) return false;
				}
			}
		}

		return true;
	}

	/**
	 * Find documents matching the query
	 * @param query MongoDB-like query object
	 * @returns Array of matching documents
	 */

	public findSync(query: Query<Schema>): Document<Schema>[] {
		const results: Document<Schema>[] = [];
		const queryEntries = Object.entries(query);
		if (queryEntries.length === 0) {
			return Array.from(this.data.values());
		}

		// Collect candidate ID sets from all usable indices (equality + numeric range).
		const candidateSets: ReadonlySet<string>[] = [];
		const satisfiedEqualityFields = new Set<string>();

		for (let i = 0; i < queryEntries.length; i++) {
			const [field, queryValue] = queryEntries[i]!;
			const index = this.indices.get(field);
			if (!index) continue;

			// Simple equality query on indexed field
			if (index.isIndexable(queryValue)) {
				const ids = index.getIds(queryValue as IndexableValue);
				if (ids) {
					if (ids.size === 0) {
						return results;
					}
					candidateSets.push(ids);
					satisfiedEqualityFields.add(field);
				}
				continue;
			}

			// Range queries on numeric fields
			if (queryValue !== null && typeof queryValue === 'object' && !Array.isArray(queryValue)) {
				const opValue = queryValue as ComparisonOperator<number | bigint | string>;
				const hasGt = opValue.$gt !== undefined;
				const hasGte = opValue.$gte !== undefined;
				const hasLt = opValue.$lt !== undefined;
				const hasLte = opValue.$lte !== undefined;
				if (hasGt || hasGte || hasLt || hasLte) {
					const indexKeys = Array.from(index.keys());
					if (indexKeys.length > 0) {
						const comparableKeys = indexKeys.filter(k =>
							typeof k === 'number' || typeof k === 'bigint'
							|| (typeof k === 'string' && !isNaN(Number(k)))
						) as Array<number | bigint | string>;

						const candidateIds = new Set<string>();
						for (const key of comparableKeys) {
							if (
								(!hasGt || key > opValue.$gt!)
								&& (!hasGte || key >= opValue.$gte!)
								&& (!hasLt || key < opValue.$lt!)
								&& (!hasLte || key <= opValue.$lte!)
							) {
								const ids = index.getIds(key);
								if (ids) {
									for (const id of ids) candidateIds.add(id);
								}
							}
						}

						if (candidateIds.size === 0) {
							return results;
						}
						candidateSets.push(candidateIds);
					}
				}
			}
		}

		if (candidateSets.length > 0) {
			// Drive iteration from the smallest indexed candidate set and intersect with the rest.
			candidateSets.sort((a, b) => a.size - b.size);
			const primarySet = candidateSets[0]!;
			const secondarySets = candidateSets.slice(1);
			const remainingQueryEntries = satisfiedEqualityFields.size === queryEntries.length
				? []
				: queryEntries.filter(([key]) => !satisfiedEqualityFields.has(key));

			outer: for (const id of primarySet) {
				for (let s = 0; s < secondarySets.length; s++) {
					if (!secondarySets[s]!.has(id)) {
						continue outer;
					}
				}
				const doc = this.data.get(id);
				if (!doc) continue;

				for (let q = 0; q < remainingQueryEntries.length; q++) {
					const [key, queryValue] = remainingQueryEntries[q]!;
					if (!this.matchesValue(doc[key as keyof Schema], queryValue)) {
						continue outer;
					}
				}

				results.push(doc);
			}

			return results;
		}

		// Fallback to scanning all documents if no index is available
		for (const doc of this.data.values()) {
			let match = true;
			for (let q = 0; q < queryEntries.length; q++) {
				const [key, queryValue] = queryEntries[q]!;
				if (!this.matchesValue(doc[key as keyof Schema], queryValue)) {
					match = false;
					break;
				}
			}
			if (match) {
				results.push(doc);
			}
		}

		return results;
	}

	/**
	 * Count documents matching the query
	 * @param query MongoDB-like query object
	 * @returns Number of matching documents
	 */
	async countAsync(query: Query<Schema> = {}): Promise<number> {
		const results = await this.findSync(query);
		return results.length;
	}

	/**
	 * Get all documents in the datastore
	 * @returns Array of all documents
	 */
	async getAllAsync(): Promise<Document<Schema>[]> {
		// Cast the result to the expected Document<Schema>[] type
		return Array.from(this.data.values()) as Document<Schema>[];
	}

	async dropDatabaseAsync(): Promise<void> {
		this.data.clear();
		this.indices.clear();
		this.indexEntries = [];
	}
}

export default DataStore;
