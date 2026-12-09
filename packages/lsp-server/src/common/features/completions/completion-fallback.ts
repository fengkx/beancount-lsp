import type { Logger } from '@bean-lsp/shared/logger';
import { getParser } from '@bean-lsp/shared/parser';
import type { Position } from 'vscode-languageserver';
import type { TextDocument } from 'vscode-languageserver-textdocument';
import type Parser from 'web-tree-sitter';

export type ReparseContext = {
	placeholderType: string;
	ancestorTypes: ReadonlySet<string>;
};

export type PlaceholderKind = 'account' | 'tag' | 'link' | 'currency' | 'meta';

const LOCAL_WINDOW_THRESHOLD_CHARS = 2048;
const MAX_LOCAL_WINDOW_CHARS = 8192;
const DIRECTIVE_START_LINE_RE =
	/^(?:\d{4}[-/]\d{2}[-/]\d{2}\b|option\b|plugin\b|include\b|pushtag\b|poptag\b|pushmeta\b|popmeta\b|[*#]+[ \t])/;

function findNamedAncestor(node: Parser.SyntaxNode | null, type: string): Parser.SyntaxNode | null {
	let cur: Parser.SyntaxNode | null = node;
	while (cur) {
		if (cur.isNamed() && cur.type === type) return cur;
		cur = cur.parent;
	}
	return null;
}

interface LocalWindowBounds {
	windowStart: number;
	windowEnd: number;
}

/**
 * Uses the existing AST's top-level children to locate the enclosing directive (plus its immediate
 * preceding neighbor for context) in O(log N). Returns `null` if the enclosing node exceeds
 * `MAX_LOCAL_WINDOW_CHARS` (e.g. a huge ERROR recovery block).
 */
function findAstWindowBounds(
	root: Parser.SyntaxNode,
	start: number,
	end: number,
): LocalWindowBounds | null {
	let container = root;

	while (true) {
		const childCount = container.childCount;
		if (childCount === 0) return null;

		// Binary search for the first child with endIndex >= start
		let lo = 0;
		let hi = childCount;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			const child = container.child(mid);
			if (!child || child.endIndex < start) {
				lo = mid + 1;
			} else {
				hi = mid;
			}
		}

		// Descend into Org/Markdown `section` containers so large headed sections still
		// isolate just the enclosing directive in O(log N).
		const enclosing = lo < childCount ? container.child(lo) : null;
		if (
			enclosing
			&& enclosing.type === 'section'
			&& enclosing.startIndex <= start
			&& enclosing.endIndex >= end
		) {
			container = enclosing;
			continue;
		}

		const firstIdx = Math.max(0, Math.min(lo, childCount - 1) - 1);
		let lastIdx = Math.min(childCount - 1, lo);
		while (lastIdx + 1 < childCount) {
			const nextChild = container.child(lastIdx + 1);
			if (!nextChild || nextChild.startIndex > end) break;
			lastIdx++;
		}

		const startNode = container.child(firstIdx);
		const endNode = container.child(lastIdx);
		if (!startNode || !endNode) return null;

		const windowStart = Math.min(startNode.startIndex, start);
		const windowEnd = Math.max(endNode.endIndex, end);
		return windowEnd - windowStart <= MAX_LOCAL_WINDOW_CHARS ? { windowStart, windowEnd } : null;
	}
}

/**
 * Fallback line-based directive boundary scan when no AST is available or the enclosing AST node
 * is too large (e.g. an unclosed-quote ERROR block).
 */
function findLineScanWindowBounds(
	fullText: string,
	start: number,
	end: number,
): LocalWindowBounds | null {
	let windowStart = start;
	let cursor = start;
	for (let linesBack = 0; cursor > 0 && linesBack < 64; linesBack++) {
		const prevNewline = fullText.lastIndexOf('\n', cursor - 1);
		const lineStart = prevNewline + 1;
		const lineEnd = fullText.indexOf('\n', lineStart);
		const lineSlice = fullText.slice(lineStart, lineEnd === -1 ? fullText.length : lineEnd);
		windowStart = lineStart;
		if (DIRECTIVE_START_LINE_RE.test(lineSlice) && start - lineStart > 0) {
			break;
		}
		if (prevNewline === -1) break;
		cursor = prevNewline;
	}

	let windowEnd = end;
	let fwd = end;
	for (let linesForward = 0; fwd < fullText.length && linesForward < 32; linesForward++) {
		const nextNewline = fullText.indexOf('\n', fwd);
		if (nextNewline === -1) {
			windowEnd = fullText.length;
			break;
		}
		windowEnd = nextNewline + 1;
		const nextLineEnd = fullText.indexOf('\n', windowEnd);
		const nextLine = fullText.slice(windowEnd, nextLineEnd === -1 ? fullText.length : nextLineEnd);
		if (DIRECTIVE_START_LINE_RE.test(nextLine)) {
			break;
		}
		fwd = windowEnd;
	}

	return windowEnd - windowStart <= MAX_LOCAL_WINDOW_CHARS ? { windowStart, windowEnd } : null;
}

/**
 * Extracts a small, syntactically self-contained top-level window around `[start, end]`.
 * Beancount directives are top-level blocks, so reparsing only the enclosing directive
 * (plus its immediate predecessor) avoids copying and reparsing megabytes of unchanged ledger text.
 */
function findLocalWindowBounds(
	fullText: string,
	start: number,
	end: number,
	sourceTree?: Parser.Tree,
): LocalWindowBounds | null {
	if (fullText.length <= LOCAL_WINDOW_THRESHOLD_CHARS) {
		return null;
	}
	if (sourceTree?.rootNode && typeof sourceTree.rootNode.child === 'function') {
		const astWindow = findAstWindowBounds(sourceTree.rootNode, start, end);
		if (astWindow) return astWindow;
	}
	return findLineScanWindowBounds(fullText, start, end);
}

function computeTokenRange(fullText: string, offset: number, kind: PlaceholderKind): { start: number; end: number } {
	let start = offset;
	let end = offset;

	const isWhitespace = (ch: string) => /\s/.test(ch);
	const stopChars = new Set(['#', '^', '@', '"', "'", '(', ')', '[', ']', '{', '}', ',', ';']);
	const isStopChar = (ch: string) => stopChars.has(ch) || isWhitespace(ch);

	const isAccountChar = (ch: string) => (/[A-Za-z0-9]/.test(ch) || [':', '_', '-', '/', '.'].includes(ch));
	const isTagLinkChar = (ch: string) => (/[A-Za-z0-9]/.test(ch) || ch === '_' || ch === '-');
	const isCurrencyChar = (ch: string) => /[A-Za-z]/.test(ch);
	const isMetaKeyChar = (ch: string) => (/[A-Za-z0-9]/.test(ch) || ch === '_' || ch === '-');

	const isTokenChar = (ch: string) => {
		switch (kind) {
			case 'tag':
			case 'link':
				return isTagLinkChar(ch);
			case 'currency':
				return isCurrencyChar(ch);
			case 'meta':
				return isMetaKeyChar(ch);
			default:
				return isAccountChar(ch);
		}
	};

	while (start > 0) {
		const ch = fullText.charAt(start - 1);
		if (isStopChar(ch)) break;
		if ((kind === 'tag' || kind === 'link') && (ch === '#' || ch === '^')) break;
		if (!isTokenChar(ch)) break;
		start--;
	}

	while (end < fullText.length) {
		const ch = fullText.charAt(end);
		if (isStopChar(ch)) break;
		if (kind === 'meta' && (ch === ':' || ch === '"')) break;
		if (!isTokenChar(ch)) break;
		end++;
	}

	return { start, end };
}

function normalizePlaceholder(fullText: string, start: number, placeholder: string): string {
	let text = placeholder;
	if (start > 0) {
		const prev = fullText.charAt(start - 1);
		if ((prev === '#' || prev === '^') && text.startsWith(prev)) {
			text = text.slice(1);
		}
	}
	if (text.startsWith(' ') && start > 0 && /\s/.test(fullText.charAt(start - 1))) {
		text = text.slice(1);
	}
	return text;
}

function advancePoint(point: Parser.Point, text: string): Parser.Point {
	let row = point.row;
	let column = point.column;
	for (const char of text) {
		if (char === '\n') {
			row++;
			column = 0;
		} else {
			column++;
		}
	}
	return { row, column };
}

export async function reparseWithPlaceholder(
	logger: Pick<Logger, 'debug'>,
	document: TextDocument,
	position: Position,
	placeholder: string,
	kind: PlaceholderKind,
	ancestorTypes?: string[],
	sourceTree?: Parser.Tree,
): Promise<ReparseContext | null> {
	let vt: Parser.Tree | null = null;
	let editedSourceTree: Parser.Tree | null = null;
	try {
		const fullText = document.getText();
		const offset = document.offsetAt(position);
		const { start, end } = computeTokenRange(fullText, offset, kind);
		const normalized = normalizePlaceholder(fullText, start, placeholder);
		const parser = await getParser();

		const localWindow = findLocalWindowBounds(fullText, start, end, sourceTree);
		let phStart: number;
		let phEnd: number;

		if (localWindow) {
			const { windowStart, windowEnd } = localWindow;
			const virtualSlice = fullText.slice(windowStart, start)
				+ normalized
				+ fullText.slice(end, windowEnd);
			phStart = start - windowStart;
			phEnd = phStart + normalized.length;
			vt = parser.parse(virtualSlice);
		} else {
			const virtualText = fullText.slice(0, start) + normalized + fullText.slice(end);
			phStart = start;
			phEnd = start + normalized.length;
			if (sourceTree) {
				const startPosition = document.positionAt(start);
				const endPosition = document.positionAt(end);
				editedSourceTree = sourceTree.copy();
				editedSourceTree.edit({
					startIndex: start,
					oldEndIndex: end,
					newEndIndex: start + normalized.length,
					startPosition: { row: startPosition.line, column: startPosition.character },
					oldEndPosition: { row: endPosition.line, column: endPosition.character },
					newEndPosition: advancePoint(
						{ row: startPosition.line, column: startPosition.character },
						normalized,
					),
				});
				vt = parser.parse(virtualText, editedSourceTree);
			} else {
				vt = parser.parse(virtualText);
			}
		}

		const phNode = vt.rootNode.descendantForIndex(phStart, phEnd);
		if (!phNode) return null;
		const hasError = vt.rootNode.hasError();
		if (hasError && phNode.id === vt.rootNode.id) return null;

		if (hasError) {
			let cur: Parser.SyntaxNode | null = phNode;
			while (cur) {
				if (cur.type === 'ERROR') return null;
				if (typeof cur.isMissing === 'function' && cur.isMissing()) return null;
				cur = cur.parent;
			}
		}

		const ancestors = new Set<string>();
		if (ancestorTypes && ancestorTypes.length > 0) {
			for (const type of ancestorTypes) {
				const ancestor = findNamedAncestor(phNode, type);
				if (!ancestor) return null;
				ancestors.add(type);
			}
		} else {
			let cur: Parser.SyntaxNode | null = phNode;
			while (cur) {
				if (cur.isNamed() && cur.type) ancestors.add(cur.type);
				cur = cur.parent;
			}
		}

		return { placeholderType: phNode.type, ancestorTypes: ancestors };
	} catch (e) {
		logger.debug(`Placeholder reparse failed: ${e}`);
		return null;
	} finally {
		if (editedSourceTree) {
			try {
				editedSourceTree.delete();
			} catch {
				// ignore
			}
		}
		if (vt) {
			try {
				vt.delete();
			} catch {
				// ignore
			}
		}
	}
}
