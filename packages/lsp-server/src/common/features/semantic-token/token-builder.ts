import { TOKEN_TYPES, TokenTypes, tokenTypeToIndex } from '@bean-lsp/shared';
import { SemanticTokens } from 'vscode-languageserver';
import type * as Parser from 'web-tree-sitter';

/** Each LSP semantic token occupies 5 integers: [line/deltaLine, col/deltaStart, length, type, modifiers]. */
export const TOKEN_STRIDE = 5;

const TOKEN_TYPE_INDEX_MAP = new Map<string, number>(
	TOKEN_TYPES.map((type, idx) => [type, idx]),
);

const STRING_TYPE_INDEX = TOKEN_TYPE_INDEX_MAP.get('string') ?? tokenTypeToIndex('string');

export function fastTokenTypeToIndex(tokenType: TokenTypes): number {
	return TOKEN_TYPE_INDEX_MAP.get(tokenType) ?? tokenTypeToIndex(tokenType);
}

export interface CompactAbsToken {
	row: number;
	column: number;
	length: number;
	typeIdx: number;
	modifiers: number;
	dropped?: boolean;
}

/**
 * Sort and deduplicate absolute semantic tokens (dropping `'string'` tokens that overlap
 * an exact same-range token of a more specific type), returning flat 5-tuples
 * `[row, col, len, typeIdx, modifiers]`.
 */
export function sortAndPackAbsTokens(tokens: CompactAbsToken[]): number[] {
	tokens.sort((a, b) => {
		if (a.row !== b.row) return a.row - b.row;
		if (a.column !== b.column) return a.column - b.column;
		if (a.length === b.length) {
			if (a.typeIdx === STRING_TYPE_INDEX) a.dropped = true;
			if (b.typeIdx === STRING_TYPE_INDEX) b.dropped = true;
		}
		return a.length - b.length;
	});

	const packed: number[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i]!;
		if (t.dropped) continue;
		packed.push(t.row, t.column, t.length, t.typeIdx, t.modifiers);
	}
	return packed;
}

/**
 * Delta-encode flat absolute 5-tuples `[row, col, len, typeIdx, modifiers]` into LSP SemanticTokens data.
 */
export function encodePackedAbsTokens(
	packedAbs: readonly number[],
	startPrevLine = 0,
	startPrevChar = 0,
): number[] {
	const len = packedAbs.length;
	const data = new Array<number>(len);
	let prevLine = startPrevLine;
	let prevChar = startPrevChar;
	for (let i = 0; i < len; i += TOKEN_STRIDE) {
		const row = packedAbs[i]!;
		const col = packedAbs[i + 1]!;
		const deltaLine = row - prevLine;
		data[i] = deltaLine;
		data[i + 1] = deltaLine === 0 ? col - prevChar : col;
		data[i + 2] = packedAbs[i + 2]!;
		data[i + 3] = packedAbs[i + 3]!;
		data[i + 4] = packedAbs[i + 4]!;
		prevLine = row;
		prevChar = col;
	}
	return data;
}

export class TokenBuilder {
	private readonly absTokens: CompactAbsToken[] = [];

	push(row: number, column: number, length: number, tokenType: TokenTypes, tokenModifiers = 0) {
		this.absTokens.push({
			row,
			column,
			length,
			typeIdx: fastTokenTypeToIndex(tokenType),
			modifiers: tokenModifiers,
		});
	}

	buildSingleCaptureTokens(matches: Parser.QueryMatch[], tokenType: TokenTypes, tokenModifiers = 0) {
		for (const m of matches) {
			const node = m.captures[0]?.node;
			if (!node) continue;
			this.push(
				node.startPosition.row,
				node.startPosition.column,
				node.endIndex - node.startIndex,
				tokenType,
				tokenModifiers,
			);
		}
	}

	build(): SemanticTokens {
		const packed = sortAndPackAbsTokens(this.absTokens);
		return { data: encodePackedAbsTokens(packed) };
	}
}
