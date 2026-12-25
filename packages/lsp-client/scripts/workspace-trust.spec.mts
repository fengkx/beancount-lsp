import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { activate } from '../src/node/extension';
import { setupQueueInit } from '../src/common/client';

const workspace = vi.hoisted(() => ({
	isTrusted: false,
	onDidGrantWorkspaceTrust: vi.fn(),
	createFileSystemWatcher: () => ({ onDidChange: vi.fn() }),
}));
const initialize = vi.hoisted(() => vi.fn());

vi.mock('vscode', () => ({
	workspace,
	commands: { registerCommand: vi.fn() },
	window: { createStatusBarItem: () => ({ show: vi.fn() }) },
	StatusBarAlignment: { Right: 1 },
	Uri: { file: vi.fn(), joinPath: () => ({ fsPath: '/extension' }) },
}));
vi.mock('vscode-languageclient', () => ({ State: {} }));
vi.mock('vscode-languageclient/node', () => ({
	TransportKind: { ipc: 1 },
	LanguageClient: class {
		constructor(_id: string, _name: string, _server: unknown, private options: { initializationOptions(): unknown }) {}
		start() {
			return initialize(this.options.initializationOptions());
		}
		restart() {
			return this.start();
		}
	},
}));
vi.mock('../src/common/llm/tools', () => ({ tools: [] }));
vi.mock('../src/common/client', async (importOriginal) => ({
	...await importOriginal<typeof import('../src/common/client')>(),
	setupLogger: vi.fn(),
	setupStatusBar: vi.fn(),
	setupCustomMessageHandlers: vi.fn(),
	setupConfigurationWatchers: vi.fn(),
	setupQueueInit: vi.fn(),
	setupInlayHints: vi.fn(),
}));

it('restricts the workspace interpreter override', () => {
	const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
	expect(manifest.capabilities.untrustedWorkspaces).toMatchObject({
		supported: 'limited',
		restrictedConfigurations: expect.arrayContaining(['beanLsp.python3Path']),
	});
});

it.each(['during', 'after'])('reinitializes with fresh trust when granted %s startup', async timing => {
	vi.clearAllMocks();
	workspace.isTrusted = false;
	if (timing === 'during') {
		initialize.mockImplementationOnce(() => {
			workspace.isTrusted = true;
		});
	}
	await activate({ subscriptions: [] } as never);
	expect(initialize).toHaveBeenNthCalledWith(1, expect.objectContaining({ workspaceTrusted: false }));
	if (timing === 'after') {
		expect(initialize).toHaveBeenCalledOnce();
		workspace.isTrusted = true;
		await workspace.onDidGrantWorkspaceTrust.mock.calls[0]![0]();
	}
	expect(initialize).toHaveBeenCalledTimes(2);
	expect(initialize).toHaveBeenNthCalledWith(2, expect.objectContaining({ workspaceTrusted: true }));
	expect(setupQueueInit).toHaveBeenCalledTimes(timing === 'during' ? 1 : 2);
});
