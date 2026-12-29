import { Logger } from '@bean-lsp/shared';
import Big from 'big.js';
import {
	CancellationToken,
	CancellationTokenSource,
	Connection,
	Diagnostic,
	DiagnosticSeverity,
} from 'vscode-languageserver';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { URI } from 'vscode-uri';
import { asLspRange } from '../common';
import { DocumentStore } from '../document-store';
import { TreeDelta, Trees } from '../trees';
import { findAllTransactions, findTransactionsIntersectingRange, type Transaction } from '../utils/ast-utils';
import {
	checkTransactionBalance,
	hasBothCostAndPrice,
	hasEmptyCost,
	hasOnlyOneIncompleteAmount,
	Posting,
} from '../utils/balance-checker';
import { BeancountOptionsManager } from '../utils/beancount-options';
import { getClientConfiguration } from '../utils/client-configuration';
import { globalEventBus, GlobalEvents } from '../utils/event-bus';
import { validateExpression } from '../utils/expression-parser';
import { Feature, RealBeancountManager } from './types';

// Configuration interface for diagnostics
interface DiagnosticsConfig {
	tolerance: number;
	warnOnIncompleteTransaction: boolean;
}

const DIAGNOSTIC_SOURCE_LOCAL = 'beancount-lsp (lsp)';
const DIAGNOSTIC_SOURCE_BEANCHECK = 'beancount-lsp (beancheck)';

const FLAGGED_TRANSACTION = 'flagged-transaction';
const UNBALANCED_TRANSACTION = 'unbalanced-transaction';

const ROOT_OPTION_NAMES = [
	'name_assets',
	'name_liabilities',
	'name_equity',
	'name_income',
	'name_expenses',
] as const;

const DEFAULT_ROOT_NAMES = new Set(['Assets', 'Liabilities', 'Equity', 'Income', 'Expenses']);
const INVALID_ACCOUNT_NAME_RE = /^Invalid account name:\s*(.+)$/;
const INVALID_UNKNOWN_ACCOUNT_RE = /^Invalid reference to unknown account ['"](.+?)['"]$/;
const BALANCE_HEAD_RE = /^\s*\d{4}-\d{2}-\d{2}\s+balance\b/;
const YIELD_BUDGET_MS = 12;

const DEFAULT_TOLERANCE_CACHE = new Map<number, Big>([[0, new Big(0)]]);
function getDefaultToleranceForPrecision(precision: number): Big {
	let cached = DEFAULT_TOLERANCE_CACHE.get(precision);
	if (!cached) {
		cached = new Big(0.5).mul(new Big(10).pow(-precision));
		DEFAULT_TOLERANCE_CACHE.set(precision, cached);
	}
	return cached;
}

interface InvalidAccountRootOccurrence {
	line: number;
	character: number;
	accountName: string;
	diagnostic: Diagnostic;
}

const MAX_INCOMPLETE_BALANCE_SCAN_LINES = 10000;

interface IncrementalLocalDiagnosticsState {
	treeId: number;
	configKey: string;
	optionsRevision: number;
	scannedIncompleteBalance: boolean;
	txnDiagnostics: Diagnostic[];
	balanceDiagnostics: Diagnostic[];
	invalidRootOccurrences: InvalidAccountRootOccurrence[];
}

function shiftDiagnosticLines(diag: Diagnostic, lineDelta: number): Diagnostic {
	if (lineDelta === 0) return diag;
	return {
		...diag,
		range: {
			start: { line: diag.range.start.line + lineDelta, character: diag.range.start.character },
			end: { line: diag.range.end.line + lineDelta, character: diag.range.end.character },
		},
	};
}

function spliceLineDiagnostics(
	previous: readonly Diagnostic[],
	dirtyOldStartRow: number,
	dirtyOldEndRow: number,
	lineDelta: number,
	replacement: readonly Diagnostic[],
): Diagnostic[] {
	const result: Diagnostic[] = [];
	for (let i = 0; i < previous.length; i++) {
		const diag = previous[i]!;
		const line = diag.range.start.line;
		if (line < dirtyOldStartRow) {
			result.push(diag);
		} else if (line > dirtyOldEndRow) {
			result.push(shiftDiagnosticLines(diag, lineDelta));
		}
	}
	for (let i = 0; i < replacement.length; i++) {
		result.push(replacement[i]!);
	}
	result.sort((a, b) =>
		a.range.start.line - b.range.start.line
		|| a.range.start.character - b.range.start.character
	);
	return result;
}

function spliceInvalidAccountRootOccurrences(
	prevOccurrences: readonly InvalidAccountRootOccurrence[],
	dirtyOccurrences: readonly InvalidAccountRootOccurrence[],
	delta: TreeDelta,
): InvalidAccountRootOccurrence[] {
	if (prevOccurrences.length === 0 && dirtyOccurrences.length === 0) {
		return [];
	}

	const merged: InvalidAccountRootOccurrence[] = [];
	for (let i = 0; i < prevOccurrences.length; i++) {
		const occ = prevOccurrences[i]!;
		if (occ.line < delta.dirtyOldStartRow) {
			merged.push(occ);
		} else if (occ.line > delta.dirtyOldEndRow) {
			merged.push({
				line: occ.line + delta.lineDelta,
				character: occ.character,
				accountName: occ.accountName,
				diagnostic: shiftDiagnosticLines(occ.diagnostic, delta.lineDelta),
			});
		}
	}
	for (let i = 0; i < dirtyOccurrences.length; i++) {
		merged.push(dirtyOccurrences[i]!);
	}
	merged.sort((a, b) => a.line - b.line || a.character - b.character);
	return merged;
}

function hasNonAscii(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) > 0x7F) {
			return true;
		}
	}
	return false;
}

function supportsDiagnostics(uri: string): boolean {
	// GitHub Repositories exposes revision contents separately from vscode-vfs working files.
	const scheme = URI.parse(uri).scheme;
	return scheme !== 'git' && scheme !== 'github';
}

function extractAccountFromBeancheckMessage(message: string): string | null {
	return message.match(INVALID_ACCOUNT_NAME_RE)?.[1]
		?? message.match(INVALID_UNKNOWN_ACCOUNT_RE)?.[1]
		?? null;
}

function shouldSuppressCustomRootParityDiagnostic(
	diag: Diagnostic,
	suppressibleRoots: Set<string>,
): boolean {
	if (typeof diag.message !== 'string') {
		return false;
	}
	const account = extractAccountFromBeancheckMessage(diag.message);
	if (!account) {
		return false;
	}
	const root = account.split(':')[0];
	return root != null && suppressibleRoots.has(root);
}

interface BrowserCustomRootCompatFilterInput {
	runtimeMode: 'off' | 'local' | 'wasm';
	validRootAccounts: Set<string>;
	customNonAsciiRoots: Set<string>;
}

interface BrowserCustomRootCompatFilterResult {
	diagnosticsByUri: Record<string, Diagnostic[]>;
	suppressedCount: number;
}

function filterBeancheckDiagnosticsForBrowserCustomRootCompat(
	diagnosticsByUri: Record<string, Diagnostic[]>,
	input: BrowserCustomRootCompatFilterInput,
): BrowserCustomRootCompatFilterResult {
	if (input.runtimeMode !== 'wasm' || input.customNonAsciiRoots.size === 0) {
		return { diagnosticsByUri, suppressedCount: 0 };
	}

	const suppressibleRoots = new Set(
		[...input.customNonAsciiRoots].filter(root => input.validRootAccounts.has(root)),
	);
	if (suppressibleRoots.size === 0) {
		return { diagnosticsByUri, suppressedCount: 0 };
	}

	let suppressedCount = 0;
	const next: Record<string, Diagnostic[]> = {};
	for (const [uri, diagnostics] of Object.entries(diagnosticsByUri)) {
		const kept = diagnostics.filter(diag => {
			if (!shouldSuppressCustomRootParityDiagnostic(diag, suppressibleRoots)) {
				return true;
			}
			suppressedCount += 1;
			return false;
		});
		if (kept.length > 0) {
			next[uri] = kept;
		}
	}

	return { diagnosticsByUri: next, suppressedCount };
}

export class DiagnosticsFeature implements Feature {
	private logger = new Logger('DiagnosticsFeature');
	private static readonly REVALIDATE_ON_OPTION_CHANGE = new Set([
		'infer_tolerance_from_cost',
		'inferred_tolerance_multiplier',
		'name_assets',
		'name_liabilities',
		'name_equity',
		'name_income',
		'name_expenses',
	]);
	private readonly defaultConfig: DiagnosticsConfig = {
		tolerance: 0.005, // Default tolerance
		warnOnIncompleteTransaction: true, // Default to show warnings for incomplete transactions
	};
	private diagnosticsFromBeancount: { [uri: string]: Diagnostic[] } = {};
	private standaloneBeancountDiagnosticUris = new Set<string>();
	private readonly validationTokenByUri = new Map<string, CancellationTokenSource>();
	private readonly configCache = new Map<string, Partial<DiagnosticsConfig>>();
	private readonly localDiagnosticsCache = new Map<
		string,
		{ version: number; configKey: string; optionsRevision: number; diagnostics: Diagnostic[] }
	>();
	private readonly incrementalStateByUri = new Map<string, IncrementalLocalDiagnosticsState>();
	private optionsRevision = 0;
	private connection: Connection | undefined;
	private hasShownBrowserCustomRootParityWarning = false;

	constructor(
		private readonly documents: DocumentStore,
		private readonly trees: Trees,
		private readonly optionsManager: BeancountOptionsManager,
		private readonly beanMgr: RealBeancountManager | undefined,
	) {}

	async register(connection: Connection): Promise<void> {
		this.logger.info('Registering diagnostics feature');
		this.connection = connection;

		// Register callback on global bus to update diagnosticsFromBeancount on save
		const onBeancountDiagnosticsUpdated = async () => {
			this.updateDiagnosticsFromBeancount();
			await this.validateAllDocuments(connection);
		};
		globalEventBus.on(GlobalEvents.BeancountUpdate, onBeancountDiagnosticsUpdated);
		globalEventBus.on(GlobalEvents.BeancountDiagnosticsUpdated, onBeancountDiagnosticsUpdated);

		// Listen for configuration changes
		globalEventBus.on(GlobalEvents.ConfigurationChanged, async () => {
			this.configCache.clear();
			this.localDiagnosticsCache.clear();
			this.incrementalStateByUri.clear();
			// Re-validate all open documents with new configuration
			await this.validateAllDocuments(connection);
		});

		this.optionsManager.onOptionChange(async e => {
			if (DiagnosticsFeature.REVALIDATE_ON_OPTION_CHANGE.has(e.name)) {
				this.optionsRevision += 1;
				this.localDiagnosticsCache.clear();
				this.incrementalStateByUri.clear();
				await this.validateAllDocuments(connection);
			}
		});

		this.documents.onDidClose?.(event => {
			this.localDiagnosticsCache.delete(event.document.uri);
			this.incrementalStateByUri.delete(event.document.uri);
		});

		// Fetch the configuration initially
		try {
			// Validate all open documents initially
			await this.validateAllDocuments(connection);

			// Listen for document changes and validate them (debounced, adaptive)
			this.documents.onDidChangeContentDebounced(async change => {
				await this.validateDocument(change.document, connection);
			});
		} catch (error) {
			this.logger.error(`Error fetching configuration: ${error}`);
		}

		connection.onExit(() => {
			for (const source of this.validationTokenByUri.values()) {
				source.cancel();
				source.dispose();
			}
			this.validationTokenByUri.clear();
		});
	}

	private async validateAllDocuments(connection: Connection): Promise<void> {
		await Promise.all(
			this.documents.all().map(async doc => {
				await this.validateDocument(doc, connection);
			}),
		);

		const documentsInStore = new Set(this.documents.keys().filter(supportsDiagnostics));
		const currentStandaloneUris = new Set<string>();
		await Promise.all(
			Object.entries(this.diagnosticsFromBeancount).map(async ([uri, diagnostics]) => {
				if (documentsInStore.has(uri)) {
					return;
				}
				uri = await this.resolveBeancountDiagnosticsUri(uri);
				if (!supportsDiagnostics(uri)) {
					await connection.sendDiagnostics({ uri, diagnostics: [] });
					return;
				}
				currentStandaloneUris.add(uri);

				await connection.sendDiagnostics({ uri, diagnostics });
			}),
		);

		const staleStandaloneUris = [...this.standaloneBeancountDiagnosticUris]
			.filter(uri => !currentStandaloneUris.has(uri));
		await Promise.all(staleStandaloneUris.map(async uri => {
			await connection.sendDiagnostics({ uri, diagnostics: [] });
		}));
		this.standaloneBeancountDiagnosticUris = currentStandaloneUris;
	}

	private async resolveBeancountDiagnosticsUri(uri: string): Promise<string> {
		if (uri.startsWith('file://') && uri.endsWith('<load>')) {
			return await this.documents.getMainBeanFileUri() ?? uri;
		}
		return uri;
	}

	private updateDiagnosticsFromBeancount() {
		if (!this.beanMgr || !this.beanMgr.isEnabled()) {
			this.diagnosticsFromBeancount = {};
			return;
		}

		let diagnosticsFromBeancount: Record<string, Diagnostic[]> = {};

		const errors = this.beanMgr.getErrors();
		const flags = this.beanMgr.getFlagged();

		const addDiagnostic = (
			severity: DiagnosticSeverity,
			line: number,
			file: string,
			message: string,
			code?: string,
		) => {
			const range = {
				start: { line: Math.max(line - 1, 0), character: 0 },
				end: { line: Math.max(line, 1), character: 0 },
			};

			const diag = {
				severity,
				range,
				message,
				source: DIAGNOSTIC_SOURCE_BEANCHECK,
				...(code && { code }),
			} as Diagnostic;

			const uri = file.includes('://')
				? file
				: file.endsWith('<load>')
				? `${URI.file(file.slice(0, -'<load>'.length)).toString()}<load>`
				: URI.file(file).toString();

			if (diagnosticsFromBeancount[uri] === undefined) {
				diagnosticsFromBeancount[uri] = [];
			}
			diagnosticsFromBeancount[uri]!.push(diag);
		};

		errors.forEach((e) => {
			const code = /^Transaction does not balance: \(.+\)$/.test(e.message) ? UNBALANCED_TRANSACTION : undefined;
			addDiagnostic(DiagnosticSeverity.Error, e.line, e.file, e.message, code);
		});

		flags.forEach((f) => {
			if (f.flag !== '!') {
				return;
			}

			const code = f.message.startsWith('Transaction has flag ') ? FLAGGED_TRANSACTION : undefined;
			addDiagnostic(DiagnosticSeverity.Warning, f.line, f.file, f.message, code);
		});
		let suppressedCount = 0;
		const diagnosticsByUri: Record<string, Diagnostic[]> = {};
		for (const [uri, diagnostics] of Object.entries(diagnosticsFromBeancount)) {
			const filtered = filterBeancheckDiagnosticsForBrowserCustomRootCompat(
				{ [uri]: diagnostics },
				this.getBrowserCustomRootCompatFilterInput(uri),
			);
			Object.assign(diagnosticsByUri, filtered.diagnosticsByUri);
			suppressedCount += filtered.suppressedCount;
		}
		this.diagnosticsFromBeancount = diagnosticsByUri;

		if (suppressedCount > 0 && !this.hasShownBrowserCustomRootParityWarning) {
			this.hasShownBrowserCustomRootParityWarning = true;
			const message =
				'Browser Beancount WASM runtime may not fully support custom non-ASCII root account names. Diagnostics were partially suppressed; switch to Local (Python) runtime for authoritative checks.';
			this.logger.warn(`${message} suppressed=${suppressedCount}`);
			void this.connection?.window.showWarningMessage(message);
		}
	}

	private getBrowserCustomRootCompatFilterInput(scopeUri: string): BrowserCustomRootCompatFilterInput {
		const runtimeMode = this.beanMgr?.getRuntimeStatus?.(scopeUri).mode ?? 'off';
		const validRootAccounts = this.optionsManager.getValidRootAccounts(scopeUri);
		const customNonAsciiRoots = new Set<string>();
		for (const name of ROOT_OPTION_NAMES) {
			const option = this.optionsManager.getOption(name, scopeUri);
			const value = option.asString();
			if (option.isDefault || !hasNonAscii(value) || DEFAULT_ROOT_NAMES.has(value)) {
				continue;
			}
			customNonAsciiRoots.add(value);
		}
		return {
			runtimeMode,
			validRootAccounts,
			customNonAsciiRoots,
		};
	}

	private async validateDocument(document: TextDocument, connection: Connection): Promise<void> {
		if (!supportsDiagnostics(document.uri)) {
			await connection.sendDiagnostics({ uri: document.uri, diagnostics: [] });
			return;
		}
		const tokenSource = this.createValidationToken(document.uri);
		try {
			if (!this.canPublishDiagnostics(document.uri)) {
				return;
			}
			const loaded = await this.loadDiagnosticsConfig(connection, document.uri);
			const config = { ...this.defaultConfig, ...loaded };
			const diagnostics = await this.provideDiagnostics(document, tokenSource.token, config);
			if (tokenSource.token.isCancellationRequested || !this.canPublishDiagnostics(document.uri)) {
				return;
			}
			connection.sendDiagnostics({
				uri: document.uri,
				diagnostics,
			});
		} catch (err) {
			if (this.isCancellationError(err)) {
				return;
			}
			this.logger.error(`Error validating document: ${err}`);
		} finally {
			if (this.validationTokenByUri.get(document.uri) === tokenSource) {
				this.validationTokenByUri.delete(document.uri);
			}
			tokenSource.dispose();
		}
	}

	private canPublishDiagnostics(uri: string): boolean {
		if (!this.beanMgr?.isEnabled(uri)) {
			return true;
		}
		const state = this.beanMgr.getEvaluationState(uri);
		return state.diagnosticsStatus === 'failed'
			|| state.diagnosticsRevision === state.sourceRevision;
	}

	private createValidationToken(uri: string): CancellationTokenSource {
		const previous = this.validationTokenByUri.get(uri);
		if (previous) {
			previous.cancel();
			previous.dispose();
		}
		const next = new CancellationTokenSource();
		this.validationTokenByUri.set(uri, next);
		return next;
	}

	private throwIfCancelled(token: CancellationToken): void {
		if (token.isCancellationRequested) {
			const error = new Error('diagnostics cancelled');
			error.name = 'CancellationError';
			throw error;
		}
	}

	private isCancellationError(err: unknown): boolean {
		return err instanceof Error && err.name === 'CancellationError';
	}

	private async provideDiagnostics(
		document: TextDocument,
		token: CancellationToken,
		config: DiagnosticsConfig,
	): Promise<Diagnostic[]> {
		this.throwIfCancelled(token);
		if (!supportsDiagnostics(document.uri)) {
			return [];
		}

		const configKey = `${config.tolerance}:${config.warnOnIncompleteTransaction ? '1' : '0'}`;
		const cached = this.localDiagnosticsCache.get(document.uri);
		let localDiagnostics: Diagnostic[];
		if (
			cached
			&& cached.version === document.version
			&& cached.configKey === configKey
			&& cached.optionsRevision === this.optionsRevision
		) {
			localDiagnostics = cached.diagnostics;
		} else {
			localDiagnostics = await this.computeLocalDiagnostics(document, token, config);
			this.localDiagnosticsCache.set(document.uri, {
				version: document.version,
				configKey,
				optionsRevision: this.optionsRevision,
				diagnostics: localDiagnostics,
			});
		}

		const beancountDiagnostics = this.diagnosticsFromBeancount[document.uri];
		if (!beancountDiagnostics) {
			return localDiagnostics;
		}
		this.logger.debug(beancountDiagnostics);

		const mergedDiagnostics = this.mergeAndDedupDiagnostics(beancountDiagnostics, localDiagnostics);
		this.logger.debug(mergedDiagnostics);

		return mergedDiagnostics;
	}

	private async computeIncrementalLocalDiagnostics(
		document: TextDocument,
		tree: import('web-tree-sitter').Tree,
		treeId: number,
		configKey: string,
		hasError: boolean,
		prevState: IncrementalLocalDiagnosticsState,
		delta: TreeDelta,
		token: CancellationToken,
		config: DiagnosticsConfig,
	): Promise<Diagnostic[]> {
		const dirtyRange = {
			start: { line: delta.dirtyNewStartRow, character: 0 },
			end: { line: delta.dirtyNewEndRow, character: Number.MAX_SAFE_INTEGER },
		};
		const dirtyTransactions = await findTransactionsIntersectingRange(tree, document, dirtyRange);
		this.throwIfCancelled(token);

		const dirtyTxnDiags = await this.validateTransactions(
			dirtyTransactions.filter(
				t => t.headerRange.start.line >= delta.dirtyNewStartRow
					&& t.headerRange.start.line <= delta.dirtyNewEndRow,
			),
			document,
			token,
			config,
		);
		const txnDiagnostics = spliceLineDiagnostics(
			prevState.txnDiagnostics,
			delta.dirtyOldStartRow,
			delta.dirtyOldEndRow,
			delta.lineDelta,
			dirtyTxnDiags,
		);

		const shouldScanIncompleteBalance = document.lineCount <= MAX_INCOMPLETE_BALANCE_SCAN_LINES && hasError;
		let balanceDiagnostics: Diagnostic[];
		if (!shouldScanIncompleteBalance) {
			balanceDiagnostics = [];
		} else if (prevState.scannedIncompleteBalance) {
			const dirtyBalanceDiags = this.scanIncompleteBalanceLines(
				document,
				delta.dirtyNewStartRow,
				Math.min(document.lineCount - 1, delta.dirtyNewEndRow),
			);
			balanceDiagnostics = spliceLineDiagnostics(
				prevState.balanceDiagnostics,
				delta.dirtyOldStartRow,
				delta.dirtyOldEndRow,
				delta.lineDelta,
				dirtyBalanceDiags,
			);
		} else {
			balanceDiagnostics = this.scanIncompleteBalanceLines(document, 0, document.lineCount - 1);
		}

		const dirtyRootOccurrences = this.collectInvalidAccountRootsInRange(
			tree,
			token,
			document.uri,
			delta.dirtyNewStartRow,
			delta.dirtyNewEndRow,
		);
		const invalidRootOccurrences = spliceInvalidAccountRootOccurrences(
			prevState.invalidRootOccurrences,
			dirtyRootOccurrences,
			delta,
		);

		this.incrementalStateByUri.set(document.uri, {
			treeId,
			configKey,
			optionsRevision: this.optionsRevision,
			scannedIncompleteBalance: shouldScanIncompleteBalance,
			txnDiagnostics,
			balanceDiagnostics,
			invalidRootOccurrences,
		});

		return [
			...txnDiagnostics,
			...balanceDiagnostics,
			...this.dedupInvalidAccountRootOccurrences(invalidRootOccurrences),
		];
	}

	private async computeLocalDiagnostics(
		document: TextDocument,
		token: CancellationToken,
		config: DiagnosticsConfig,
	): Promise<Diagnostic[]> {
		this.throwIfCancelled(token);
		const lease = await this.trees.acquireParseTree(document);
		if (!lease) {
			return [];
		}
		const tree = lease.tree;
		try {
			this.throwIfCancelled(token);

			const configKey = `${config.tolerance}:${config.warnOnIncompleteTransaction ? '1' : '0'}`;
			const treeId = this.trees.getTreeId?.(tree);
			const delta = this.trees.getTreeDelta?.(tree);
			const prevState = this.incrementalStateByUri.get(document.uri);
			const hasError = tree.rootNode.hasError();

			const canRunIncrementally = prevState
				&& treeId !== undefined
				&& delta
				&& prevState.treeId === delta.previousTreeId
				&& prevState.configKey === configKey
				&& prevState.optionsRevision === this.optionsRevision;

			if (canRunIncrementally) {
				return await this.computeIncrementalLocalDiagnostics(
					document,
					tree,
					treeId,
					configKey,
					hasError,
					prevState,
					delta,
					token,
					config,
				);
			}

			// Full path
			const transactions = await findAllTransactions(tree, document);
			this.throwIfCancelled(token);

			const txnDiagnostics = await this.validateTransactions(transactions, document, token, config);
			this.throwIfCancelled(token);

			const shouldScanIncompleteBalance = document.lineCount <= MAX_INCOMPLETE_BALANCE_SCAN_LINES && hasError;
			const balanceDiagnostics = shouldScanIncompleteBalance
				? this.scanIncompleteBalanceLines(document, 0, document.lineCount - 1)
				: [];

			const invalidRootOccurrences = this.collectInvalidAccountRoots(tree, token, document.uri);
			this.throwIfCancelled(token);

			if (treeId !== undefined) {
				this.incrementalStateByUri.set(document.uri, {
					treeId,
					configKey,
					optionsRevision: this.optionsRevision,
					scannedIncompleteBalance: shouldScanIncompleteBalance,
					txnDiagnostics,
					balanceDiagnostics,
					invalidRootOccurrences,
				});
			}

			return [
				...txnDiagnostics,
				...balanceDiagnostics,
				...this.dedupInvalidAccountRootOccurrences(invalidRootOccurrences),
			];
		} finally {
			lease.dispose();
		}
	}

	private async validateTransactions(
		transactions: readonly Transaction[],
		document: TextDocument,
		token: CancellationToken,
		config: DiagnosticsConfig,
	): Promise<Diagnostic[]> {
		const diagnostics: Diagnostic[] = [];
		let sliceStart = performance.now();

		for (let i = 0; i < transactions.length; i++) {
			if ((i & 31) === 0) {
				this.throwIfCancelled(token);
				if (i > 0 && performance.now() - sliceStart >= YIELD_BUDGET_MS) {
					await new Promise(resolve => setTimeout(resolve, 0));
					this.throwIfCancelled(token);
					sliceStart = performance.now();
				}
			}

			const transaction = transactions[i]!;
			// Check for pending transactions (marked with '!')
			if (transaction.flag === '!' && config.warnOnIncompleteTransaction) {
				diagnostics.push({
					severity: DiagnosticSeverity.Warning,
					range: transaction.headerRange,
					code: FLAGGED_TRANSACTION,
					message: `transaction flagged with "!": ${document.getText(transaction.headerRange)}`,
					source: DIAGNOSTIC_SOURCE_LOCAL,
				});
			}

			// Skip transactions with only one posting having no amount
			// (Beancount will auto-compute this)
			if (hasOnlyOneIncompleteAmount(transaction.postings)) {
				continue;
			}

			// Check for both cost and price on the same posting (which is not allowed)
			if (hasBothCostAndPrice(transaction.postings)) {
				continue;
			}

			// Check for empty cost
			if (hasEmptyCost(transaction.postings)) {
				continue;
			}

			// Check transaction balance
			const tolerance = this.getTolerance(transaction.postings, document.uri);
			const result = checkTransactionBalance(transaction.postings, tolerance);
			if (!result.isBalanced) {
				const imbalanceMessages: string[] = [];

				for (const imbalance of result.imbalances) {
					const precision = imbalance.tolerance.toString().split('.')?.[1]?.length
						?? Math.max(2, imbalance.difference.abs().toFixed().replace(/^0+\.?/, '').length);
					const amount = imbalance.difference.toFixed(precision) || '0';
					const currency = imbalance.currency || '';
					imbalanceMessages.push(`${amount} ${currency}`);
				}

				diagnostics.push({
					severity: DiagnosticSeverity.Error,
					range: transaction.headerRange,
					code: UNBALANCED_TRANSACTION,
					message: `Transaction does not balance: ${imbalanceMessages.join(', ')}`,
					source: DIAGNOSTIC_SOURCE_LOCAL,
				});
			}
		}

		return diagnostics;
	}

	private scanIncompleteBalanceLines(
		document: TextDocument,
		startLine: number,
		endLine: number,
	): Diagnostic[] {
		const diagnostics: Diagnostic[] = [];
		if (startLine > endLine || document.lineCount === 0) {
			return diagnostics;
		}
		const clampedStart = Math.max(0, startLine);
		const clampedEnd = Math.min(document.lineCount - 1, endLine);
		const rangeText = clampedStart === 0 && clampedEnd === document.lineCount - 1
			? document.getText()
			: document.getText({
				start: { line: clampedStart, character: 0 },
				end: { line: clampedEnd, character: Number.MAX_SAFE_INTEGER },
			});
		const lines = rangeText.split(/\r?\n/);

		for (let i = 0; i < lines.length; i++) {
			const lineText = lines[i]!;
			if (!lineText.includes('balance') || !BALANCE_HEAD_RE.test(lineText)) continue;
			if (this.balanceLineHasAmountAndCurrency(lineText)) continue;

			const line = clampedStart + i;
			diagnostics.push({
				severity: DiagnosticSeverity.Information,
				range: {
					start: { line, character: 0 },
					end: { line, character: Math.max(0, lineText.length) },
				},
				message: 'Balance line incomplete: quick fix can complete current account balance',
				source: DIAGNOSTIC_SOURCE_LOCAL,
				code: 'balance-missing-amount',
			});
		}

		return diagnostics;
	}

	private balanceLineHasAmountAndCurrency(lineText: string): boolean {
		// Strip inline comment
		const commentIndex = lineText.indexOf(';');
		const content = commentIndex >= 0 ? lineText.slice(0, commentIndex) : lineText;

		// Match "<date> balance <account>" prefix (accounts cannot contain whitespace)
		const prefixMatch = content.match(/^\s*\d{4}-\d{2}-\d{2}\s+balance\s+[^\s]+\s*/);
		if (!prefixMatch) return false;

		const remainder = content.slice(prefixMatch[0].length);
		if (!remainder.trim()) return false;

		const currencyMatch = remainder.match(/\s+[A-Z][A-Z0-9_'./-]*\b/);
		if (!currencyMatch || currencyMatch.index === undefined) return false;

		const expressionText = remainder.slice(0, currencyMatch.index).trim();
		if (!expressionText) return false;

		return this.isValidBalanceAmountExpression(expressionText, lineText);
	}

	private isValidBalanceAmountExpression(expression: string, originalLine: string): boolean {
		if (!validateExpression(expression)) {
			this.logger.debug(
				`Failed to parse balance amount expression '${expression}' on line: ${originalLine.trim()}`,
			);
			return false;
		}

		return true;
	}

	private mergeAndDedupDiagnostics(preferred: Diagnostic[], if_missing: Diagnostic[]): Diagnostic[] {
		const seen = new Map<string, Diagnostic>();

		const serializeCode = (code: Diagnostic['code']): string => {
			if (code === undefined || code === null) {
				return '';
			}
			if (typeof code === 'object') {
				try {
					return JSON.stringify(code);
				} catch {
					return String(code);
				}
			}
			return String(code);
		};
		const getKey = (d: Diagnostic) =>
			[
				d.range.start.line,
				d.range.start.character,
				d.range.end.line,
				d.range.end.character,
				d.severity ?? '',
				serializeCode(d.code),
				d.message,
				d.source ?? '',
			].join(':');

		[...preferred, ...if_missing].forEach(d => {
			const key = getKey(d);
			if (!seen.has(key)) {
				seen.set(key, d);
			}
		});

		// Only pair unique cross-source reports for known transaction rules on the same header.
		const pairs = new Map<string, { local: Diagnostic[]; beancheck: Diagnostic[] }>();
		const merged = new Set(seen.values());
		for (const diagnostic of merged) {
			if (diagnostic.code !== FLAGGED_TRANSACTION && diagnostic.code !== UNBALANCED_TRANSACTION) continue;
			const key = `${diagnostic.code}:${diagnostic.range.start.line}`;
			const pair = pairs.get(key) ?? { local: [], beancheck: [] };
			if (diagnostic.source === DIAGNOSTIC_SOURCE_LOCAL) pair.local.push(diagnostic);
			if (diagnostic.source === DIAGNOSTIC_SOURCE_BEANCHECK) pair.beancheck.push(diagnostic);
			pairs.set(key, pair);
		}
		for (const { local, beancheck } of pairs.values()) {
			if (local.length !== 1 || beancheck.length !== 1) continue;
			merged.delete(local[0]!);
			merged.delete(beancheck[0]!);
			merged.add({ ...beancheck[0]!, range: local[0]!.range });
		}
		return [...merged];
	}

	private async loadDiagnosticsConfig(
		connection: Connection,
		scopeUri?: string,
	): Promise<Partial<DiagnosticsConfig>> {
		const cacheKey = scopeUri ?? '';
		const cached = this.configCache.get(cacheKey);
		if (cached !== undefined) {
			return cached;
		}
		const result: Partial<DiagnosticsConfig> = {};
		const direct = await getClientConfiguration(connection, {
			scopeUri,
			section: 'beancount.diagnostics',
		});
		const legacy = await getClientConfiguration(connection, { scopeUri });
		const diagnosticsSettings = {
			...(legacy?.settings?.beancount?.diagnostics ?? {}),
			...(legacy?.beancount?.diagnostics ?? {}),
			...(typeof direct === 'object' && direct !== null ? direct : {}),
		} as Partial<DiagnosticsConfig>;

		if (typeof diagnosticsSettings.tolerance === 'number') {
			result.tolerance = diagnosticsSettings.tolerance;
		}
		if (typeof diagnosticsSettings.warnOnIncompleteTransaction === 'boolean') {
			result.warnOnIncompleteTransaction = diagnosticsSettings.warnOnIncompleteTransaction;
		}
		this.configCache.set(cacheKey, result);
		return result;
	}

	private getTolerance(postings: Posting[], scopeUri: string) {
		if (this.optionsManager.getOption('infer_tolerance_from_cost', scopeUri).asBoolean()) {
			/**
			 * Inferring Tolerances from Cost
	  There is also a feature that expands the maximum tolerance inferred on transactions to include values on cost currencies inferred by postings held at-cost or converted at price. Those postings can imply a tolerance value by multiplying the smallest digit of the unit by the cost or price value and taking half of that value.
	  For example, if a posting has an amount of "2.345 RGAGX {45.00 USD}" attached to it, it implies a tolerance of 0.001 x 45.00 / 2 = 0.045 USD and the sum of all such possible rounding errors is calculate for all postings held at cost or converted from a price, and the resulting tolerance is added to the list of candidates used to figure out the tolerance we should use for the given commodity (we use the maximum value of all the inferred tolerances).
			 */
			const inferredToleranceMultiplier = this.optionsManager.getOption('inferred_tolerance_multiplier', scopeUri)
				.asDecimal();
			const allInferredTolerances = postings.filter(p => {
				return p.amount && (p.cost || p.price);
			}).map(posting => {
				const smallestDigit = (new Big(10)).pow(-(posting.amount!.number!.split('.')[1]?.length ?? 0));
				const n = posting.cost?.number || posting.price?.number;
				return {
					currency: posting.cost?.currency || posting.price?.currency as string,
					number: smallestDigit.mul(n!).mul(
						inferredToleranceMultiplier,
					),
				};
			}).reduce((acc, cur) => {
				if (!acc[cur.currency]) {
					acc[cur.currency] = cur.number;
				} else if (acc[cur.currency]!.lt(cur.number)) {
					acc[cur.currency] = cur.number;
				}
				return acc;
			}, {} as Record<string, Big>);

			return allInferredTolerances;
		} else {
			// Implement Beancount's default tolerance algorithm
			// Reference: https://beancount.github.io/docs/precision_tolerances.html#how-default-tolerances-are-determined
			// Tolerance is a fraction (typically half) of the last digit of precision
			return this.inferDefaultTolerances(postings);
		}
	}

	/**
	 * Infer default tolerances from postings
	 * Implements Beancount's default tolerance algorithm: calculate tolerance for each currency separately
	 * Tolerance = 0.5 * (10^(-precision))
	 *
	 * Note: For the purpose of inferring tolerance, price and cost amounts are ignored.
	 * Only the base amounts of postings are considered.
	 * All amounts (including integers) participate in precision comparison to find the coarsest precision.
	 * If the coarsest precision is 0 (integer), no tolerance is inferred for that currency.
	 *
	 * @param postings All postings in the transaction
	 * @returns Tolerance mapping for each currency
	 */
	private inferDefaultTolerances(postings: Posting[]): Record<string, Big> {
		const tolerances: Record<string, Big> = {};

		// Collect precision information for each currency
		// Only consider the base amounts, ignore costs and prices
		const currencyPrecisions: Record<string, number> = {};

		for (const posting of postings) {
			// Only process the main amount field
			// Prices and costs are ignored for tolerance inference per Beancount documentation
			if (posting.amount) {
				const currency = posting.amount.currency;
				const precision = this.getNumberPrecision(posting.amount.number);
				if (!currencyPrecisions[currency]) {
					currencyPrecisions[currency] = precision;
				} else if (precision > 0) {
					// https://beancount.github.io/docs/precision_tolerances.html#resolving-ambiguities
					currencyPrecisions[currency] = Math.min(currencyPrecisions[currency], precision);
				}
			}
		}

		// Calculate tolerance for each currency using cached Big constants
		for (const [currency, precision] of Object.entries(currencyPrecisions)) {
			tolerances[currency] = getDefaultToleranceForPrecision(precision);
		}

		return tolerances;
	}

	/**
	 * Get the precision of a number string (number of digits after decimal point)
	 *
	 * @param numberStr Number string
	 * @returns Precision (number of digits after decimal point)
	 */
	private getNumberPrecision(numberStr: string): number {
		if (!numberStr || numberStr.trim() === '') {
			return 0;
		}

		// Remove spaces and handle scientific notation
		const cleanStr = numberStr.trim();

		// If contains decimal point, calculate digits after decimal point
		const dotIndex = cleanStr.indexOf('.');
		if (dotIndex === -1) {
			return 0; // No decimal point, precision is 0
		}

		// Calculate digits after decimal point
		return cleanStr.length - dotIndex - 1;
	}

	private collectInvalidAccountRoots(
		tree: import('web-tree-sitter').Tree,
		token: CancellationToken,
		scopeUri: string,
	): InvalidAccountRootOccurrence[] {
		this.throwIfCancelled(token);
		const validRoots = this.optionsManager.getValidRootAccounts(scopeUri);
		const accountNodes = tree.rootNode.descendantsOfType('account');
		this.throwIfCancelled(token);
		return this.filterInvalidAccountNodes(accountNodes, validRoots, token);
	}

	private collectInvalidAccountRootsInRange(
		tree: import('web-tree-sitter').Tree,
		token: CancellationToken,
		scopeUri: string,
		startRow: number,
		endRow: number,
	): InvalidAccountRootOccurrence[] {
		this.throwIfCancelled(token);
		const validRoots = this.optionsManager.getValidRootAccounts(scopeUri);
		const accountNodes = tree.rootNode.descendantsOfType(
			'account',
			{ row: startRow, column: 0 },
			{ row: endRow + 1, column: 0 },
		);
		this.throwIfCancelled(token);
		return this.filterInvalidAccountNodes(accountNodes, validRoots, token, startRow, endRow);
	}

	private filterInvalidAccountNodes(
		accountNodes: readonly import('web-tree-sitter').SyntaxNode[],
		validRoots: ReadonlySet<string>,
		token: CancellationToken,
		minRow?: number,
		maxRow?: number,
	): InvalidAccountRootOccurrence[] {
		const occurrences: InvalidAccountRootOccurrence[] = [];
		let validRootsList: string | undefined;

		for (let i = 0; i < accountNodes.length; i++) {
			if ((i & 127) === 0) this.throwIfCancelled(token);
			const accountNode = accountNodes[i]!;
			const startPos = accountNode.startPosition;
			if (minRow !== undefined && startPos.row < minRow) continue;
			if (maxRow !== undefined && startPos.row > maxRow) continue;

			const accountName = accountNode.text;
			const colonIdx = accountName.indexOf(':');
			const root = colonIdx === -1 ? accountName : accountName.slice(0, colonIdx);

			if (root && !validRoots.has(root)) {
				if (validRootsList === undefined) {
					validRootsList = Array.from(validRoots).sort().join(', ');
				}
				occurrences.push({
					line: startPos.row,
					character: startPos.column,
					accountName,
					diagnostic: {
						severity: DiagnosticSeverity.Error,
						range: asLspRange(accountNode),
						message: `Invalid root account name "${root}". Valid root account names: ${validRootsList}`,
						source: DIAGNOSTIC_SOURCE_LOCAL,
						code: 'invalid-root-account',
					},
				});
			}
		}

		return occurrences;
	}

	private dedupInvalidAccountRootOccurrences(
		occurrences: readonly InvalidAccountRootOccurrence[],
	): Diagnostic[] {
		if (occurrences.length === 0) return [];
		const seenAccounts = new Set<string>();
		const diagnostics: Diagnostic[] = [];
		for (let i = 0; i < occurrences.length; i++) {
			const occ = occurrences[i]!;
			if (seenAccounts.has(occ.accountName)) continue;
			seenAccounts.add(occ.accountName);
			diagnostics.push(occ.diagnostic);
		}
		return diagnostics;
	}

	/**
	 * Validate that all account root names match the configured root account names
	 * @param tree The parse tree
	 * @param diagnostics Array to add diagnostics to
	 */
	/** @internal Exposed for direct equivalence testing */
	async validateAccountRoots(
		tree: import('web-tree-sitter').Tree,
		diagnostics: Diagnostic[],
		token: CancellationToken,
		scopeUri: string,
	): Promise<void> {
		const occurrences = this.collectInvalidAccountRoots(tree, token, scopeUri);
		const deduped = this.dedupInvalidAccountRootOccurrences(occurrences);
		for (let i = 0; i < deduped.length; i++) {
			diagnostics.push(deduped[i]!);
		}
	}
}
