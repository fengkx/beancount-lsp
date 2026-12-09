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
}

/**
 * Sort and deduplicate absolute semantic tokens, returning flat 5-tuples
 * `[row, col, len, typeIdx, modifiers]`.
 *
 * When multiple captures cover the exact same `(row, column, length)` span:
 * - Prefer a more specific token type over generic `'string'`
 * - Merge modifier bitmasks when tokens share the winning type (e.g. `account` + `account.definition`)
 */
export function sortAndPackAbsTokens(tokens: CompactAbsToken[]): number[] {
	tokens.sort((a, b) => {
		if (a.row !== b.row) return a.row - b.row;
		if (a.column !== b.column) return a.column - b.column;
		return a.length - b.length;
	});

	const packed: number[] = [];
	let i = 0;
	while (i < tokens.length) {
		const first = tokens[i]!;
		let winnerType = first.typeIdx;
		let winnerMods = first.modifiers;
		let j = i + 1;
		while (
			j < tokens.length
			&& tokens[j]!.row === first.row
			&& tokens[j]!.column === first.column
			&& tokens[j]!.length === first.length
		) {
			const next = tokens[j]!;
			if (winnerType === STRING_TYPE_INDEX && next.typeIdx !== STRING_TYPE_INDEX) {
				winnerType = next.typeIdx;
				winnerMods = next.modifiers;
			} else if (next.typeIdx === winnerType) {
				winnerMods |= next.modifiers;
			}
			j++;
		}
		packed.push(first.row, first.column, first.length, winnerType, winnerMods);
		i = j;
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
