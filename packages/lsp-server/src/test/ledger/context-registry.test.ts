import { describe, expect, it, vi } from 'vitest';
import { TextDocument } from 'vscode-languageserver-textdocument';

vi.mock('@bean-lsp/shared', () => ({
	Logger: class {
		debug() {}
		info() {}
		warn() {}
		error() {}
	},
}));

import { LedgerContextRegistry } from '../../common/ledger/context-registry';
import { ContextualBeancountManager } from '../../common/ledger/contextual-beancount-manager';

describe('LedgerContextRegistry', () => {
	it('uses longest workspace URI prefix and keeps source contexts isolated', async () => {
		const folders = [
			{ uri: 'file:///repo', name: 'repo' },
			{ uri: 'file:///repo/nested', name: 'nested' },
		];
		let watchedHandler: ((event: { changes: never[] }) => void) | undefined;
		const connection = {
			onDidChangeWatchedFiles(handler: typeof watchedHandler) {
				watchedHandler = handler;
				return { dispose() {} };
			},
		};
		type DocumentHandler = (event: { document: TextDocument }) => void;
		const handlers: Partial<Record<'open' | 'change' | 'close', DocumentHandler>> = {};
		const files = new Map([
			['file:///repo/main.bean', ''],
			['file:///repo/nested/main.bean', ''],
		]);
		const documents = {
			workspaceFolders: folders,
			refetchBeanFiles: () => Promise.resolve(),
			getMainBeanFileUriFor: vi.fn((scope: string): Promise<string | null> =>
				Promise.resolve(`${scope}/main.bean`)
			),
			getBeanFilesFor: (scope: string) => [`${scope}/main.bean`],
			retrieve: (uri: string) => Promise.resolve(TextDocument.create(uri, 'beancount', 1, files.get(uri) ?? '')),
			isOpen: () => false,
			removeFile: () => true,
			onDidOpen: (handler: DocumentHandler) => {
				handlers.open = handler;
				return { dispose() {} };
			},
			onDidChangeContent: (handler: DocumentHandler) => {
				handlers.change = handler;
				return { dispose() {} };
			},
			onDidClose: (handler: DocumentHandler) => {
				handlers.close = handler;
				return { dispose() {} };
			},
		};

		const registry = new LedgerContextRegistry(connection as never, documents as never);
		await registry.initialize();

		expect(registry.all).toHaveLength(2);
		expect(registry.forDocument('file:///repo/nested/accounts.bean')?.workspace.uri).toBe('file:///repo/nested');
		expect(registry.forDocument('file:///repo/accounts.bean')?.workspace.uri).toBe('file:///repo');
		expect(registry.forDocument('file:///outside.bean')).toBeNull();
		expect(watchedHandler).toBeTypeOf('function');

		const mainUri = 'file:///repo/main.bean';
		const unsaved = TextDocument.create(mainUri, 'beancount', 2, 'unsaved');
		handlers.open?.({ document: unsaved });
		expect(registry.forDocument(mainUri)?.sources.snapshot.files.get(mainUri)?.text).toBe('unsaved');
		files.set(mainUri, 'disk');
		handlers.close?.({ document: unsaved });
		await vi.waitFor(() => {
			expect(registry.forDocument(mainUri)?.sources.snapshot.files.get(mainUri)?.text).toBe('disk');
		});

		const disposeSources = vi.spyOn(registry.forDocument(mainUri)!.sources, 'dispose');
		const disposeRuntime = vi.fn();
		const manager = new ContextualBeancountManager(connection as never, documents as never, registry, () => ({
			setMainFile: vi.fn().mockResolvedValue(undefined),
			dispose: disposeRuntime,
		} as never));
		await manager.setMainFile(mainUri);

		documents.getMainBeanFileUriFor.mockResolvedValueOnce(null);
		await registry.refreshConfiguration();
		manager.reconcileContexts();

		expect(registry.forDocument(mainUri)).toBeNull();
		expect(registry.all.map(context => context.workspace)).toEqual([folders[1]]);
		expect(disposeSources).toHaveBeenCalledOnce();
		expect(disposeRuntime).toHaveBeenCalledOnce();
		expect(registry.needsMainFileRefresh(mainUri)).toBe(true);
		expect(registry.needsMainFileRefresh('file:///repo/accounts.bean')).toBe(false);
		expect(registry.needsMainFileRefresh('file:///repo/nested/main.bean')).toBe(false);
		await registry.refreshConfiguration();
		expect(registry.needsMainFileRefresh(mainUri)).toBe(false);
		expect(registry.forWorkspace(folders[0]!.uri)?.mainFileUri).toBe(mainUri);
		registry.dispose();
	});
});
