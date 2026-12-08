import { Logger } from '@bean-lsp/shared';
import {
	Connection,
	FoldingRange,
	FoldingRangeParams,
	FoldingRangeRegistrationOptions,
	FoldingRangeRequest,
} from 'vscode-languageserver';
import type Parser from 'web-tree-sitter';
import { DocumentStore } from '../document-store';
import { Trees } from '../trees';
import { getNodeInclusiveEndRow, getTopLevelNamedNodesInRowRange } from '../utils/top-level-nodes';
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

function rangeEndRowInclusive(r: FoldingRange): number {
	return (r.endCharacter === 0 && r.endLine > r.startLine) ? r.endLine - 1 : r.endLine;
}

function collectFoldingFromNode(node: Parser.SyntaxNode, out: FoldingRange[]): void {
	if (FOLDING_NODE_TYPES.has(node.type)) {
		out.push(
			FoldingRange.create(
				node.startPosition.row,
				node.endPosition.row,
				node.startPosition.column,
				node.endPosition.column,
				'folding',
			),
		);
		return;
	}
	if (node.type === 'ERROR') {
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

	constructor(private readonly _documents: DocumentStore, private readonly _trees: Trees) {
	}

	register(connection: Connection): void {
		const registerOptions: FoldingRangeRegistrationOptions = {
			documentSelector: [{ language: 'beancount' }],
		};
		connection.client.register(FoldingRangeRequest.type, registerOptions);
		connection.onFoldingRanges(this.provideFoldingRanges.bind(this));
		this._documents.onDidClose(e => {
			this.uriCache.delete(e.document.uri);
		});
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
		dirtyOldStartRow: number,
		dirtyOldEndRow: number,
		dirtyNewStartRow: number,
		dirtyNewEndRow: number,
		lineDelta: number,
	): FoldingRange[] {
		const result: FoldingRange[] = [];

		// 1. Keep prefix ranges strictly before dirtyOldStartRow
		let suffixStart = prevRanges.length;
		for (let i = 0; i < prevRanges.length; i++) {
			const r = prevRanges[i]!;
			if (rangeEndRowInclusive(r) < dirtyOldStartRow) {
				result.push(r);
			} else if (r.startLine > dirtyOldEndRow) {
				suffixStart = i;
				break;
			}
		}

		// 2. Collect dirty ranges from newTree using shared binary search over top-level children
		const dirtyNodes = getTopLevelNamedNodesInRowRange(tree.rootNode, dirtyNewStartRow, dirtyNewEndRow);
		for (let i = 0; i < dirtyNodes.length; i++) {
			const node = dirtyNodes[i]!;
			if (node.startPosition.row >= dirtyNewStartRow && getNodeInclusiveEndRow(node) <= dirtyNewEndRow) {
				collectFoldingFromNode(node, result);
			}
		}

		// 3. Append shifted suffix ranges strictly after dirtyOldEndRow
		if (suffixStart < prevRanges.length) {
			if (lineDelta === 0) {
				for (let i = suffixStart; i < prevRanges.length; i++) {
					result.push(prevRanges[i]!);
				}
			} else {
				for (let i = suffixStart; i < prevRanges.length; i++) {
					const r = prevRanges[i]!;
					result.push(
						FoldingRange.create(
							r.startLine + lineDelta,
							r.endLine + lineDelta,
							r.startCharacter,
							r.endCharacter,
							r.kind,
						),
					);
				}
			}
		}

		return result;
	}

	provideFoldingRanges = async (params: FoldingRangeParams): Promise<FoldingRange[]> => {
		const document = await this._documents.retrieve(params.textDocument.uri);
		return await this._trees.withParseTree(document, tree => {
			const cached = this.treeCache.get(tree);
			if (cached) return cached;

			try {
				const treeId = typeof this._trees.getTreeId === 'function' ? (this._trees.getTreeId(tree) ?? 0) : 0;
				const prev = treeId > 0 ? this.uriCache.get(document.uri) : undefined;
				const delta = typeof this._trees.getTreeDelta === 'function' ? this._trees.getTreeDelta(tree) : undefined;
				let result: FoldingRange[];
				if (prev && delta && delta.previousTreeId === prev.treeId) {
					result = this.computeRangesIncremental(
						tree,
						prev.ranges,
						delta.dirtyOldStartRow,
						delta.dirtyOldEndRow,
						delta.dirtyNewStartRow,
						delta.dirtyNewEndRow,
						delta.lineDelta,
					);
				} else {
					result = this.computeFullRanges(tree);
				}
				this.treeCache.set(tree, result);
				if (treeId > 0) {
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
