import { Logger } from '@bean-lsp/shared/logger';
import { add, formatDate, sub } from 'date-fns';
import { CompletionItem, CompletionItemKind, Position, TextEdit } from 'vscode-languageserver';
import type { TextDocument } from 'vscode-languageserver-textdocument';
import { type CompiledAccountCandidate, SymbolIndex } from '../symbol-index';
import {
	deriveAccountQueryFromLine,
	shouldSuppressCurrencyForCurrentToken,
	shouldTraceAccountQuery,
} from './completion-context';
import {
	type AccountMatchRank,
	compareAccountRank,
	compileAccountQuery,
	rankAndSortLabelItems,
	rankCompiledAccountQuery,
	rankSymbolLikeMatchTier,
	rankTextMatchTier,
} from './completion-ranking';

const logger = new Logger('completions');

type CompletionTextContextLike = {
	linePrefix: string;
	tokenRange: { startChar: number; endChar: number };
	tokenText: string;
	afterHash: boolean;
	afterCaret: boolean;
};

export interface CompletionCollector {
	symbolIndex: SymbolIndex;
	position: Position;
	existingCompletions: Set<string>;
	completions: CompletionItem[];
	document?: TextDocument;
	enablePinyin: boolean;
	textCtx: CompletionTextContextLike;
}

export interface AddPayeesAndNarrationsParams {
	shouldIncludePayees: boolean;
	quotationStyle: 'none' | 'end' | 'both';
	addSpaceAfter: boolean;
}

type AccountCompletionSnapshotData = {
	accounts: CompiledAccountCandidate[];
	usageCounts: Map<string, number>;
	closedAccounts: Map<string, string>;
	fetchMs: number;
};

type RankedAccountCompletion = {
	account: CompiledAccountCandidate;
	rank?: AccountMatchRank;
	usageCount: number;
	matchScore?: number;
};

export function addCompletionItem(
	collector: CompletionCollector,
	item: { label: string; kind?: CompletionItemKind; detail?: string },
	textEdit: string | TextEdit,
	usageCount?: number,
	matchScore?: number,
	sortTextOverride?: string,
	filterTextOverride?: string,
): void {
	if (collector.existingCompletions.has(item.label)) {
		return;
	}

	const filterText = filterTextOverride ?? collector.symbolIndex.getFilterText(item.label);
	const score = matchScore ? Math.max(0, matchScore) * 100 : 0;
	void usageCount;
	const completionItem: CompletionItem = {
		...item,
		kind: item.kind || CompletionItemKind.Text,
		filterText,
		textEdit: typeof textEdit === 'string'
			? TextEdit.replace(
				{
					start: {
						line: collector.position.line,
						character: collector.textCtx.tokenRange.startChar,
					},
					end: {
						line: collector.position.line,
						character: collector.textCtx.tokenRange.endChar,
					},
				},
				textEdit,
			)
			: textEdit,
		data: collector.textCtx.tokenText ? { score, usageCount } : undefined,
	};
	if (sortTextOverride) {
		completionItem.sortText = sortTextOverride;
	} else if (score > 0) {
		completionItem.sortText = String(1000000 - Math.round(score)).padStart(7, '0');
	}
	collector.completions.push(completionItem);
	collector.existingCompletions.add(item.label);
}

export function addIdentifierCompletions(collector: CompletionCollector): void {
	['open', 'close', 'balance', 'pad', 'document', 'note'].forEach((t) => {
		addCompletionItem(collector, { label: t, kind: CompletionItemKind.Field }, t);
	});
}

export function addDateCompletions(
	collector: CompletionCollector,
	position: Position,
	document?: TextDocument,
): void {
	const d = new Date();
	const yesterday = sub(d, { days: 1 });
	const dayBeforeYesterday = sub(d, { days: 2 });
	const tomorrow = add(d, { days: 1 });

	const dateSet = new Set<string>();
	const standardDates = [d, yesterday, tomorrow, dayBeforeYesterday];
	const formattedStandardDates = standardDates.map(d => formatDate(d, 'yyyy-MM-dd'));
	formattedStandardDates.forEach(dateStr => dateSet.add(dateStr));

	if (document) {
		const startLine = Math.max(0, position.line - 50);
		const endLine = position.line;
		for (let lineNum = endLine; lineNum >= startLine; lineNum--) {
			const lineText = document.getText({
				start: { line: lineNum, character: 0 },
				end: { line: lineNum, character: Number.MAX_SAFE_INTEGER },
			});
			const dateMatches = lineText.match(/\d{4}[-/]\d{2}[-/]\d{2}/g);
			dateMatches?.forEach(date => dateSet.add(date));
		}
	}

	formattedStandardDates.forEach((dateStr, idx) => {
		collector.completions.push({
			label: dateStr,
			sortText: String.fromCharCode(65 + idx),
			kind: CompletionItemKind.Constant,
			detail: '',
			filterText: collector.symbolIndex.getFilterText(dateStr),
		});
		collector.existingCompletions.add(dateStr);
	});

	Array.from(dateSet)
		.filter(date => !formattedStandardDates.includes(date))
		.sort()
		.reverse()
		.forEach((dateStr, idx) => {
			if (collector.existingCompletions.has(dateStr)) return;
			collector.completions.push({
				label: dateStr,
				sortText: String.fromCharCode(65 + formattedStandardDates.length + idx),
				kind: CompletionItemKind.Constant,
				detail: '(recent)',
				filterText: collector.symbolIndex.getFilterText(dateStr),
			});
			collector.existingCompletions.add(dateStr);
		});
}

export async function addPayeesAndNarrations(
	collector: CompletionCollector,
	params: AddPayeesAndNarrationsParams,
): Promise<void> {
	const {
		shouldIncludePayees,
		quotationStyle,
		addSpaceAfter,
	} = params;
	const scopeUri = collector.document?.uri;
	const [payees, narrations, payeeUsageCounts, narrationUsageCounts] = await Promise.all([
		shouldIncludePayees ? collector.symbolIndex.getPayees(true, { waitTime: 100 }, scopeUri) : Promise.resolve([]),
		collector.symbolIndex.getNarrations(true, { waitTime: 100 }, scopeUri),
		shouldIncludePayees
			? collector.symbolIndex.getPayeeUsageCounts(scopeUri)
			: Promise.resolve(new Map<string, number>()),
		collector.symbolIndex.getNarrationUsageCounts(scopeUri),
	]);

	const quote = quotationStyle === 'both' ? '"' : quotationStyle === 'end' ? '"' : '';
	const startQuote = quotationStyle === 'both' ? '"' : '';

	type TextCompletionCandidate = {
		label: string;
		detail: string;
		insertText: string;
		usageCount: number;
	};
	const query = collector.textCtx.tokenText.trim().toLowerCase();
	const candidates: TextCompletionCandidate[] = [];

	if (shouldIncludePayees) {
		payees.forEach((payee: string) => {
			candidates.push({
				label: payee,
				detail: '(payee)',
				insertText: `${startQuote}${payee}${quote}${addSpaceAfter ? ' ' : ''}`,
				usageCount: payeeUsageCounts.get(payee) || 0,
			});
		});
	}

	narrations.forEach((narration: string) => {
		candidates.push({
			label: narration,
			detail: '(narration)',
			insertText: `${startQuote}${narration}${quote}${addSpaceAfter ? ' ' : ''}`,
			usageCount: narrationUsageCounts.get(narration) || 0,
		});
	});

	const getFilterTextMeta = typeof collector.symbolIndex.getFilterTextMeta === 'function'
		? (label: string) => collector.symbolIndex.getFilterTextMeta(label)
		: undefined;
	const rankedCandidates = rankAndSortLabelItems({
		items: candidates,
		query,
		getLabel: candidate => candidate.label,
		getUsageCount: candidate => candidate.usageCount,
		rankFn: rankTextMatchTier,
		getFilterText: label => collector.symbolIndex.getFilterText(label),
		getFilterTextMeta,
	});

	rankedCandidates.forEach((ranked, index) => {
		const candidate = ranked.item;
		const usageDetail = ranked.usageCount > 0
			? `${candidate.detail} | Used ${ranked.usageCount} time${ranked.usageCount === 1 ? '' : 's'}`
			: candidate.detail;
		const normalizedFilterText = query
			? `${query} ${ranked.filterText ?? collector.symbolIndex.getFilterText(candidate.label)}`
			: undefined;
		addCompletionItem(
			collector,
			{ label: candidate.label, kind: CompletionItemKind.Text, detail: usageDetail },
			candidate.insertText,
			ranked.usageCount,
			undefined,
			String(index).padStart(7, '0'),
			normalizedFilterText,
		);
	});
}

export async function addTagCompletions(collector: CompletionCollector): Promise<void> {
	const scopeUri = collector.document?.uri;
	const [tags, usageCounts] = await Promise.all([
		collector.symbolIndex.getTags(scopeUri),
		collector.symbolIndex.getTagUsageCounts(scopeUri),
	]);
	const query = collector.textCtx.tokenText.trim().toLowerCase();
	const shouldAddPrefix = !collector.textCtx.afterHash;
	const getFilterTextMeta = typeof collector.symbolIndex.getFilterTextMeta === 'function'
		? (label: string) => collector.symbolIndex.getFilterTextMeta(label)
		: undefined;
	const rankedTags = rankAndSortLabelItems({
		items: tags,
		query,
		getLabel: tag => tag,
		getUsageCount: tag => usageCounts.get(tag) || 0,
		rankFn: rankSymbolLikeMatchTier,
		getFilterText: label => collector.symbolIndex.getFilterText(label),
		getFilterTextMeta,
	});
	rankedTags.forEach(({ item: tag, usageCount }, index) => {
		const detail = usageCount > 0 ? `(tag) | Used ${usageCount} time${usageCount === 1 ? '' : 's'}` : '(tag)';
		addCompletionItem(
			collector,
			{ label: tag, kind: CompletionItemKind.Property, detail },
			shouldAddPrefix ? `#${tag}` : tag,
			usageCount,
			undefined,
			String(index).padStart(7, '0'),
		);
	});
}

export async function addCurrencyCompletions(collector: CompletionCollector): Promise<void> {
	if (shouldSuppressCurrencyForCurrentToken(collector.textCtx.linePrefix)) {
		return;
	}
	const query = collector.textCtx.tokenText.trim().toLowerCase();
	const { startChar, endChar } = collector.textCtx.tokenRange;
	const scopeUri = collector.document?.uri;
	const [currencies, usageCounts] = await Promise.all([
		collector.symbolIndex.getCommodities(scopeUri),
		collector.symbolIndex.getCommodityUsageCounts(scopeUri),
	]);
	const getFilterTextMeta = typeof collector.symbolIndex.getFilterTextMeta === 'function'
		? (label: string) => collector.symbolIndex.getFilterTextMeta(label)
		: undefined;
	const rankedCurrencies = rankAndSortLabelItems({
		items: currencies,
		query,
		getLabel: currency => currency,
		getUsageCount: currency => usageCounts.get(currency) || 0,
		rankFn: rankSymbolLikeMatchTier,
		getFilterText: label => collector.symbolIndex.getFilterText(label),
		getFilterTextMeta,
	});

	rankedCurrencies.forEach(({ item: currency, usageCount }, index) => {
		const detail = usageCount > 0
			? `(currency) | Used ${usageCount} time${usageCount === 1 ? '' : 's'}`
			: '(currency)';
		addCompletionItem(
			collector,
			{ label: currency, kind: CompletionItemKind.Unit, detail },
			TextEdit.replace(
				{
					start: { line: collector.position.line, character: startChar },
					end: { line: collector.position.line, character: endChar },
				},
				currency,
			),
			usageCount,
			undefined,
			String(index).padStart(7, '0'),
		);
	});
}

async function getAccountCompletionSnapshotData(
	symbolIndex: SymbolIndex,
	scopeUri?: string,
): Promise<AccountCompletionSnapshotData> {
	const startedAt = performance.now();
	const snapshot = await symbolIndex.getAccountCompletionSnapshot(scopeUri);
	return {
		accounts: snapshot.accounts,
		usageCounts: snapshot.usageCounts,
		closedAccounts: snapshot.closedAccounts,
		fetchMs: performance.now() - startedAt,
	};
}

export async function addAccountCompletions(collector: CompletionCollector): Promise<void> {
	const accountPerfStart = performance.now();
	let currentDate: string | undefined;
	if (collector.textCtx.linePrefix) {
		const dateMatch = collector.textCtx.linePrefix.match(/(\d{4}[-/]\d{2}[-/]\d{2})/);
		if (dateMatch?.[1]) currentDate = dateMatch[1];
	}
	if (!currentDate && collector.document) {
		const startLine = Math.max(0, collector.position.line - 20);
		const endLine = collector.position.line;
		for (let lineNum = endLine; lineNum >= startLine; lineNum--) {
			const lineText = collector.document.getText({
				start: { line: lineNum, character: 0 },
				end: { line: lineNum, character: Number.MAX_SAFE_INTEGER },
			});
			const dateMatch = lineText.match(/^(\d{4}[-/]\d{2}[-/]\d{2})/);
			if (dateMatch?.[1]) {
				currentDate = dateMatch[1];
				logger.debug(`Found date ${currentDate} on line ${lineNum} for completions`);
				break;
			}
		}
	}

	const lineDerivedQuery = deriveAccountQueryFromLine(collector.textCtx.linePrefix);
	const queryFromToken = collector.textCtx.tokenText;
	const query = queryFromToken || lineDerivedQuery;
	const querySource = queryFromToken ? 'token' : 'line';
	const hasActiveQuery = query.length > 0;
	const queryCompileStart = performance.now();
	const compiledQuery = compileAccountQuery(query);
	const queryCompileMs = performance.now() - queryCompileStart;
	const shouldTrace = shouldTraceAccountQuery(collector.textCtx.linePrefix, collector.textCtx.tokenText);
	const snapshotData = await getAccountCompletionSnapshotData(collector.symbolIndex, collector.document?.uri);
	const { accounts, usageCounts: accountUsageCounts, closedAccounts, fetchMs: snapshotFetchMs } = snapshotData;

	if (shouldTrace) {
		logger.debug(
			`[account-query] source=${querySource} token="${collector.textCtx.tokenText}" lineDerived="${lineDerivedQuery}" query="${query}" range=${collector.textCtx.tokenRange.startChar}-${collector.textCtx.tokenRange.endChar}`,
		);
	}

	const rankFilterStart = performance.now();
	const rankedAccounts: RankedAccountCompletion[] = [];
	for (const account of accounts) {
		if (currentDate && closedAccounts.has(account.name)) {
			const closedDate = closedAccounts.get(account.name);
			if (closedDate && currentDate >= closedDate) continue;
		}

		const usageCount = accountUsageCounts.get(account.name) || 0;
		if (!hasActiveQuery) {
			rankedAccounts.push({ account, usageCount });
			continue;
		}

		const rank = rankCompiledAccountQuery(compiledQuery, account, usageCount);
		if (!rank) continue;
		rankedAccounts.push({
			account,
			rank,
			usageCount,
			matchScore: rank.tier * 100 + rank.rootQuality * 10 + (rank.tailHit ? 5 : 0),
		});
	}
	const rankFilterMs = performance.now() - rankFilterStart;

	const sortStart = performance.now();
	rankedAccounts.sort((a, b) => {
		const rankA = a.rank;
		const rankB = b.rank;
		if (rankA && rankB) {
			const rankDiff = compareAccountRank(rankA, rankB);
			if (rankDiff !== 0) return rankDiff;
		}
		if (a.usageCount !== b.usageCount) return b.usageCount - a.usageCount;
		return a.account.name.localeCompare(b.account.name);
	});
	const sortMs = performance.now() - sortStart;

	if (shouldTrace) {
		const top = rankedAccounts.slice(0, 8).map(({ account, rank, usageCount }) => {
			return `${account.name} (rank=${JSON.stringify(rank)}, usage=${usageCount})`;
		});
		logger.debug(`[account-query] filtered=${rankedAccounts.length} rankTopN=${top.join(' | ')}`);
	}

	const buildItemsStart = performance.now();
	rankedAccounts.forEach(({ account, usageCount, matchScore }, index) => {
		let detail = '';
		const accountName = account.name;
		if (usageCount > 0) {
			detail += `Used ${usageCount} time${usageCount === 1 ? '' : 's'}`;
		}
		if (closedAccounts.has(accountName)) {
			const closedDate = closedAccounts.get(accountName);
			if (closedDate) {
				if (detail) detail += ' | ';
				detail += `Closed on ${closedDate}`;
			}
		}
		addCompletionItem(
			collector,
			{ label: accountName, kind: CompletionItemKind.Field, detail },
			TextEdit.replace(
				{
					start: { line: collector.position.line, character: collector.textCtx.tokenRange.startChar },
					end: { line: collector.position.line, character: collector.textCtx.tokenRange.endChar },
				},
				accountName + ' ',
			),
			usageCount,
			matchScore,
			String(index).padStart(7, '0'),
		);
	});
	const buildItemsMs = performance.now() - buildItemsStart;
	const totalMs = performance.now() - accountPerfStart;
	if (shouldTrace || totalMs > 30) {
		logger.debug(
			`[account-query-perf] snapshotFetchMs=${Math.round(snapshotFetchMs)} queryCompileMs=${
				Math.round(queryCompileMs)
			} rankFilterMs=${Math.round(rankFilterMs)} sortMs=${Math.round(sortMs)} buildItemsMs=${
				Math.round(buildItemsMs)
			} totalMs=${Math.round(totalMs)} accountsTotal=${accounts.length} accountsMatched=${rankedAccounts.length}`,
		);
	}
}

export async function addLinkCompletions(collector: CompletionCollector): Promise<void> {
	const scopeUri = collector.document?.uri;
	const [links, usageCounts] = await Promise.all([
		collector.symbolIndex.getLinks(scopeUri),
		collector.symbolIndex.getLinkUsageCounts(scopeUri),
	]);
	const query = collector.textCtx.tokenText.trim().toLowerCase();
	const shouldAddPrefix = !collector.textCtx.afterCaret;
	const getFilterTextMeta = typeof collector.symbolIndex.getFilterTextMeta === 'function'
		? (label: string) => collector.symbolIndex.getFilterTextMeta(label)
		: undefined;
	const rankedLinks = rankAndSortLabelItems({
		items: links,
		query,
		getLabel: link => link,
		getUsageCount: link => usageCounts.get(link) || 0,
		rankFn: rankSymbolLikeMatchTier,
		getFilterText: label => collector.symbolIndex.getFilterText(label),
		getFilterTextMeta,
	});
	rankedLinks.forEach(({ item: link, usageCount }, index) => {
		const detail = usageCount > 0 ? `(link) | Used ${usageCount} time${usageCount === 1 ? '' : 's'}` : '(link)';
		addCompletionItem(
			collector,
			{ label: link, kind: CompletionItemKind.Reference, detail },
			shouldAddPrefix ? `^${link}` : link,
			usageCount,
			undefined,
			String(index).padStart(7, '0'),
		);
	});
}
