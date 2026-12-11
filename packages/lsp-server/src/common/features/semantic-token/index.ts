import { TOKEN_MODIFIERS, TOKEN_TYPES, TokenTypes } from '@bean-lsp/shared';
import { LANGUAGE_ID } from '@bean-lsp/shared/constraint/language';
import {
	ClientCapabilities,
	Connection,
	SemanticTokens,
	SemanticTokensDelta,
	SemanticTokensDeltaParams,
	SemanticTokensEdit,
	SemanticTokensOptions,
	SemanticTokensParams,
	SemanticTokensRangeParams,
	SemanticTokensRegistrationType,
	ServerCapabilities,
} from 'vscode-languageserver';
import type Parser from 'web-tree-sitter';
import type { Tree } from 'web-tree-sitter';
import { DocumentStore } from '../../document-store';
import { TreeQuery } from '../../language';
import { TreeDelta, Trees } from '../../trees';
import { Feature } from '../types';
import {
	CompactAbsToken,
	encodePackedAbsTokens,
	fastTokenTypeToIndex,
	sortAndPackAbsTokens,
	TOKEN_STRIDE,
} from './token-builder';

const semanticTokensOptions: SemanticTokensOptions = {
	legend: { tokenModifiers: TOKEN_MODIFIERS, tokenTypes: TOKEN_TYPES },
	full: { delta: true },
	range: true,
};

const DEFINITION_MODIFIER = 1 << TOKEN_MODIFIERS.indexOf('definition');

const CAPTURE_INFO = new Map<string, { typeIdx: number; modifiers: number }>([
	['string', { typeIdx: fastTokenTypeToIndex('string'), modifiers: 0 }],
	['date', { typeIdx: fastTokenTypeToIndex('date'), modifiers: 0 }],
	['txn', { typeIdx: fastTokenTypeToIndex('operator'), modifiers: 0 }],
	['narration', { typeIdx: fastTokenTypeToIndex('string'), modifiers: 0 }],
	['payee', { typeIdx: fastTokenTypeToIndex('string'), modifiers: 0 }],
	['account', { typeIdx: fastTokenTypeToIndex('account'), modifiers: 0 }],
	['account_definition', { typeIdx: fastTokenTypeToIndex('account'), modifiers: DEFINITION_MODIFIER }],
	['number', { typeIdx: fastTokenTypeToIndex('number'), modifiers: 0 }],
	['currency', { typeIdx: fastTokenTypeToIndex('currency'), modifiers: 0 }],
	['keyword', { typeIdx: fastTokenTypeToIndex('keyword'), modifiers: 0 }],
	['tag', { typeIdx: fastTokenTypeToIndex('tag'), modifiers: 0 }],
	['link', { typeIdx: fastTokenTypeToIndex('link'), modifiers: 0 }],
	['kv_key', { typeIdx: fastTokenTypeToIndex('kv_key'), modifiers: 0 }],
	['bool', { typeIdx: fastTokenTypeToIndex('bool'), modifiers: 0 }],
	['comment', { typeIdx: fastTokenTypeToIndex('comment'), modifiers: 0 }],
]);

// Keep TokenTypes referenced for type safety
void (0 as unknown as TokenTypes);

interface CachedSemanticTokensState {
	treeId: number | undefined;
	resultId: string;
	packedAbs: number[];
	tokens: SemanticTokens;
}

function copySlice(
	dst: number[],
	dstOffset: number,
	src: readonly number[],
	srcOffset: number,
	count: number,
): void {
	for (let i = 0; i < count; i++) {
		dst[dstOffset + i] = src[srcOffset + i]!;
	}
}

/**
 * Binary search flat packed 5-tuples `[row, col, len, typeIdx, mods]` for the first token index
 * whose row >= targetRow.
 */
function lowerBoundTokenRow(packedAbs: readonly number[], targetRow: number): number {
	const tokenCount = packedAbs.length / TOKEN_STRIDE;
	let lo = 0;
	let hi = tokenCount;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (packedAbs[mid * TOKEN_STRIDE]! < targetRow) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	return lo;
}

/**
 * Splices recomputed absolute tokens for a dirty row range into the previous packed token array,
 * shifting all surviving suffix token rows by `lineDelta`.
 */
function splicePackedAbsTokens(
	prevAbs: readonly number[],
	middlePackedAbs: readonly number[],
	prefixEndTok: number,
	suffixStartTok: number,
	lineDelta: number,
): number[] {
	const prefixEndOffset = prefixEndTok * TOKEN_STRIDE;
	const suffixStartOffset = suffixStartTok * TOKEN_STRIDE;
	const suffixByteLen = prevAbs.length - suffixStartOffset;
	const middleLen = middlePackedAbs.length;
	const nextAbs = new Array<number>(prefixEndOffset + middleLen + suffixByteLen);

	copySlice(nextAbs, 0, prevAbs, 0, prefixEndOffset);
	copySlice(nextAbs, prefixEndOffset, middlePackedAbs, 0, middleLen);

	const suffixWriteStart = prefixEndOffset + middleLen;
	copySlice(nextAbs, suffixWriteStart, prevAbs, suffixStartOffset, suffixByteLen);
	if (lineDelta !== 0) {
		for (let offset = suffixWriteStart; offset < nextAbs.length; offset += TOKEN_STRIDE) {
			nextAbs[offset]! += lineDelta;
		}
	}

	return nextAbs;
}

/**
 * Re-encodes only the middle dirty tokens and adjusts the single suffix boundary token's
 * relative `(deltaLine, deltaStart)`. All remaining prefix/suffix tokens are copied verbatim.
 */
function spliceEncodedSemanticTokens(
	prevEncoded: readonly number[],
	prevAbs: readonly number[],
	nextAbs: readonly number[],
	middlePackedAbs: readonly number[],
	prefixEndTok: number,
	suffixStartTok: number,
): { nextEncoded: number[]; edit: SemanticTokensEdit } {
	const prefixEndOffset = prefixEndTok * TOKEN_STRIDE;
	const suffixStartOffset = suffixStartTok * TOKEN_STRIDE;
	const suffixByteLen = prevEncoded.length - suffixStartOffset;
	const middleLen = middlePackedAbs.length;

	const prevLineBeforeMiddle = prefixEndTok > 0 ? prevAbs[(prefixEndTok - 1) * TOKEN_STRIDE]! : 0;
	const prevCharBeforeMiddle = prefixEndTok > 0 ? prevAbs[(prefixEndTok - 1) * TOKEN_STRIDE + 1]! : 0;
	const middleEncoded = encodePackedAbsTokens(
		middlePackedAbs,
		prevLineBeforeMiddle,
		prevCharBeforeMiddle,
	);

	const lastLine = middleLen > 0 ? middlePackedAbs[middleLen - TOKEN_STRIDE]! : prevLineBeforeMiddle;
	const lastChar = middleLen > 0 ? middlePackedAbs[middleLen - TOKEN_STRIDE + 1]! : prevCharBeforeMiddle;

	const nextEncoded = new Array<number>(prefixEndOffset + middleLen + suffixByteLen);
	copySlice(nextEncoded, 0, prevEncoded, 0, prefixEndOffset);
	copySlice(nextEncoded, prefixEndOffset, middleEncoded, 0, middleLen);

	let editDeleteCount = suffixStartOffset - prefixEndOffset;
	let editData = middleEncoded;

	if (suffixByteLen > 0) {
		const suffixWriteStart = prefixEndOffset + middleLen;
		copySlice(nextEncoded, suffixWriteStart, prevEncoded, suffixStartOffset, suffixByteLen);

		const firstSuffixRow = nextAbs[suffixWriteStart]!;
		const firstSuffixCol = nextAbs[suffixWriteStart + 1]!;
		const firstSuffixDeltaLine = firstSuffixRow - lastLine;
		const firstSuffixDeltaStart = firstSuffixDeltaLine === 0
			? firstSuffixCol - lastChar
			: firstSuffixCol;

		nextEncoded[suffixWriteStart] = firstSuffixDeltaLine;
		nextEncoded[suffixWriteStart + 1] = firstSuffixDeltaStart;

		// Include the boundary token in the LSP delta edit only when its relative delta changed
		if (
			firstSuffixDeltaLine !== prevEncoded[suffixStartOffset]
			|| firstSuffixDeltaStart !== prevEncoded[suffixStartOffset + 1]
		) {
			editDeleteCount += TOKEN_STRIDE;
			editData = [
				...middleEncoded,
				...nextEncoded.slice(suffixWriteStart, suffixWriteStart + TOKEN_STRIDE),
			];
		}
	}

	return {
		nextEncoded,
		edit: {
			start: prefixEndOffset,
			deleteCount: editDeleteCount,
			data: editData.length > 0 ? editData : undefined,
		},
	};
}

function extractCompactTokensFromMatches(
	matches: readonly Parser.QueryMatch[],
	minRow?: number,
	maxRow?: number,
): CompactAbsToken[] {
	const tokens: CompactAbsToken[] = [];
	for (let i = 0; i < matches.length; i++) {
		const captures = matches[i]!.captures;
		for (let j = 0; j < captures.length; j++) {
			const capture = captures[j]!;
			const node = capture.node;
			if (!node) continue;
			const info = CAPTURE_INFO.get(capture.name);
			if (!info) continue;
			const row = node.startPosition.row;
			if (minRow !== undefined && row < minRow) continue;
			if (maxRow !== undefined && row > maxRow) continue;
			const length = node.endIndex - node.startIndex;
			tokens.push({
				row,
				column: node.startPosition.column,
				length,
				typeIdx: info.typeIdx,
				modifiers: info.modifiers,
			});
		}
	}
	return tokens;
}

function computeMinimalEdit(prevData: readonly number[], nextData: readonly number[]): SemanticTokensEdit[] {
	const prevLen = prevData.length;
	const nextLen = nextData.length;

	let start = 0;
	const minLen = Math.min(prevLen, nextLen);
	while (start < minLen && prevData[start] === nextData[start]) {
		start++;
	}

	if (start === prevLen && start === nextLen) {
		return [];
	}

	let prevEnd = prevLen;
	let nextEnd = nextLen;
	while (prevEnd > start && nextEnd > start && prevData[prevEnd - 1] === nextData[nextEnd - 1]) {
		prevEnd--;
		nextEnd--;
	}

	return [{
		start,
		deleteCount: prevEnd - start,
		data: nextEnd > start ? nextData.slice(start, nextEnd) : undefined,
	}];
}

export class SemanticTokenFeature implements Feature {
	private readonly tokensByTree = new WeakMap<Tree, SemanticTokens>();
	private readonly stateByUri = new Map<string, CachedSemanticTokensState>();
	private resultSeq = 0;

	private readonly useDynamicRegistration: boolean;

	constructor(
		private readonly documents: DocumentStore,
		private readonly trees: Trees,
		clientCapabilities?: ClientCapabilities,
	) {
		this.useDynamicRegistration = clientCapabilities?.textDocument?.semanticTokens?.dynamicRegistration === true;
	}

	getCapabilities(): ServerCapabilities {
		if (this.useDynamicRegistration) return {};
		return { semanticTokensProvider: semanticTokensOptions };
	}

	registerDynamically(connection: Connection) {
		return connection.client.register(SemanticTokensRegistrationType.type, {
			...semanticTokensOptions,
			documentSelector: [{ language: LANGUAGE_ID }],
		});
	}

	register(connection: Connection) {
		connection.languages.semanticTokens.on(this.provideSemanticToken.bind(this));
		connection.languages.semanticTokens.onDelta(this.provideSemanticTokenDelta.bind(this));
		connection.languages.semanticTokens.onRange(this.provideSemanticTokenRange.bind(this));
		this.documents.onDidClose?.(event => {
			this.stateByUri.delete(event.document.uri);
		});
		return this.useDynamicRegistration ? this.registerDynamically(connection) : undefined;
	}

	private nextResultId(): string {
		return String(++this.resultSeq);
	}

	private cacheState(
		uri: string,
		tree: Tree,
		treeId: number | undefined,
		packedAbs: number[],
		data: number[],
	): CachedSemanticTokensState {
		const resultId = this.nextResultId();
		const tokens: SemanticTokens = { resultId, data };
		const nextState: CachedSemanticTokensState = { treeId, resultId, packedAbs, tokens };
		this.tokensByTree.set(tree, tokens);
		this.stateByUri.set(uri, nextState);
		return nextState;
	}

	private async computeIncrementalState(
		uri: string,
		tree: Tree,
		treeId: number | undefined,
		prevState: CachedSemanticTokensState,
		delta: TreeDelta,
	): Promise<{ state: CachedSemanticTokensState; incrementalEdit: SemanticTokensEdit }> {
		const rangeMatches = await TreeQuery.getQueryByTokenName('semantic_tokens').matches(
			tree,
			{ row: delta.dirtyNewStartRow, column: 0 },
			{ row: delta.dirtyNewEndRow + 1, column: 0 },
		);
		const middlePackedAbs = sortAndPackAbsTokens(
			extractCompactTokensFromMatches(rangeMatches, delta.dirtyNewStartRow, delta.dirtyNewEndRow),
		);

		const prevAbs = prevState.packedAbs;
		const prefixEndTok = lowerBoundTokenRow(prevAbs, delta.dirtyOldStartRow);
		const suffixStartTok = lowerBoundTokenRow(prevAbs, delta.dirtyOldEndRow + 1);

		const nextAbs = splicePackedAbsTokens(
			prevAbs,
			middlePackedAbs,
			prefixEndTok,
			suffixStartTok,
			delta.lineDelta,
		);
		const { nextEncoded, edit } = spliceEncodedSemanticTokens(
			prevState.tokens.data,
			prevAbs,
			nextAbs,
			middlePackedAbs,
			prefixEndTok,
			suffixStartTok,
		);

		return {
			state: this.cacheState(uri, tree, treeId, nextAbs, nextEncoded),
			incrementalEdit: edit,
		};
	}

	private async computeFullState(
		uri: string,
		tree: Tree,
	): Promise<{ state: CachedSemanticTokensState; incrementalEdit?: SemanticTokensEdit }> {
		const treeId = this.trees.getTreeId?.(tree);
		const delta = this.trees.getTreeDelta?.(tree);

		const prevState = this.stateByUri.get(uri);
		if (prevState && treeId !== undefined && prevState.treeId === treeId) {
			return { state: prevState };
		}

		// Incremental fast path: re-query only the changed line range and splice into previous tokens
		if (prevState && delta && prevState.treeId !== undefined && prevState.treeId === delta.previousTreeId) {
			return await this.computeIncrementalState(uri, tree, treeId, prevState, delta);
		}

		// Full path
		const matches = await TreeQuery.getQueryByTokenName('semantic_tokens').matches(tree);
		const packedAbs = sortAndPackAbsTokens(extractCompactTokensFromMatches(matches));
		const data = encodePackedAbsTokens(packedAbs);
		return { state: this.cacheState(uri, tree, treeId, packedAbs, data) };
	}

	protected async provideSemanticToken(params: SemanticTokensParams): Promise<SemanticTokens> {
		const { uri } = params.textDocument;
		const doc = await this.documents.retrieve(uri);
		return await this.trees.withParseTree(doc, async tree => {
			const cached = this.tokensByTree.get(tree);
			if (cached) return cached;
			const { state } = await this.computeFullState(uri, tree);
			return state.tokens;
		}) ?? { data: [] };
	}

	protected async provideSemanticTokenDelta(
		params: SemanticTokensDeltaParams,
	): Promise<SemanticTokens | SemanticTokensDelta> {
		const { uri } = params.textDocument;
		const doc = await this.documents.retrieve(uri);
		const prevState = this.stateByUri.get(uri);
		return await this.trees.withParseTree(doc, async tree => {
			const { state, incrementalEdit } = await this.computeFullState(uri, tree);
			if (!prevState || prevState.resultId !== params.previousResultId) {
				return state.tokens;
			}
			if (state.resultId === prevState.resultId) {
				return { resultId: state.resultId, edits: [] };
			}
			if (incrementalEdit) {
				const edits =
					incrementalEdit.deleteCount === 0 && (!incrementalEdit.data || incrementalEdit.data.length === 0)
						? []
						: [incrementalEdit];
				return { resultId: state.resultId, edits };
			}
			return {
				resultId: state.resultId,
				edits: computeMinimalEdit(prevState.tokens.data, state.tokens.data),
			};
		}) ?? { data: [] };
	}

	protected async provideSemanticTokenRange(
		params: SemanticTokensRangeParams,
	): Promise<SemanticTokens> {
		const { uri } = params.textDocument;
		const { start, end } = params.range;
		const doc = await this.documents.retrieve(uri);
		return await this.trees.withParseTree(doc, async tree => {
			const matches = await TreeQuery.getQueryByTokenName('semantic_tokens').matches(
				tree,
				{ row: start.line, column: 0 },
				{ row: end.line + 1, column: 0 },
			);
			const packedAbs = sortAndPackAbsTokens(
				extractCompactTokensFromMatches(matches, start.line, end.line),
			);
			return { data: encodePackedAbsTokens(packedAbs) };
		}) ?? { data: [] };
	}
}
