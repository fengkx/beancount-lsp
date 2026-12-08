import type Parser from 'web-tree-sitter';

type NodesByType = ReadonlyMap<string, readonly Parser.SyntaxNode[]>;

const nodesByTree = new WeakMap<Parser.Tree, NodesByType>();
const emptyNodes: readonly Parser.SyntaxNode[] = [];

function buildNodesByType(tree: Parser.Tree): NodesByType {
	const nodesByType = new Map<string, Parser.SyntaxNode[]>();
	function add(node: Parser.SyntaxNode) {
		const nodes = nodesByType.get(node.type);
		if (nodes) nodes.push(node);
		else nodesByType.set(node.type, [node]);

		// Complete directives are direct children of the file. Tree-sitter queries
		// can also find recovered directives nested below ERROR nodes, so only walk
		// that exceptional path.
		if (node.type === 'ERROR') {
			for (const child of node.namedChildren) add(child);
		}
	}

	for (const node of tree.rootNode.namedChildren) add(node);
	return nodesByType;
}

export function getRecoverableTopLevelNodes(
	tree: Parser.Tree,
	type: string,
): readonly Parser.SyntaxNode[] {
	let nodesByType = nodesByTree.get(tree);
	if (!nodesByType) {
		nodesByType = buildNodesByType(tree);
		nodesByTree.set(tree, nodesByType);
	}
	return nodesByType.get(type) ?? emptyNodes;
}

/**
 * Returns the inclusive 0-based last line occupied by `node`.
 *
 * Tree-sitter uses half-open `[startPosition, endPosition)` spans, and top-level
 * directives typically include their trailing `\n`, placing `endPosition` at column 0
 * of the following line.
 *
 * @example
 * // 1. Trailing newline included (rows 0..2 belong to the first transaction):
 * //   row 0: 2024-01-02 * "Lunch"\n
 * //   row 1:   Expenses:Food 10 USD\n
 * //   row 2:   Assets:Cash\n
 * //   row 3: 2024-01-03 * "Coffee"\n
 * //   start = { row: 0, column: 0 }, end = { row: 3, column: 0 } -> returns 2
 * //   (avoids overlapping the next directive starting on row 3).
 * //
 * // 2. No trailing newline (e.g. EOF or inline node):
 * //   row 0: 2024-01-01 open Assets:Cash
 * //   start = { row: 0, column: 0 }, end = { row: 0, column: 27 } -> returns 0.
 * //
 * // 3. Zero-width node at line start (e.g. a `MISSING` recovery node):
 * //   start = { row: 2, column: 0 }, end = { row: 2, column: 0 } -> returns 2
 * //   (`end.row > start.row` prevents erroneously returning 1).
 */
export function getNodeInclusiveEndRow(node: Parser.SyntaxNode): number {
	const end = node.endPosition;
	return end.column === 0 && end.row > node.startPosition.row ? end.row - 1 : end.row;
}

/**
 * Returns top-level named children of `root` whose inclusive row span overlaps `[startRow, endRow]`.
 * Uses binary search over `root.namedChild(i)` in O(log N + K).
 */
export function getTopLevelNamedNodesInRowRange(
	root: Parser.SyntaxNode,
	startRow: number,
	endRow: number,
): Parser.SyntaxNode[] {
	const count = root.namedChildCount;
	if (count === 0 || startRow > endRow) return [];

	let lo = 0;
	let hi = count;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		const node = root.namedChild(mid)!;
		if (getNodeInclusiveEndRow(node) < startRow) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}

	const overlapping: Parser.SyntaxNode[] = [];
	for (let i = lo; i < count; i++) {
		const node = root.namedChild(i)!;
		if (node.startPosition.row > endRow) break;
		overlapping.push(node);
	}
	return overlapping;
}

/**
 * Expands an inclusive row interval `[startRow, endRow]` so that no direct child of `root`
 * straddles either boundary. Uses binary search over `root.child(i)` in O(log N).
 */
export function expandRowRangeToTopLevelBounds(
	root: Parser.SyntaxNode,
	startRow: number,
	endRow: number,
): { startRow: number; endRow: number } {
	const childCount = root.childCount;
	if (childCount === 0) return { startRow, endRow };

	let expandedStart = startRow;
	let expandedEnd = endRow;

	// Find first child whose inclusive end row >= expandedStart
	let lo = 0;
	let hi = childCount;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		const child = root.child(mid);
		if (!child || getNodeInclusiveEndRow(child) < expandedStart) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}

	if (lo < childCount) {
		const first = root.child(lo);
		if (first && first.startPosition.row <= expandedEnd) {
			expandedStart = Math.min(expandedStart, first.startPosition.row);
			expandedEnd = Math.max(expandedEnd, getNodeInclusiveEndRow(first));
		}
	}

	// Find last child whose start row <= expandedEnd
	let rlo = 0;
	let rhi = childCount;
	while (rlo < rhi) {
		const mid = (rlo + rhi) >>> 1;
		const child = root.child(mid);
		if (!child || child.startPosition.row <= expandedEnd) {
			rlo = mid + 1;
		} else {
			rhi = mid;
		}
	}

	const lastIdx = rlo - 1;
	if (lastIdx >= 0) {
		const last = root.child(lastIdx);
		if (last && getNodeInclusiveEndRow(last) >= expandedStart) {
			expandedStart = Math.min(expandedStart, last.startPosition.row);
			expandedEnd = Math.max(expandedEnd, getNodeInclusiveEndRow(last));
		}
	}

	return { startRow: expandedStart, endRow: expandedEnd };
}
