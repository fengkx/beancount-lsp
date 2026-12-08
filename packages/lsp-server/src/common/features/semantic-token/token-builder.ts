import { TOKEN_TYPES, TokenTypes, tokenTypeToIndex } from '@bean-lsp/shared';
import { SemanticTokens, SemanticTokensBuilder } from 'vscode-languageserver';
import type * as Parser from 'web-tree-sitter';

const TOKEN_TYPE_INDEX_MAP = new Map<string, number>(
	TOKEN_TYPES.map((type, idx) => [type, idx]),
);

const STRING_TYPE_INDEX = TOKEN_TYPE_INDEX_MAP.get('string') ?? tokenTypeToIndex('string');

export function fastTokenTypeToIndex(tokenType: TokenTypes): number {
	return TOKEN_TYPE_INDEX_MAP.get(tokenType) ?? tokenTypeToIndex(tokenType);
}

export class TokenBuilder {
	builder: SemanticTokensBuilder;
	lastToken: { row: number; column: number } = { row: 0, column: 0 };
	absTokens: Array<{
		row: number;
		column: number;
		length: number;
		tokenType: TokenTypes;
		tokenModifiers: number;
		dropped?: boolean;
	}> = [];
	constructor() {
		this.builder = new SemanticTokensBuilder();
	}

	push(row: number, column: number, length: number, tokenType: TokenTypes, tokenModifiers = 0) {
		this.absTokens.push({ row, column, length, tokenType, tokenModifiers });
	}

	buildSingleCaptureTokens(matches: Parser.QueryMatch[], tokenType: TokenTypes, tokenModifiers = 0) {
		for (const m of matches) {
			const node = m.captures[0]?.node;
			if (!node) {
				continue;
			}
			const line = node.startPosition.row;
			const startChar = node.startPosition.column;
			const length = node.endIndex - node.startIndex;

			this.push(line, startChar, length, tokenType, tokenModifiers);
		}
	}

	build(): SemanticTokens {
		const tokens = this.absTokens;
		tokens.sort((a, b) => {
			if (a.row !== b.row) {
				return a.row - b.row;
			}
			if (a.column !== b.column) {
				return a.column - b.column;
			}
			if (a.length === b.length) {
				if (a.tokenType === 'string') {
					a.dropped = true;
				}
				if (b.tokenType === 'string') {
					a.dropped = true;
				}
			}
			return a.length - b.length;
		});

		const data: number[] = [];
		let prevLine = 0;
		let prevChar = 0;
		for (let i = 0; i < tokens.length; i++) {
			const token = tokens[i]!;
			if (token.dropped) continue;
			const deltaLine = token.row - prevLine;
			const deltaStart = deltaLine === 0 ? token.column - prevChar : token.column;
			data.push(
				deltaLine,
				deltaStart,
				token.length,
				fastTokenTypeToIndex(token.tokenType),
				token.tokenModifiers,
			);
			prevLine = token.row;
			prevChar = token.column;
			this.lastToken = { row: token.row, column: token.column };
		}
		return { data };
	}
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
 * Sort and deduplicate absolute semantic tokens using the exact same rules as TokenBuilder,
 * returning flat 5-tuples `[row, col, len, typeIdx, modifiers]`.
 */
export function sortAndPackAbsTokens(tokens: CompactAbsToken[]): number[] {
	tokens.sort((a, b) => {
		if (a.row !== b.row) return a.row - b.row;
		if (a.column !== b.column) return a.column - b.column;
		if (a.length === b.length) {
			if (a.typeIdx === STRING_TYPE_INDEX) a.dropped = true;
			if (b.typeIdx === STRING_TYPE_INDEX) a.dropped = true;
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
	for (let i = 0; i < len; i += 5) {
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
