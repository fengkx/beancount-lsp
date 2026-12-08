import { getParser, Logger } from '@bean-lsp/shared';
import { LRUMapWithDelete as LRUMap } from 'mnemonist';
import { Disposable, Position } from 'vscode-languageserver';
import { TextDocument } from 'vscode-languageserver-textdocument';
import Parser from 'web-tree-sitter';
import { DocumentStore, TextDocumentChange2 } from './document-store';
import { expandRowRangeToTopLevelBounds } from './utils/top-level-nodes';

// Create a logger for the trees module
const logger = new Logger('trees');

class Entry {
	private readers = 0;
	private retired = false;
	private deleted = false;

	constructor(
		public version: number,
		public tree: Parser.Tree,
		public edits: Array<{ edits: Parser.Edit[]; sequential: boolean }>,
		public readonly treeId: number,
	) {}

	acquire(): () => void {
		if (this.retired) {
			throw new Error('Cannot acquire a retired parse tree');
		}
		this.readers++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.readers--;
			this.deleteIfUnused();
		};
	}

	retire(): void {
		this.retired = true;
		this.deleteIfUnused();
	}

	private deleteIfUnused(): void {
		if (!this.retired || this.readers > 0 || this.deleted) return;
		this.deleted = true;
		this.tree.delete();
	}
}

export interface TreeDelta {
	readonly previousTreeId: number;
	readonly dirtyOldStartRow: number;
	readonly dirtyOldEndRow: number;
	readonly dirtyNewStartRow: number;
	readonly dirtyNewEndRow: number;
	readonly lineDelta: number;
}

export interface ParseTreeLease extends Disposable {
	readonly tree: Parser.Tree;
}

interface EditedRowSpan {
	dirtyNewStartRow: number;
	dirtyNewEndRow: number;
	totalLineDelta: number;
}

/**
 * Computes the union of rows touched by a sequence of applied edits, expressed in
 * the final (post-edit) document's row coordinate space, plus the net line delta.
 */
function computeEditedRowSpan(flatEdits: readonly Parser.Edit[]): EditedRowSpan | undefined {
	let dirtyNewStartRow = Number.POSITIVE_INFINITY;
	let dirtyNewEndRow = -1;
	let totalLineDelta = 0;

	for (let i = 0; i < flatEdits.length; i++) {
		const edit = flatEdits[i]!;
		const eStart = edit.startPosition.row;
		const eOldEnd = edit.oldEndPosition.row;
		const eNewEnd = edit.newEndPosition.row;
		const eDelta = eNewEnd - eOldEnd;

		if (dirtyNewStartRow <= dirtyNewEndRow) {
			if (dirtyNewStartRow > eOldEnd) {
				dirtyNewStartRow += eDelta;
			} else if (dirtyNewStartRow >= eStart) {
				dirtyNewStartRow = Math.min(dirtyNewStartRow, eStart);
			}
			if (dirtyNewEndRow >= eOldEnd) {
				dirtyNewEndRow += eDelta;
			} else if (dirtyNewEndRow >= eStart) {
				dirtyNewEndRow = Math.max(dirtyNewEndRow, eNewEnd);
			}
		}

		dirtyNewStartRow = Math.min(dirtyNewStartRow, eStart);
		dirtyNewEndRow = Math.max(dirtyNewEndRow, eNewEnd);
		totalLineDelta += eDelta;
	}

	if (!Number.isFinite(dirtyNewStartRow) || dirtyNewEndRow < 0) {
		return undefined;
	}
	return { dirtyNewStartRow, dirtyNewEndRow, totalLineDelta };
}

function mergeTreeChangedRanges(
	editedBase: Parser.Tree,
	newTree: Parser.Tree,
	span: EditedRowSpan,
): void {
	if (typeof editedBase.getChangedRanges !== 'function') return;

	const changedRanges = editedBase.getChangedRanges(newTree);
	for (let i = 0; i < changedRanges.length; i++) {
		const range = changedRanges[i]!;
		const rStart = range.startPosition.row;
		const rEnd = range.endPosition.column === 0 && range.endPosition.row > rStart
			? range.endPosition.row - 1
			: range.endPosition.row;
		span.dirtyNewStartRow = Math.min(span.dirtyNewStartRow, rStart);
		span.dirtyNewEndRow = Math.max(span.dirtyNewEndRow, rEnd);
	}
}

function computeTreeDelta(
	previousTreeId: number,
	oldTree: Parser.Tree,
	editedBase: Parser.Tree,
	newTree: Parser.Tree,
	flatEdits: readonly Parser.Edit[],
	totalLineCount: number,
): TreeDelta | undefined {
	if (
		flatEdits.length === 0
		|| !oldTree.rootNode
		|| !newTree.rootNode
		|| typeof oldTree.rootNode.child !== 'function'
		|| typeof newTree.rootNode.child !== 'function'
	) {
		return undefined;
	}

	const span = computeEditedRowSpan(flatEdits);
	if (!span) return undefined;

	mergeTreeChangedRanges(editedBase, newTree, span);

	let { dirtyNewStartRow, dirtyNewEndRow } = span;
	const { totalLineDelta } = span;
	let dirtyOldStartRow = dirtyNewStartRow;
	let dirtyOldEndRow = dirtyNewEndRow - totalLineDelta;

	// Expand to enclosing top-level directive boundaries in both trees so no directive
	// straddles the dirty window (converges in at most 2 passes).
	for (let pass = 0; pass < 2; pass++) {
		const prevNewStart = dirtyNewStartRow;
		const prevNewEnd = dirtyNewEndRow;
		const prevOldStart = dirtyOldStartRow;
		const prevOldEnd = dirtyOldEndRow;

		const newBounds = expandRowRangeToTopLevelBounds(newTree.rootNode, dirtyNewStartRow, dirtyNewEndRow);
		dirtyNewStartRow = newBounds.startRow;
		dirtyNewEndRow = newBounds.endRow;
		dirtyOldStartRow = Math.min(dirtyOldStartRow, dirtyNewStartRow);
		dirtyOldEndRow = Math.max(dirtyOldEndRow, dirtyNewEndRow - totalLineDelta);

		if (dirtyOldEndRow >= dirtyOldStartRow) {
			const oldBounds = expandRowRangeToTopLevelBounds(oldTree.rootNode, dirtyOldStartRow, dirtyOldEndRow);
			dirtyOldStartRow = oldBounds.startRow;
			dirtyOldEndRow = oldBounds.endRow;
			dirtyNewStartRow = Math.min(dirtyNewStartRow, dirtyOldStartRow);
			dirtyNewEndRow = Math.max(dirtyNewEndRow, dirtyOldEndRow + totalLineDelta);
		}

		if (
			dirtyNewStartRow === prevNewStart
			&& dirtyNewEndRow === prevNewEnd
			&& dirtyOldStartRow === prevOldStart
			&& dirtyOldEndRow === prevOldEnd
		) {
			break;
		}
	}

	if (dirtyNewStartRow < 0 || dirtyOldStartRow < 0) {
		return undefined;
	}
	if (dirtyNewEndRow < dirtyNewStartRow - 1 || dirtyOldEndRow < dirtyOldStartRow - 1) {
		return undefined;
	}
	// If the dirty window covers more than half the document, incremental patching is not worth it
	if (totalLineCount > 0 && (dirtyNewEndRow - dirtyNewStartRow + 1) > Math.max(200, totalLineCount * 0.5)) {
		return undefined;
	}

	return {
		previousTreeId,
		dirtyOldStartRow,
		dirtyOldEndRow,
		dirtyNewStartRow,
		dirtyNewEndRow,
		lineDelta: totalLineDelta,
	};
}

export class Trees {
	private readonly _cache = new LRUMap<string, Entry>(100);
	private readonly _parseQueue = new Map<string, Promise<Entry | undefined>>();
	private readonly _epochs = new Map<string, number>();
	private readonly _treeIds = new WeakMap<Parser.Tree, number>();
	private readonly _treeDeltas = new WeakMap<Parser.Tree, TreeDelta>();
	private _nextTreeId = 0;
	private _disposed = false;

	private readonly _listener: Disposable[] = [];

	constructor(
		private readonly _documents: DocumentStore,
	) {
		// build edits when document changes
		this._listener.push(
			_documents.onDidChangeContent2((e) => {
				if (e.fullContent) {
					this.invalidateCache(e.document.uri);
					return;
				}
				const info = this._cache.get(e.document.uri);
				if (info) {
					if (e.sequentialEdits && e.sequentialEdits.length > 0) {
						info.edits.push({ edits: e.sequentialEdits, sequential: true });
					} else {
						info.edits.push({ edits: Trees.asEdits(e), sequential: false });
					}
				}
			}),
		);
	}

	public getTreeId(tree: Parser.Tree): number | undefined {
		return this._treeIds.get(tree);
	}

	public getTreeDelta(tree: Parser.Tree): TreeDelta | undefined {
		return this._treeDeltas.get(tree);
	}

	public invalidateCache(uri: string) {
		this._epochs.set(uri, (this._epochs.get(uri) ?? 0) + 1);
		const entry = this._cache.remove<Entry | undefined>(uri);
		entry?.retire();
	}

	private static async getParserInstance() {
		const parser = await getParser();
		return parser;
	}

	async acquireParseTree(
		documentOrUri: TextDocument | string,
	): Promise<ParseTreeLease | undefined> {
		if (this._disposed) return undefined;
		if (typeof documentOrUri === 'string') {
			documentOrUri = await this._documents.retrieve(documentOrUri);
		}
		const entry = await this.getOrCreateEntry(documentOrUri);
		if (!entry) return undefined;

		const release = entry.acquire();
		return {
			tree: entry.tree,
			dispose: release,
		};
	}

	async withParseTree<T>(
		documentOrUri: TextDocument | string,
		callback: (tree: Parser.Tree) => T | Promise<T>,
	): Promise<T | undefined> {
		const lease = await this.acquireParseTree(documentOrUri);
		if (!lease) return undefined;
		try {
			return await callback(lease.tree);
		} finally {
			lease.dispose();
		}
	}

	dispose(): void {
		if (this._disposed) return;
		this._disposed = true;
		for (const listener of this._listener.splice(0)) listener.dispose();
		for (const entry of this._cache.values()) entry.retire();
		this._cache.clear();
		this._parseQueue.clear();
	}

	private async getOrCreateEntry(document: TextDocument): Promise<Entry | undefined> {
		if (this._disposed) return undefined;
		const cached = this._cache.get(document.uri);
		if (cached?.version === document.version) return cached;
		if (cached && cached.version > document.version) return undefined;

		const queued = this._parseQueue.get(document.uri);
		if (queued) {
			await queued;
			return this.getOrCreateEntry(document);
		}

		const epoch = this._epochs.get(document.uri) ?? 0;
		const pending = this.parseAndCache(document, epoch);
		this._parseQueue.set(document.uri, pending);
		try {
			return await pending;
		} finally {
			if (this._parseQueue.get(document.uri) === pending) {
				this._parseQueue.delete(document.uri);
			}
		}
	}

	private async parseAndCache(document: TextDocument, epoch: number): Promise<Entry | undefined> {
		let incrementalBase: Parser.Tree | undefined;
		try {
			const parser = await Trees.getParserInstance();
			if (this._disposed) return undefined;
			if ((this._epochs.get(document.uri) ?? 0) !== epoch) return undefined;

			const current = this._cache.get(document.uri);
			if (current?.version === document.version) return current;
			if (current && current.version > document.version) return undefined;

			const text = document.getText();
			const canParseIncrementally = current
				&& current.edits.length > 0
				&& current.edits.every(batch => batch.sequential || batch.edits.length === 1);
			let tree: Parser.Tree;
			let delta: TreeDelta | undefined;
			if (canParseIncrementally) {
				incrementalBase = current.tree.copy();
				const flatEdits: Parser.Edit[] = [];
				for (const batch of current.edits) {
					for (const edit of batch.edits) {
						incrementalBase.edit(edit);
						flatEdits.push(edit);
					}
				}
				tree = parser.parse(text, incrementalBase);
				delta = computeTreeDelta(
					current.treeId,
					current.tree,
					incrementalBase,
					tree,
					flatEdits,
					document.lineCount,
				);
			} else {
				tree = parser.parse(text);
			}

			const treeId = ++this._nextTreeId;
			this._treeIds.set(tree, treeId);
			if (delta) {
				this._treeDeltas.set(tree, delta);
			}
			const next = new Entry(document.version, tree, [], treeId);
			const replaced = this._cache.setpop(document.uri, next);
			replaced?.value.retire();
			return next;
		} catch (e) {
			const errorObj = e as Error;
			logger.error(
				`Error parsing document: ${document.uri} ${errorObj} ${errorObj.stack || ''}`,
			);
			logger.debug(`Error parsing text: ${document.getText()}`);
			this.invalidateCache(document.uri);
			return undefined;
		} finally {
			incrementalBase?.delete();
		}
	}

	private static asEdits(event: TextDocumentChange2): Parser.Edit[] {
		return event.changes.map((change) => ({
			startPosition: this.asTsPoint(change.range.start),
			oldEndPosition: this.asTsPoint(change.range.end),
			newEndPosition: this.asTsPoint(
				event.document.positionAt(change.rangeOffset + change.text.length),
			),
			startIndex: change.rangeOffset,
			oldEndIndex: change.rangeOffset + change.rangeLength,
			newEndIndex: change.rangeOffset + change.text.length,
		}));
	}

	private static asTsPoint(position: Position): Parser.Point {
		const { line: row, character: column } = position;
		return { row, column };
	}
}
