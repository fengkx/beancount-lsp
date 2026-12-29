import { CustomMessages, Logger, LogLevel, logLevelToString, mapTraceServerToLogLevel } from '@bean-lsp/shared';
import type { BeancountRuntimeStatusParams } from '@bean-lsp/shared';
import {
	Connection,
	DidChangeConfigurationNotification,
	FileChangeType,
	InitializeParams,
	InitializeResult,
	TextDocumentSyncKind,
} from 'vscode-languageserver';
import { DocumentStore } from './document-store';
import { CodeActionFeature } from './features/code-actions';
import { CodeLensFeature } from './features/code-lens';
import { CompletionFeature } from './features/completions';
import { DefinitionFeature } from './features/definitions';
import { DiagnosticsFeature } from './features/diagnostics';
import { DocumentLinksFeature } from './features/document-links';
import { DocumentSymbolsFeature } from './features/document-symbols';
import { FoldingRangeFeature } from './features/folding-ranges';
import { FormatterFeature } from './features/formatter';
import { HoverFeature } from './features/hover';
import { InlayHintFeature } from './features/inlay-hints';
import { LinkedEditingRangeFeature } from './features/linked-editing-ranges';
import { PriceMap } from './features/prices-index/price-map';
import { ReferencesFeature } from './features/references';
import { RenameFeature } from './features/rename';
import { SelectionRangesFeature } from './features/selection-ranges';
import { SemanticTokenFeature } from './features/semantic-token';
import { BeancountManagerFactory, Feature, RealBeancountManager } from './features/types';
import { Trees } from './trees';

import Db from '@bean-lsp/storage';
import { SymbolInfo } from './features/symbol-extractors';
import { SymbolIndex } from './features/symbol-index';
import { LedgerContextRegistry } from './ledger/context-registry';
import { ContextualBeancountManager } from './ledger/contextual-beancount-manager';
import { registerCustomMessageHandlers } from './messages';
import { BeancountOptionsManager } from './utils/beancount-options';
import {
	getClientConfiguration,
	initializeClientConfiguration,
	updateClientConfiguration,
} from './utils/client-configuration';
import { globalEventBus, GlobalEvents } from './utils/event-bus';
import { onDidChangeWatchedFiles } from './utils/watched-files';
export type StorageInstance<T> = Db<T>;

export interface IStorageFactory<T> {
	create<T>(name: string, prefix?: string): Promise<StorageInstance<T>>;
	destroy(index: StorageInstance<T>): Promise<void>;
}

export interface ServerOptions {
	webTreeSitterWasmPath?: string;
	logLevel?: LogLevel;
	beancountWorkerUrl?: string;

	isBrowser: boolean;
}

// Create a server logger
const serverLogger = new Logger('Server');

export function startServer(
	connection: Connection,
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	factory: IStorageFactory<any>,
	documents: DocumentStore,
	beanMgrFactory: BeancountManagerFactory | undefined,
	options: ServerOptions,
): void {
	// Set initial log level from options
	if (options.logLevel !== undefined) {
		serverLogger.setLevel(options.logLevel);
	}

	// patch console.log/warn/error calls
	console.log = connection.console.log.bind(connection.console);
	console.info = connection.console.info.bind(connection.console);
	console.debug = connection.console.debug.bind(connection.console);
	console.warn = connection.console.warn.bind(connection.console);
	console.error = connection.console.error.bind(connection.console);

	// connection configurations
	let hasDynamicConfigurationRegistration = false;
	let hasWorkspaceFolderCapability: boolean = false;
	let hasInlayHintRefreshSupport: boolean = false;

	const features: Feature[] = [];

	let symbolIndex: SymbolIndex;
	let optionsManager: BeancountOptionsManager;
	let beanMgr: RealBeancountManager | undefined;
	let contextRegistry: LedgerContextRegistry;

	connection.onInitialize(async (params: InitializeParams): Promise<InitializeResult> => {
		documents.setInitializeParams(params);
		contextRegistry = new LedgerContextRegistry(connection, documents);
		const result: InitializeResult = {
			capabilities: {
				textDocumentSync: TextDocumentSyncKind.Incremental,
			},
		};
		initializeClientConfiguration(connection, params.capabilities.workspace?.configuration === true);
		hasDynamicConfigurationRegistration = params.capabilities.workspace?.didChangeConfiguration?.dynamicRegistration
			=== true;
		if (params.capabilities.workspace?.workspaceFolders) {
			hasWorkspaceFolderCapability = true;
			result.capabilities.workspace = { workspaceFolders: { supported: true, changeNotifications: true } };
		}
		if (params.capabilities.workspace?.inlayHint?.refreshSupport) {
			hasInlayHintRefreshSupport = true;
		}

		// Extract webTreeSitterWasmPath from initialization options if available
		if (params.initializationOptions?.webTreeSitterWasmPath) {
			options.webTreeSitterWasmPath = params.initializationOptions.webTreeSitterWasmPath;
		}
		if (params.initializationOptions?.beancountWorkerUrl) {
			options.beancountWorkerUrl = params.initializationOptions.beancountWorkerUrl;
		}

		const symbolStorage = await factory.create<SymbolInfo>(
			'_beancount_lsp_db',
			params.initializationOptions?.globalStorageUri,
		);
		// await symbolStorage.autoloadPromise;
		connection.onExit(() => factory.destroy(symbolStorage));

		const trees = new Trees(documents);
		optionsManager = BeancountOptionsManager.getInstance();
		const workspaceUris = documents.workspaceFolders.map(folder => folder.uri);
		optionsManager.setWorkspaceFolders(workspaceUris);
		symbolIndex = new SymbolIndex(documents, trees, symbolStorage, optionsManager);
		symbolIndex.setWorkspaceFolders(workspaceUris);

		// 创建PriceMap实例
		const priceMap = new PriceMap(symbolIndex, trees, documents);

		features.push(new SemanticTokenFeature(documents, trees, params.capabilities));
		features.push(new CompletionFeature(documents, trees, symbolIndex));
		features.push(new SelectionRangesFeature(documents, trees, params.capabilities));
		features.push(new DefinitionFeature(documents, trees, symbolIndex));
		features.push(new ReferencesFeature(documents, trees, symbolIndex));
		features.push(new FoldingRangeFeature(documents, trees, params.capabilities));
		features.push(new RenameFeature(documents, trees, symbolIndex));
		features.push(new DocumentSymbolsFeature(documents, trees));
		features.push(new DocumentLinksFeature(documents, trees));
		features.push(new FormatterFeature(documents, trees));
		features.push(new LinkedEditingRangeFeature(documents, trees, params.capabilities));

		// Standalone clients may omit trust. The VS Code desktop bundle requires explicit consent.
		const trusted = params.initializationOptions?.workspaceTrusted;
		const allowRuntime = options.isBrowser || trusted === true || (!__VSCODE__ && trusted === undefined);
		if (allowRuntime && typeof beanMgrFactory === 'function') {
			beanMgr = new ContextualBeancountManager(connection, documents, contextRegistry, beanMgrFactory);
		}
		features.push(new DiagnosticsFeature(documents, trees, optionsManager, beanMgr));
		features.push(new HoverFeature(documents, trees, priceMap, symbolIndex, beanMgr));
		features.push(new InlayHintFeature(documents, trees, beanMgr));
		features.push(new CodeActionFeature(documents, trees, beanMgr));

		const codeLensRefreshSupport = !!params.capabilities.workspace?.codeLens?.refreshSupport;
		features.push(new CodeLensFeature(documents, trees, beanMgr, codeLensRefreshSupport));
		for (const feature of features) {
			Object.assign(result.capabilities, feature.getCapabilities?.());
		}
		// Initialize all features
		symbolIndex.initFiles(documents.all().map(doc => doc.uri));

		documents.onDidOpen(event => symbolIndex.addSyncFile(event.document.uri));
		// Debounced update to avoid frequent re-index during rapid typing
		// Uses exponential backoff: timeout = max(150ms, lastIndexTime) * 2
		// But caps at lastIndexTime * 10 to prevent unbounded growth
		let debouncedUpdateTimer: NodeJS.Timeout | undefined;
		const MIN_DEBOUNCE_TIMEOUT_MS = 150;
		let timeoutMs = MIN_DEBOUNCE_TIMEOUT_MS;
		let lastIndexTime = 0;

		const indexTimeConsumedUnsubscribe = globalEventBus.on(
			GlobalEvents.IndexTimeConsumed,
			(event: { totalTime: number }) => {
				lastIndexTime = event.totalTime;
				// Exponential backoff: timeout = max(min, indexTime) * 2
				// But limit to indexTime * 10 to prevent unbounded growth
				// Ensure minimum is MIN_DEBOUNCE_TIMEOUT_MS * 2 to prevent excessive updates
				timeoutMs = Math.max(MIN_DEBOUNCE_TIMEOUT_MS, lastIndexTime);
				timeoutMs = Math.min(timeoutMs * 2, lastIndexTime * 10);
				timeoutMs = Math.max(timeoutMs, MIN_DEBOUNCE_TIMEOUT_MS * 2);
			},
		);
		const documentChangeUnsubscribe = documents.onDidChangeContent(event => {
			symbolIndex.addSyncFile(event.document.uri);
			if (debouncedUpdateTimer) clearTimeout(debouncedUpdateTimer);
			debouncedUpdateTimer = setTimeout(() => {
				try {
					symbolIndex.update();
				} catch (e) {
					serverLogger.debug(`debounced symbolIndex.update error: ${String(e)}`);
				}
			}, timeoutMs);
		});

		// Clean up resources on exit
		connection.onExit(() => {
			beanMgr?.dispose?.();
			priceMap.dispose();
			trees.dispose();
			contextRegistry.dispose();
			if (debouncedUpdateTimer) {
				clearTimeout(debouncedUpdateTimer);
				debouncedUpdateTimer = undefined;
			}
			indexTimeConsumedUnsubscribe();
			documentChangeUnsubscribe.dispose();
		});

		onDidChangeWatchedFiles(connection, e => {
			documents.refetchBeanFiles();
			for (const { type, uri } of e.changes) {
				if (type === FileChangeType.Created || type === FileChangeType.Deleted) {
					documents.refetchBeanFiles();
				}
				switch (type) {
					case FileChangeType.Created:
						symbolIndex.addSyncFile(uri);
						trees.invalidateCache(uri);
						break;
					case FileChangeType.Deleted:
						symbolIndex.removeFile(uri);
						documents.removeFile(uri);
						trees.invalidateCache(uri);
						break;
					case FileChangeType.Changed:
						symbolIndex.addSyncFile(uri);
						if (!documents.isOpen(uri)) {
							documents.removeFile(uri);
							trees.invalidateCache(uri);
						}
						break;
				}
			}
			symbolIndex.unleashFiles([]);
		});

		// Add this code to register our custom message handlers
		registerCustomMessageHandlers(connection, documents, symbolIndex, beanMgr);

		return result;
	});

	connection.onInitialized(async () => {
		for (const feature of features) {
			void Promise.resolve(feature.register(connection)).catch(error => {
				serverLogger.warn(`Failed to register ${feature.constructor.name}: ${String(error)}`);
			});
		}

		// Relay runtime status changes before any manager initialization so the
		// initial browser runtime-ready event is not missed.
		const sendRuntimeStatus = (status: BeancountRuntimeStatusParams) => {
			connection.sendNotification(CustomMessages.BeancountRuntimeStatus, status);
		};
		const refreshInlayHints = () => {
			if (!hasInlayHintRefreshSupport) {
				return;
			}
			void connection.languages.inlayHint.refresh().catch((error) => {
				serverLogger.debug(`Failed to refresh inlay hints after runtime change: ${String(error)}`);
			});
		};
		const hoverFeature = features.find(feature => feature instanceof HoverFeature);
		const refreshWorkspace = async (initial: boolean) => {
			const previousContexts = [...contextRegistry.all];
			if (initial) await contextRegistry.initialize();
			else await contextRegistry.refreshConfiguration();

			const contexts = contextRegistry.all;
			const activeContextIds = new Set(contexts.map(context => context.id));
			for (const context of previousContexts) {
				if (activeContextIds.has(context.id)) continue;
				sendRuntimeStatus({ mode: 'off', scopeUri: context.workspace.uri, contextId: context.id });
			}
			optionsManager.setWorkspaceMainFiles(contexts.map(context => ({
				workspaceUri: context.workspace.uri,
				mainFileUri: context.mainFileUri,
			})));
			if (beanMgr instanceof ContextualBeancountManager) beanMgr.reconcileContexts();

			// Cross-file language features must be available even if Beancheck cannot start.
			for (const context of contexts) await symbolIndex.initFiles([context.mainFileUri]);
			await symbolIndex.initFiles(documents.beanFiles);
			await symbolIndex.unleashFiles([]);

			const scopeUri = contexts.length === 1 ? contexts[0]!.mainFileUri : documents.workspaceFolders[0]?.uri;
			const config = await getClientConfiguration(connection, { scopeUri, section: 'beanLsp' });
			if (config.trace?.server) {
				const logLevel = mapTraceServerToLogLevel(config.trace.server);
				serverLogger.setLevel(logLevel);
				serverLogger.info(
					`Log level set to ${logLevelToString(logLevel)} (from trace.server: ${config.trace.server})`,
				);
			}
			hoverFeature?.setPriceMapMainCurrency(config.mainCurrency ?? '');
			hoverFeature?.setPriceMapAllowedCurrencies(config.currencys ?? []);

			for (const context of contexts) {
				const scopeUri = context.workspace.uri;
				const scopedConfig = await getClientConfiguration(connection, { scopeUri, section: 'beanLsp' });
				hoverFeature?.setPriceMapMainCurrency(scopedConfig.mainCurrency ?? '', scopeUri);
				hoverFeature?.setPriceMapAllowedCurrencies(scopedConfig.currencys ?? [], scopeUri);
				try {
					await beanMgr?.setMainFile(context.mainFileUri);
				} catch (error) {
					serverLogger.warn(`Failed to initialize Beancheck for ${context.mainFileUri}: ${String(error)}`);
				}
				sendRuntimeStatus({
					...beanMgr?.getRuntimeStatus(scopeUri) ?? { mode: 'off' },
					scopeUri,
					contextId: context.id,
				});
			}
		};

		let workspaceUpdate = Promise.resolve();
		const queueWorkspaceUpdate = (update: () => Promise<void>) => {
			workspaceUpdate = workspaceUpdate.then(update).catch(error => {
				serverLogger.error(`Failed to update workspace: ${String(error)}`);
			});
			return workspaceUpdate;
		};
		const refreshMissingMainFile = (uri: string) => {
			if (!contextRegistry.needsMainFileRefresh(uri)) return;
			void queueWorkspaceUpdate(async () => {
				// Initialization or a concurrent create notification may have already loaded it.
				if (contextRegistry.needsMainFileRefresh(uri)) await refreshWorkspace(false);
			});
		};
		documents.onDidOpen(({ document }) => refreshMissingMainFile(document.uri));
		documents.onDidSave(({ document }) => refreshMissingMainFile(document.uri));
		onDidChangeWatchedFiles(connection, event => {
			for (const change of event.changes) {
				if (change.type === FileChangeType.Created) refreshMissingMainFile(change.uri);
			}
		});
		if (hasWorkspaceFolderCapability) {
			connection.workspace.onDidChangeWorkspaceFolders(event => {
				void queueWorkspaceUpdate(async () => {
					documents.updateWorkspaceFolders(event);
					const workspaceUris = documents.workspaceFolders.map(folder => folder.uri);
					symbolIndex.setWorkspaceFolders(workspaceUris);
					optionsManager.setWorkspaceFolders(workspaceUris);
					await refreshWorkspace(false);
				});
			});
		}
		connection.onDidChangeConfiguration(({ settings }) => {
			updateClientConfiguration(connection, settings);
			globalEventBus.emit(GlobalEvents.ConfigurationChanged);
			void queueWorkspaceUpdate(() => refreshWorkspace(false));
		});
		if (hasDynamicConfigurationRegistration) {
			void connection.client.register(DidChangeConfigurationNotification.type, undefined).catch(error => {
				serverLogger.debug(`Failed to subscribe to workspace configuration changes: ${String(error)}`);
			});
		}
		globalEventBus.on<BeancountRuntimeStatusParams>(
			GlobalEvents.BeancountModeChanged,
			(status) => {
				sendRuntimeStatus(status);
				if (status.mode === 'off') {
					refreshInlayHints();
				}
			},
		);
		globalEventBus.on(
			GlobalEvents.BeancountRuntimeReady,
			refreshInlayHints,
		);
		sendRuntimeStatus({ mode: 'off' });

		connection.onRequest(CustomMessages.QueueInit, async (uris: string[]) => {
			serverLogger.info(`QueueInit ${uris}`);
			await symbolIndex.initFiles(uris);
			await symbolIndex.unleashFiles([]);
		});

		await queueWorkspaceUpdate(() => refreshWorkspace(true));
	});
}
