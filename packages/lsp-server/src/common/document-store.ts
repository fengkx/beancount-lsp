import { CustomMessages, LANGUAGE_ID, Logger } from '@bean-lsp/shared';
import { LRUMapWithDelete as LRUMap } from 'mnemonist';
import {
	Connection,
	Emitter,
	Event,
	InitializeParams,
	Range,
	TextDocumentChangeEvent,
	TextDocumentContentChangeEvent,
	TextDocuments,
	WorkspaceFolder,
	WorkspaceFoldersChangeEvent,
} from 'vscode-languageserver';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { URI, Utils as UriUtils } from 'vscode-uri';
import type Parser from 'web-tree-sitter';
import { getClientConfiguration } from './utils/client-configuration';
import { isUriWithin, normalizeUri } from './utils/workspace-uri';

export interface TextDocumentChange2 {
	document: TextDocument;
	/** True when the client replaced the complete document instead of sending ranges. */
	fullContent: boolean;
	changes: {
		range: Range;
		rangeOffset: number;
		rangeLength: number;
		text: string;
	}[];
	/**
	 * Precomputed sequential tree-sitter edits when all changes in the notification
	 * are incremental (supports both single-change and multi-change edits).
	 */
	sequentialEdits?: Parser.Edit[];
}

export interface AdaptiveDebounceOptions {
	/** Minimum delay in milliseconds. Default: 150 */
	minDelayMs?: number;
	/** Maximum delay in milliseconds. Default: 15 * 1000 */
	maxDelayMs?: number;
	/** Multiplier applied to last handler duration to compute next delay. Default: 2 */
	multiplier?: number;
}

// @ts-expect-error intentionally override the get method to private
export class DocumentStore extends TextDocuments<TextDocument> {
	private readonly _decoder = new TextDecoder();

	private readonly _onDidChangeContent2 = new Emitter<TextDocumentChange2>();
	readonly onDidChangeContent2: Event<TextDocumentChange2> = this._onDidChangeContent2.event;

	private _beanFiles: string[] = [];
	private readonly openUris = new Map<string, string>();
	private _workspaceFolders: WorkspaceFolder[] = [];
	private _initializeParams: InitializeParams | undefined;

	private logger = new Logger('DocumentStore');

	constructor(
		private readonly _connection: Connection,
	) {
		super({
			create: TextDocument.create,
			update: (doc, changes, version) => {
				const event: TextDocumentChange2 = { document: doc, fullContent: false, changes: [] };
				const sequentialEdits: Parser.Edit[] = [];
				let currentDoc = doc;

				for (const change of changes) {
					if (!TextDocumentContentChangeEvent.isIncremental(change)) {
						event.fullContent = true;
						break;
					}
					const rangeOffset = currentDoc.offsetAt(change.range.start);
					const rangeLength = change.rangeLength
						?? currentDoc.offsetAt(change.range.end) - rangeOffset;
					const nextDoc = TextDocument.update(currentDoc, [change], version);
					const newEndPos = nextDoc.positionAt(rangeOffset + change.text.length);
					event.changes.push({
						text: change.text,
						range: change.range,
						rangeOffset,
						rangeLength,
					});
					sequentialEdits.push({
						startPosition: { row: change.range.start.line, column: change.range.start.character },
						oldEndPosition: { row: change.range.end.line, column: change.range.end.character },
						newEndPosition: { row: newEndPos.line, column: newEndPos.character },
						startIndex: rangeOffset,
						oldEndIndex: rangeOffset + rangeLength,
						newEndIndex: rangeOffset + change.text.length,
					});
					currentDoc = nextDoc;
				}

				if (event.fullContent || changes.length === 0) {
					currentDoc = TextDocument.update(doc, changes, version);
				} else {
					event.sequentialEdits = sequentialEdits;
				}
				event.document = currentDoc;
				this._onDidChangeContent2.fire(event);

				return currentDoc;
			},
		});
		this.listen(_connection);
		this.onDidOpen(({ document }) => this.openUris.set(normalizeUri(document.uri), document.uri));
		this.onDidClose(({ document }) => this.openUris.delete(normalizeUri(document.uri)));
	}

	/**
	 * Create an adaptive debounced listener from a source Event.
	 * The debounce delay dynamically adapts to the last handler execution time.
	 */
	private _createAdaptiveDebouncedListener<T>(
		source: Event<T>,
		listener: (e: T) => void | Promise<void>,
		getKey: (e: T) => string,
		options?: AdaptiveDebounceOptions,
	) {
		const minDelay = options?.minDelayMs ?? 150;
		const maxDelay = options?.maxDelayMs ?? 15 * 1000;
		const multiplier = options?.multiplier ?? 2;

		type DebounceState = {
			lastDurationMs: number;
			timer?: ReturnType<typeof setTimeout>;
			latestEvent?: T;
			running: boolean;
		};

		const states = new Map<string, DebounceState>();
		let disposed = false;

		const schedule = (state: DebounceState) => {
			if (state.running) return;
			if (state.timer) clearTimeout(state.timer);
			const delay = Math.max(minDelay, Math.min(maxDelay, state.lastDurationMs));
			state.timer = setTimeout(async () => {
				state.timer = undefined;
				if (disposed || state.latestEvent === undefined) return;

				const event = state.latestEvent;
				state.latestEvent = undefined;
				state.running = true;
				const started = Date.now();
				try {
					await Promise.resolve(listener(event));
				} catch (err) {
					this.logger.debug(`adaptive debounced listener error: ${String(err)}`);
				} finally {
					const duration = Date.now() - started;
					state.lastDurationMs = Math.max(
						minDelay,
						Math.min(maxDelay, Math.floor(duration * multiplier)),
					);
					state.running = false;
					if (!disposed && state.latestEvent !== undefined) {
						schedule(state);
					}
				}
			}, delay);
		};

		const subscription = source(e => {
			const key = getKey(e);
			let state = states.get(key);
			if (!state) {
				state = {
					lastDurationMs: minDelay,
					running: false,
				};
				states.set(key, state);
			}
			state.latestEvent = e;
			schedule(state);
		});

		return {
			dispose: () => {
				disposed = true;
				for (const state of states.values()) {
					if (state.timer) clearTimeout(state.timer);
				}
				states.clear();
				// subscription is a Disposable-like with dispose()
				(subscription as unknown as { dispose: () => void }).dispose();
			},
		};
	}

	/**
	 * Debounced content change listener using the base TextDocuments onDidChangeContent.
	 * The debounce delay is adapted from the handler execution time.
	 */
	onDidChangeContentDebounced(
		listener: (e: TextDocumentChangeEvent<TextDocument>) => void | Promise<void>,
		options?: AdaptiveDebounceOptions,
	) {
		return this._createAdaptiveDebouncedListener(
			this.onDidChangeContent as unknown as Event<TextDocumentChangeEvent<TextDocument>>,
			listener,
			e => e.document.uri,
			options,
		);
	}

	public setInitializeParams(initializeParams: InitializeParams) {
		this._initializeParams = initializeParams;
		this._workspaceFolders = initializeParams.workspaceFolders ?? [];
		if (this._workspaceFolders.length === 0 && initializeParams.rootUri) {
			const uri = initializeParams.rootUri;
			this._workspaceFolders = [{ uri, name: UriUtils.basename(URI.parse(uri)) }];
		}
	}

	get workspaceFolders(): readonly WorkspaceFolder[] {
		return this._workspaceFolders;
	}

	updateWorkspaceFolders(event: WorkspaceFoldersChangeEvent): void {
		const folders = new Map(this._workspaceFolders.map(folder => [folder.uri, folder]));
		for (const folder of event.removed) folders.delete(folder.uri);
		for (const folder of event.added) folders.set(folder.uri, folder);
		this._workspaceFolders = [...folders.values()];
	}

	private readonly _documentsCache = new LRUMap<string, TextDocument>(200);

	async refetchBeanFiles(workspaceFolder?: WorkspaceFolder): Promise<void> {
		// Check if client supports ListBeanFile capability
		// @ts-expect-error customMessage is not part of the protocol
		if (!this._initializeParams?.capabilities?.customMessage?.[CustomMessages.ListBeanFile]) {
			const folders = workspaceFolder
				? [workspaceFolder]
				: this.workspaceFolders;
			if (folders.length === 0) {
				this._beanFiles = [];
				return;
			}
			const files = await Promise.all(folders.map(folder => this.fallbackListBeanFiles(folder)));
			this._beanFiles = [...new Set(files.flat())];
			return;
		}

		const files = await this._connection.sendRequest<string[]>(
			CustomMessages.ListBeanFile,
			workspaceFolder ? { workspaceUri: workspaceFolder.uri } : undefined,
		);
		this._beanFiles = workspaceFolder
			? files.filter(uri => isUriWithin(uri, workspaceFolder.uri))
			: files;
	}

	protected async fallbackListBeanFiles(_workspaceFolder: WorkspaceFolder): Promise<string[]> {
		this.logger.warn('Client does not support ListBeanFile capability');
		return this.all().map(doc => doc.uri);
	}

	get beanFiles(): string[] {
		const files = new Map(this._beanFiles.map(uri => [normalizeUri(uri), uri]));
		for (const [key, uri] of this.openUris) {
			if (
				files.has(key)
				|| (/\.bean(count)?$/.test(uri) && this.workspaceFolders.some(folder => isUriWithin(uri, folder.uri)))
			) {
				files.set(key, uri);
			}
		}
		return [...files.values()];
	}

	getBeanFilesFor(workspaceUri: string): string[] {
		return this.beanFiles.filter(uri => isUriWithin(uri, workspaceUri));
	}

	private override get(uri: string): TextDocument | undefined {
		const openUri = this.openUris.get(normalizeUri(uri));
		return super.get(openUri ?? uri);
	}

	public isOpen(uri: string): boolean {
		return this.get(uri) !== undefined;
	}

	async retrieve(uri: string): Promise<TextDocument> {
		const result = this.get(uri);
		if (result) {
			return result;
		}

		const key = normalizeUri(uri);
		let cached = this._documentsCache.get(key);

		if (!cached) {
			cached = await this._requestDocument(uri);
			// A buffer may have opened while the disk read was in flight.
			const opened = this.get(uri);
			if (opened) return opened;
			this._documentsCache.set(key, cached);
		}
		return cached;
	}

	private async _requestDocument(uri: string): Promise<TextDocument> {
		const reply = await this.fileRead(uri);
		const bytes = new Uint8Array(reply);
		return TextDocument.create(uri, LANGUAGE_ID, 1, this._decoder.decode(bytes));
	}

	private async fileRead(uri: string): Promise<ArrayBuffer> {
		// Check if client supports FileRead capability
		// @ts-expect-error customMessage is not part of the protocol
		if (!this._initializeParams?.capabilities?.customMessage?.[CustomMessages.FileRead]) {
			return this.fallbackFileRead(uri);
		}
		return this._connection.sendRequest<ArrayBuffer>(CustomMessages.FileRead, uri);
	}

	protected async fallbackFileRead(_uri: string): Promise<ArrayBuffer> {
		this.logger.warn('Client does not support FileRead capability');
		return new ArrayBuffer(0);
	}

	removeFile(uri: string): boolean {
		return this._documentsCache.delete(normalizeUri(uri));
	}

	public async getWorkspaceFolderFor(scopeUri?: string): Promise<WorkspaceFolder | null> {
		const workspace = this.workspaceFolders;
		if (workspace.length === 0) {
			return null;
		}
		if (!scopeUri) {
			return workspace.length === 1 ? workspace[0]! : null;
		}
		return workspace
			.filter(folder => isUriWithin(scopeUri, folder.uri))
			.sort((left, right) => normalizeUri(right.uri).length - normalizeUri(left.uri).length)[0] ?? null;
	}

	public async getMainBeanFileUriFor(scopeUri?: string): Promise<string | null> {
		const workspaceFolder = await this.getWorkspaceFolderFor(scopeUri);
		if (!workspaceFolder) return null;
		const rootUri = workspaceFolder.uri;

		const config = await getClientConfiguration(this._connection, { scopeUri: rootUri, section: 'beanLsp' });
		const mainFile = typeof config.mainBeanFile === 'string' && config.mainBeanFile
			? config.mainBeanFile
			: undefined;
		const mainUri = UriUtils.joinPath(URI.parse(rootUri), mainFile ?? 'main.bean').toString();
		const openMainUri = this.openUris.get(mainUri);
		if (openMainUri) return openMainUri;

		if (this._beanFiles.includes(mainUri)) return mainUri;
		return this._beanFiles.find(uri => normalizeUri(uri) === mainUri) ?? (mainFile ? mainUri : null);
	}

	public async getMainBeanFileUri(): Promise<string | null> {
		return this.getMainBeanFileUriFor();
	}
}
