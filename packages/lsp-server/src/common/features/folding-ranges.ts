import { Logger } from '@bean-lsp/shared';
import { LANGUAGE_ID } from '@bean-lsp/shared/constraint/language';
import {
	ClientCapabilities,
	Connection,
	FoldingRange,
	FoldingRangeParams,
	FoldingRangeRequest,
	ServerCapabilities,
} from 'vscode-languageserver';
import type Parser from 'web-tree-sitter';
import { DocumentStore } from '../document-store';
import { TreeDelta, Trees } from '../trees';
import { getInclusiveEndRow, getNodeInclusiveEndRow, getTopLevelNamedNodesInRowRange } from '../utils/top-level-nodes';
import { Feature } from './types';

const logger = new Logger('FoldingRangeFeature');

// Exact directive node types from queries/folding.scm
const FOLDING_NODE_TYPES = new Set<string>([
	'transaction',
	'balance',
	'open',
	'close',
	'pad',
	'document',
	'note',
	'event',
	'price',
	'commodity',
	'query',
	'custom',
]);

function collectFoldingFromNode(node: Parser.SyntaxNode, out: FoldingRange[]): void {
	if (FOLDING_NODE_TYPES.has(node.type)) {
		out.push(
			FoldingRange.create(
				node.startPosition.row,
				node.endPosition.row,
				node.startPosition.column,
				node.endPosition.column,
			),
		);
		return;
	}
	if (node.type === 'section' || node.type === 'ERROR') {
		for (let i = 0; i < node.namedChildCount; i++) {
			const child = node.namedChild(i);
			if (child) collectFoldingFromNode(child, out);
		}
	}
}

interface CachedFoldingState {
	treeId: number;
	ranges: FoldingRange[];
}

export class FoldingRangeFeature implements Feature {
	private readonly treeCache = new WeakMap<Parser.Tree, FoldingRange[]>();
	private readonly uriCache = new Map<string, CachedFoldingState>();

	private readonly useDynamicRegistration: boolean;

	constructor(
		private readonly _documents: DocumentStore,
		private readonly _trees: Trees,
		clientCapabilities?: ClientCapabilities,
	) {
		this.useDynamicRegistration = clientCapabilities?.textDocument?.foldingRange?.dynamicRegistration === true;
	}

	getCapabilities(): ServerCapabilities {
		if (this.useDynamicRegistration) return {};
		return { foldingRangeProvider: true };
	}

	registerDynamically(connection: Connection) {
		return connection.client.register(FoldingRangeRequest.type, {
			documentSelector: [{ language: LANGUAGE_ID }],
		});
	}

	register(connection: Connection) {
		connection.onFoldingRanges(this.provideFoldingRanges.bind(this));
		this._documents.onDidClose(e => {
			this.uriCache.delete(e.document.uri);
		});
		return this.useDynamicRegistration ? this.registerDynamically(connection) : undefined;
	}

	private computeFullRanges(tree: Parser.Tree): FoldingRange[] {
		const result: FoldingRange[] = [];
		const root = tree.rootNode;
		const count = root.namedChildCount;
		for (let i = 0; i < count; i++) {
			const child = root.namedChild(i);
			if (child) collectFoldingFromNode(child, result);
		}
		return result;
	}

	private computeRangesIncremental(
		tree: Parser.Tree,
		prevRanges: FoldingRange[],
		delta: TreeDelta,
	): FoldingRange[] {
		const result: FoldingRange[] = [];

		// 1. Keep prefix ranges strictly before dirtyOldStartRow
		let suffixStart = prevRanges.length;
		for (let i = 0; i < prevRanges.length; i++) {
			const r = prevRanges[i]!;
			if (getInclusiveEndRow(r.startLine, r.endLine, r.endCharacter) < delta.dirtyOldStartRow) {
				result.push(r);
			} else if (r.startLine > delta.dirtyOldEndRow) {
				suffixStart = i;
				break;
			}
		}

		// 2. Collect dirty ranges from newTree using shared binary search over top-level children
		for (
			const node of getTopLevelNamedNodesInRowRange(tree.rootNode, delta.dirtyNewStartRow, delta.dirtyNewEndRow)
		) {
			if (
				node.startPosition.row >= delta.dirtyNewStartRow && getNodeInclusiveEndRow(node) <= delta.dirtyNewEndRow
			) {
				collectFoldingFromNode(node, result);
			}
		}

		// 3. Append shifted suffix ranges strictly after dirtyOldEndRow
		for (let i = suffixStart; i < prevRanges.length; i++) {
			const r = prevRanges[i]!;
			result.push(
				delta.lineDelta === 0
					? r
					: FoldingRange.create(
						r.startLine + delta.lineDelta,
						r.endLine + delta.lineDelta,
						r.startCharacter,
						r.endCharacter,
					),
			);
		}

		return result;
	}

	provideFoldingRanges = async (params: FoldingRangeParams): Promise<FoldingRange[]> => {
		const document = await this._documents.retrieve(params.textDocument.uri);
		return await this._trees.withParseTree(document, tree => {
			const cached = this.treeCache.get(tree);
			if (cached) return cached;

			try {
				const treeId = this._trees.getTreeId?.(tree);
				const prev = treeId !== undefined ? this.uriCache.get(document.uri) : undefined;
				const delta = this._trees.getTreeDelta?.(tree);
				const result = prev && delta && delta.previousTreeId === prev.treeId
					? this.computeRangesIncremental(tree, prev.ranges, delta)
					: this.computeFullRanges(tree);
				this.treeCache.set(tree, result);
				if (treeId !== undefined) {
					this.uriCache.set(document.uri, { treeId, ranges: result });
				}
				return result;
			} catch (e) {
				logger.error('Error getting folding ranges', e);
				return [];
			}
		}) ?? [];
	};
}
