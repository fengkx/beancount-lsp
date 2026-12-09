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

		// Directives can be nested inside `section` (Org-mode/Markdown headings, which may nest)
		// or recovered beneath `ERROR` nodes, so recurse into both containers.
		if (node.type === 'section' || node.type === 'ERROR') {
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
 * Converts a half-open `[start, end)` span into an inclusive 0-based end row.
 *
 * Tree-sitter (and FoldingRange derived from it) often include a trailing `\n`,
 * placing the exclusive end at column 0 of the following line.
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
 * //   (`endRow > startRow` prevents erroneously returning 1).
 */
export function getInclusiveEndRow(startRow: number, endRow: number, endColumn: number | undefined): number {
	return endColumn === 0 && endRow > startRow ? endRow - 1 : endRow;
}

/**
 * Returns the inclusive 0-based last line occupied by `node`.
 */
export function getNodeInclusiveEndRow(node: Parser.SyntaxNode): number {
	return getInclusiveEndRow(node.startPosition.row, node.endPosition.row, node.endPosition.column);
}

function collectNamedNodesInRowRange(
	container: Parser.SyntaxNode,
	startRow: number,
	endRow: number,
	out: Parser.SyntaxNode[],
): void {
	const count = container.namedChildCount;
	if (count === 0 || startRow > endRow) return;

	let lo = 0;
	let hi = count;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		const node = container.namedChild(mid)!;
		if (getNodeInclusiveEndRow(node) < startRow) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}

	for (let i = lo; i < count; i++) {
		const node = container.namedChild(i)!;
		if (node.startPosition.row > endRow) break;
		if (node.type === 'section') {
			collectNamedNodesInRowRange(node, startRow, endRow, out);
		} else {
			out.push(node);
		}
	}
}

/**
 * Returns top-level named children of `root` (descending transparently into Org/Markdown
 * `section` containers) whose inclusive row span overlaps `[startRow, endRow]`.
 * Uses binary search over `namedChild(i)` in O(log N + K).
 */
export function getTopLevelNamedNodesInRowRange(
	root: Parser.SyntaxNode,
	startRow: number,
	endRow: number,
): Parser.SyntaxNode[] {
	const overlapping: Parser.SyntaxNode[] = [];
	collectNamedNodesInRowRange(root, startRow, endRow, overlapping);
	return overlapping;
}

/**
 * Expands an inclusive row interval `[startRow, endRow]` so that no directive child of `root`
 * (descending transparently into Org/Markdown `section` containers) straddles either boundary.
 * Uses binary search over `child(i)` in O(log N).
 */
export function expandRowRangeToTopLevelBounds(
	root: Parser.SyntaxNode,
	startRow: number,
	endRow: number,
): { startRow: number; endRow: number } {
	const childCount = root.childCount;
	if (childCount === 0 || startRow > endRow) return { startRow, endRow };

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
			if (first.type === 'section') {
				const inner = expandRowRangeToTopLevelBounds(
					first,
					expandedStart,
					Math.min(expandedEnd, getNodeInclusiveEndRow(first)),
				);
				expandedStart = Math.min(expandedStart, inner.startRow);
				expandedEnd = Math.max(expandedEnd, inner.endRow);
			} else {
				expandedStart = Math.min(expandedStart, first.startPosition.row);
				expandedEnd = Math.max(expandedEnd, getNodeInclusiveEndRow(first));
			}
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
			if (last.type === 'section') {
				const inner = expandRowRangeToTopLevelBounds(
					last,
					Math.max(expandedStart, last.startPosition.row),
					expandedEnd,
				);
				expandedStart = Math.min(expandedStart, inner.startRow);
				expandedEnd = Math.max(expandedEnd, inner.endRow);
			} else {
				expandedStart = Math.min(expandedStart, last.startPosition.row);
				expandedEnd = Math.max(expandedEnd, getNodeInclusiveEndRow(last));
			}
		}
	}

	return { startRow: expandedStart, endRow: expandedEnd };
}
