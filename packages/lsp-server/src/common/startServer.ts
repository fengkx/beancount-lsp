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
import { CompletionFeature, triggerCharacters } from './features/completions';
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
	let hasConfigurationCapability: boolean = false;
	let hasWorkspaceFolderCapability: boolean = false;
	let hasInlayHintRefreshSupport: boolean = false;

	const features: Feature[] = [];

	let symbolIndex: SymbolIndex;
	let optionsManager: BeancountOptionsManager;
	let beanMgr: RealBeancountManager | undefined;
	let contextRegistry: LedgerContextRegistry;
	let ledgerContextsReady: Promise<void>;

	connection.onInitialize(async (params: InitializeParams): Promise<InitializeResult> => {
		documents.setInitializeParams(params);
		contextRegistry = new LedgerContextRegistry(connection, documents);
		const result: InitializeResult = {
			capabilities: {
				textDocumentSync: TextDocumentSyncKind.Incremental,
				// Tell the client that this server supports code completion.
				completionProvider: {
					resolveProvider: true,
					triggerCharacters,
				},
				selectionRangeProvider: true,
				// Add definition provider capability
				definitionProvider: true,
				// Add references provider capability
				referencesProvider: true,
				// Add rename provider capability
				renameProvider: {
					prepareProvider: true,
				},
				// Add document links provider capability
				documentLinkProvider: {
					resolveProvider: true,
				},
				// Add document symbol provider capability
				documentSymbolProvider: true,
				// Add hover provider capability
				hoverProvider: true,
				// Add inlay hint provider capability with more detailed configuration
				inlayHintProvider: {
					resolveProvider: false, // We don't need to resolve hints further
				},
				// Add document formatting capability
				documentFormattingProvider: true,
				codeActionProvider: {
					codeActionKinds: ['quickfix'],
				},
				// Add linked editing range provider capability
				linkedEditingRangeProvider: true,
			},
		};
		if (params.capabilities.workspace?.configuration) {
			hasConfigurationCapability = true;
		}
		if (params.capabilities.workspace?.workspaceFolders) {
			hasWorkspaceFolderCapability = true;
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
		optionsManager.setWorkspaceFolders((params.workspaceFolders ?? []).map(folder => folder.uri));
		symbolIndex = new SymbolIndex(documents, trees, symbolStorage, optionsManager);
		symbolIndex.setWorkspaceFolders((params.workspaceFolders ?? []).map(folder => folder.uri));

		// 创建PriceMap实例
		const priceMap = new PriceMap(symbolIndex, trees, documents);

		features.push(new SemanticTokenFeature(documents, trees));
		features.push(new CompletionFeature(documents, trees, symbolIndex));
		features.push(new SelectionRangesFeature(documents, trees));
		features.push(new DefinitionFeature(documents, trees, symbolIndex));
		features.push(new ReferencesFeature(documents, trees, symbolIndex));
		features.push(new FoldingRangeFeature(documents, trees));
		features.push(
			new RenameFeature(documents, trees, symbolIndex, async uri => {
				await ledgerContextsReady;
				return contextRegistry.forDocument(uri);
			}),
		);
		features.push(new DocumentSymbolsFeature(documents, trees));
		features.push(new DocumentLinksFeature(documents, trees));
		features.push(new FormatterFeature(documents, trees));
		features.push(new LinkedEditingRangeFeature(documents, trees));
		result.capabilities.codeActionProvider = {
			codeActionKinds: ['quickfix'],
		};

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
		// CodeLens feature is gated by beancount manager enablement at runtime.
		result.capabilities.codeLensProvider = {
			resolveProvider: true,
		};
		features.push(new CodeLensFeature(documents, trees, beanMgr, codeLensRefreshSupport));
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
			feature.register(connection);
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
		const hoverFeature = features.find(f => f instanceof HoverFeature) as HoverFeature | undefined;
		const applyScopedPriceConfiguration = async (scopeUri: string) => {
			if (!hoverFeature) return;
			const config = await connection.workspace.getConfiguration({ scopeUri, section: 'beanLsp' });
			hoverFeature.setPriceMapMainCurrency(config.mainCurrency ?? '', scopeUri);
			hoverFeature.setPriceMapAllowedCurrencies(config.currencys ?? [], scopeUri);
		};
		const refreshLedgerContexts = async () => {
			const previousContexts = [...contextRegistry.all];
			await contextRegistry.refreshConfiguration();
			const activeContextIds = new Set(contextRegistry.all.map(context => context.id));
			for (const context of previousContexts) {
				if (activeContextIds.has(context.id)) continue;
				sendRuntimeStatus({ mode: 'off', scopeUri: context.workspace.uri, contextId: context.id });
			}
			const folders = await connection.workspace.getWorkspaceFolders() ?? [];
			const workspaceUris = folders.map(folder => folder.uri);
			symbolIndex.setWorkspaceFolders(workspaceUris);
			optionsManager.setWorkspaceFolders(workspaceUris);
			optionsManager.setWorkspaceMainFiles(contextRegistry.all.map(context => ({
				workspaceUri: context.workspace.uri,
				mainFileUri: context.mainFileUri,
			})));
			if (beanMgr instanceof ContextualBeancountManager) beanMgr.reconcileContexts();
			for (const context of contextRegistry.all) {
				await symbolIndex.initFiles([context.mainFileUri]);
				await beanMgr?.setMainFile(context.mainFileUri);
				await applyScopedPriceConfiguration(context.workspace.uri);
				sendRuntimeStatus({
					...beanMgr?.getRuntimeStatus(context.workspace.uri) ?? { mode: 'off' },
					scopeUri: context.workspace.uri,
					contextId: context.id,
				});
			}
		};
		if (hasWorkspaceFolderCapability) {
			connection.workspace.onDidChangeWorkspaceFolders(() => {
				void refreshLedgerContexts();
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
		if (beanMgr) {
			if (contextRegistry.all.length > 0) {
				for (const context of contextRegistry.all) {
					sendRuntimeStatus({
						...beanMgr.getRuntimeStatus(context.workspace.uri),
						scopeUri: context.workspace.uri,
						contextId: context.id,
					});
				}
			} else {
				sendRuntimeStatus({ mode: 'off' });
			}
		} else {
			sendRuntimeStatus({ mode: 'off' });
		}

		connection.onRequest(CustomMessages.QueueInit, async (uris: string[]) => {
			serverLogger.info(`QueueInit ${uris}`);
			await symbolIndex.initFiles(uris);
			await symbolIndex.unleashFiles([]);
		});

		ledgerContextsReady = contextRegistry.initialize();
		await ledgerContextsReady;
		optionsManager.setWorkspaceMainFiles(contextRegistry.all.map(context => ({
			workspaceUri: context.workspace.uri,
			mainFileUri: context.mainFileUri,
		})));
		const mainBeanFile = contextRegistry.all.length === 1 ? contextRegistry.all[0]!.mainFileUri : null;
		serverLogger.info(`mainBeanFile ${mainBeanFile}`);
		let initFiles = documents.beanFiles;

		for (const context of contextRegistry.all) {
			await symbolIndex.initFiles([context.mainFileUri]);
			await beanMgr?.setMainFile?.(context.mainFileUri);
			await applyScopedPriceConfiguration(context.workspace.uri);
			sendRuntimeStatus({
				...beanMgr?.getRuntimeStatus(context.workspace.uri) ?? { mode: 'off' },
				scopeUri: context.workspace.uri,
				contextId: context.id,
			});
			initFiles = initFiles.filter(f => f !== context.mainFileUri);
		}

		await symbolIndex.initFiles(initFiles);
		await symbolIndex.unleashFiles([]);

		if (hasConfigurationCapability) {
			// Register for all configuration changes.
			connection.client.register(DidChangeConfigurationNotification.type, undefined);

			// Get initial configuration for trace server setting and resource-scoped settings
			// Use mainBeanFile as scopeUri if available, otherwise use first workspace folder
			const scopeUri = mainBeanFile || (await connection.workspace.getWorkspaceFolders())?.[0]?.uri;
			const config = await connection.workspace.getConfiguration({
				scopeUri,
				section: 'beanLsp',
			});
			if (config.trace && config.trace.server) {
				const logLevel = mapTraceServerToLogLevel(config.trace.server);
				serverLogger.setLevel(logLevel);
				serverLogger.info(
					`Log level set to ${logLevelToString(logLevel)} (from trace.server: ${config.trace.server})`,
				);
			}

			// Apply main currency setting
			if (config.mainCurrency) {
				const featureWithPriceMap = features.find(f => f instanceof HoverFeature) as HoverFeature;
				if (featureWithPriceMap) {
					featureWithPriceMap.setPriceMapMainCurrency(config.mainCurrency);
					serverLogger.info(`Main currency set to: ${config.mainCurrency}`);
				}
			}

			// Set allowed currencies list
			if (config.currencys !== undefined) {
				const featureWithPriceMap = features.find(f => f instanceof HoverFeature) as HoverFeature;
				if (featureWithPriceMap) {
					featureWithPriceMap.setPriceMapAllowedCurrencies(config.currencys || []);
					if (config.currencys && config.currencys.length > 0) {
						serverLogger.info(`Allowed currencies set to: ${config.currencys.join(', ')}`);
					} else {
						serverLogger.info('No currency restrictions set, all commodities will be used for conversions');
					}
				}
			}

			// Listen for configuration changes
			connection.onDidChangeConfiguration(async _ => {
				if (hasConfigurationCapability) {
					globalEventBus.emit(GlobalEvents.ConfigurationChanged);
					await refreshLedgerContexts();
					// Use mainBeanFile as scopeUri if available
					const mainFile = await documents.getMainBeanFileUri();
					const scopeUri = mainFile || (await connection.workspace.getWorkspaceFolders())?.[0]?.uri;
					const config = await connection.workspace.getConfiguration({
						scopeUri,
						section: 'beanLsp',
					});
					if (config.trace && config.trace.server) {
						const logLevel = mapTraceServerToLogLevel(config.trace.server);
						serverLogger.setLevel(logLevel);
						serverLogger.info(
							`Log level changed to ${
								logLevelToString(logLevel)
							} (from trace.server: ${config.trace.server})`,
						);
					}

					// Update main currency setting
					if (config.mainCurrency !== undefined) {
						const featureWithPriceMap = features.find(f => f instanceof HoverFeature) as HoverFeature;
						if (featureWithPriceMap) {
							featureWithPriceMap.setPriceMapMainCurrency(config.mainCurrency);
							serverLogger.info(`Main currency changed to: ${config.mainCurrency || '(auto)'}`);
						}
					}

					// Update allowed currencies list
					if (config.currencys !== undefined) {
						const featureWithPriceMap = features.find(f => f instanceof HoverFeature) as HoverFeature;
						if (featureWithPriceMap) {
							featureWithPriceMap.setPriceMapAllowedCurrencies(config.currencys || []);
							if (config.currencys && config.currencys.length > 0) {
								serverLogger.info(`Allowed currencies changed to: ${config.currencys.join(', ')}`);
							} else {
								serverLogger.info(
									'Currency restrictions removed, all commodities will be used for conversions',
								);
							}
						}
					}
				}
			});
		}
		if (hasWorkspaceFolderCapability) {
			connection.workspace.onDidChangeWorkspaceFolders(_event => {
				serverLogger.info('Workspace folder change event received.');
			});
		}
	});
}
