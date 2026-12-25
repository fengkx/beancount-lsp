import { afterEach, expect, it, vi } from 'vitest';
import { registerCustomMessageHandlers } from '../common/messages';
import { startServer } from '../common/startServer';

vi.mock('@bean-lsp/shared/parser', () => ({}));
vi.mock('../common/language', () => ({ TreeQuery: {} }));
vi.mock('../common/messages', () => ({ registerCustomMessageHandlers: vi.fn() }));

afterEach(() => {
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

it.each(
	[
		['desktop restricted', true, false, false, false],
		['desktop missing trust', true, false, undefined, false],
		['desktop invalid trust', true, false, 'true', false],
		['desktop trusted', true, false, true, true],
		['standalone legacy', false, false, undefined, true],
		['standalone restricted', false, false, false, false],
		['web restricted', true, true, false, true],
	] as const,
)('%s selects the expected runtime during initialization', async (_, vscode, isBrowser, workspaceTrusted, enabled) => {
	vi.stubGlobal('__VSCODE__', vscode);
	vi.stubGlobal('console', { ...console });
	const onInitialize = vi.fn();
	const connection = {
		console: { log: vi.fn(), info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
		onInitialize,
		onInitialized: vi.fn(),
		onExit: vi.fn(),
		onDidChangeWatchedFiles: vi.fn(),
	};
	const documents = {
		setInitializeParams: vi.fn(),
		all: () => [],
		onDidChangeContent2: vi.fn(),
		onDidChangeContent: vi.fn(),
		onDidOpen: vi.fn(),
	};
	startServer(connection as never, { create: vi.fn(), destroy: vi.fn() }, documents as never, vi.fn(), { isBrowser });
	const result = await onInitialize.mock.calls[0]![0]({
		capabilities: {},
		workspaceFolders: [{ uri: 'file:///one' }, { uri: 'file:///two' }],
		initializationOptions: workspaceTrusted === undefined ? undefined : { workspaceTrusted },
	});
	expect(result.capabilities.completionProvider).toBeDefined();
	expect(result.capabilities.documentFormattingProvider).toBe(true);
	const manager = vi.mocked(registerCustomMessageHandlers).mock.calls[0]![3];
	expect(Boolean(manager)).toBe(enabled);
});
