import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Connection, DidChangeTextDocumentParams, DidOpenTextDocumentParams } from 'vscode-languageserver';

vi.mock('@bean-lsp/shared', () => ({
	CustomMessages: {
		FileRead: 'beanLsp/fileRead',
		ListBeanFile: 'beanLsp/listBeanFile',
	},
	LANGUAGE_ID: 'beancount',
	Logger: class {
		debug() {}
		warn() {}
		info() {}
	},
}));

import { DocumentStore } from '../../common/document-store';

function createWorkspaceStore(files: string[] = []) {
	const disposable = { dispose() {} };
	const onDidOpenTextDocument = vi.fn((_handler: (params: DidOpenTextDocumentParams) => void) => disposable);
	const connection = {
		onDidOpenTextDocument,
		onDidChangeTextDocument: () => disposable,
		onDidCloseTextDocument: () => disposable,
		onWillSaveTextDocument: () => disposable,
		onWillSaveTextDocumentWaitUntil: () => disposable,
		onDidSaveTextDocument: () => disposable,
		workspace: { getConfiguration: vi.fn().mockResolvedValue(null) },
	} as unknown as Connection;
	class WorkspaceStore extends DocumentStore {
		protected override fallbackListBeanFiles(): Promise<string[]> {
			return Promise.resolve(files);
		}
	}
	const store = new WorkspaceStore(connection);
	return { store, didOpen: onDidOpenTextDocument.mock.calls[0]![0] };
}

describe('DocumentStore', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it.each([{ folders: undefined }, { folders: null }, { folders: [] }])(
		'uses the legacy root URI and tracks workspace folder notifications for $folders',
		async ({ folders }) => {
			const { store } = createWorkspaceStore();
			const parent = { uri: 'file:///ledger', name: 'ledger' };
			const nested = { uri: 'file:///ledger/nested', name: 'nested' };
			store.setInitializeParams({
				processId: null,
				rootUri: parent.uri,
				workspaceFolders: folders,
				capabilities: {},
			});

			expect(store.workspaceFolders).toEqual([parent]);
			store.updateWorkspaceFolders({ added: [nested], removed: [] });
			expect(await store.getWorkspaceFolderFor(`${nested.uri}/accounts.bean`)).toEqual(nested);
			store.updateWorkspaceFolders({ added: [], removed: [nested] });
			expect(await store.getWorkspaceFolderFor(`${nested.uri}/accounts.bean`)).toEqual(parent);
		},
	);

	it('uses explicit workspace folders in preference to the legacy root URI', () => {
		const { store } = createWorkspaceStore();
		const folder = { uri: 'file:///workspace', name: 'workspace' };
		store.setInitializeParams({
			processId: null,
			rootUri: 'file:///legacy',
			workspaceFolders: [folder],
			capabilities: {},
		});
		expect(store.workspaceFolders).toEqual([folder]);
	});

	it.each([
		['file:///c%3A/ledger', 'file:///C:/ledger'],
		['file:///tmp/ledger%402026', 'file:///tmp/ledger@2026'],
		['file:///tmp/a%2Bb', 'file:///tmp/a+b'],
		['file:///tmp/a%20%281%29', 'file:///tmp/a%20(1)'],
	])('finds a default main ledger when %s and %s identify the same folder', async (rootUri, fileRoot) => {
		const uri = `${fileRoot}/main.bean`;
		const initializeParams = { processId: null, rootUri, capabilities: {} };
		const { store: diskStore } = createWorkspaceStore([uri]);
		diskStore.setInitializeParams(initializeParams);
		await diskStore.refetchBeanFiles();
		expect(diskStore.getBeanFilesFor(rootUri)).toEqual([uri]);
		expect(await diskStore.getMainBeanFileUriFor(uri)).toBe(uri);

		const { store: editorStore, didOpen } = createWorkspaceStore();
		editorStore.setInitializeParams(initializeParams);
		expect(await editorStore.getMainBeanFileUri()).toBeNull();
		didOpen({ textDocument: { uri, languageId: 'beancount', version: 1, text: '; unsaved' } });
		const mainUri = await editorStore.getMainBeanFileUriFor(uri);
		expect(mainUri).toBe(uri);
		expect((await editorStore.retrieve(mainUri!)).getText()).toBe('; unsaved');
	});

	it('prefers an open buffer over a differently encoded disk URI', async () => {
		const rootUri = 'file:///tmp/a%2Bb';
		const disk = 'file:///tmp/a+b/main.bean';
		const uri = `${rootUri}/main.bean`;
		const { store, didOpen } = createWorkspaceStore([disk]);
		store.setInitializeParams({ processId: null, rootUri, capabilities: {} });
		await store.refetchBeanFiles();
		didOpen({ textDocument: { uri, languageId: 'beancount', version: 2, text: '; edited' } });

		expect(store.beanFiles).toEqual([uri]);
		expect(store.isOpen(disk)).toBe(true);
		expect((await store.retrieve(disk)).getText()).toBe('; edited');
		expect(await store.getMainBeanFileUri()).toBe(uri);
	});

	it('debounces content changes independently for each document', async () => {
		vi.useFakeTimers();

		let didOpen: ((params: DidOpenTextDocumentParams) => void) | undefined;
		let didChange: ((params: DidChangeTextDocumentParams) => void) | undefined;
		const disposable = { dispose() {} };
		const connection = {
			onDidOpenTextDocument(handler: (params: DidOpenTextDocumentParams) => void) {
				didOpen = handler;
				return disposable;
			},
			onDidChangeTextDocument(handler: (params: DidChangeTextDocumentParams) => void) {
				didChange = handler;
				return disposable;
			},
			onDidCloseTextDocument: () => disposable,
			onWillSaveTextDocument: () => disposable,
			onWillSaveTextDocumentWaitUntil: () => disposable,
			onDidSaveTextDocument: () => disposable,
		} as unknown as Connection;

		const store = new DocumentStore(connection);
		const validatedUris: string[] = [];
		const subscription = store.onDidChangeContentDebounced(
			event => {
				validatedUris.push(event.document.uri);
			},
			{ minDelayMs: 10, maxDelayMs: 10, multiplier: 1 },
		);

		const firstUri = 'file:///first.bean';
		const secondUri = 'file:///second.bean';
		didOpen?.({
			textDocument: { uri: firstUri, languageId: 'beancount', version: 1, text: '' },
		});
		didOpen?.({
			textDocument: { uri: secondUri, languageId: 'beancount', version: 1, text: '' },
		});
		await vi.advanceTimersByTimeAsync(10);
		validatedUris.length = 0;

		didChange?.({
			textDocument: { uri: firstUri, version: 2 },
			contentChanges: [{
				range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
				text: 'first',
			}],
		});
		didChange?.({
			textDocument: { uri: secondUri, version: 2 },
			contentChanges: [{
				range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
				text: 'second',
			}],
		});

		await vi.advanceTimersByTimeAsync(10);

		expect(validatedUris).toHaveLength(2);
		expect(new Set(validatedUris)).toEqual(new Set([firstUri, secondUri]));
		subscription.dispose();
	});

	it('publishes the updated document for whole-content replacements', () => {
		let didOpen: ((params: DidOpenTextDocumentParams) => void) | undefined;
		let didChange: ((params: DidChangeTextDocumentParams) => void) | undefined;
		const disposable = { dispose() {} };
		const connection = {
			onDidOpenTextDocument(handler: (params: DidOpenTextDocumentParams) => void) {
				didOpen = handler;
				return disposable;
			},
			onDidChangeTextDocument(handler: (params: DidChangeTextDocumentParams) => void) {
				didChange = handler;
				return disposable;
			},
			onDidCloseTextDocument: () => disposable,
			onWillSaveTextDocument: () => disposable,
			onWillSaveTextDocumentWaitUntil: () => disposable,
			onDidSaveTextDocument: () => disposable,
		} as unknown as Connection;
		const store = new DocumentStore(connection);
		const events: Array<{ text: string; fullContent: boolean }> = [];
		store.onDidChangeContent2(event => {
			events.push({ text: event.document.getText(), fullContent: event.fullContent });
		});
		const uri = 'file:///whole.bean';
		didOpen?.({ textDocument: { uri, languageId: 'beancount', version: 1, text: 'before' } });
		didChange?.({
			textDocument: { uri, version: 2 },
			contentChanges: [{ text: 'after' }],
		});

		expect(events).toEqual([{ text: 'after', fullContent: true }]);
	});
});
