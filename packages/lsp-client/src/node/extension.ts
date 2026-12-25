import { RESTART_LANGUAGE_SERVER_COMMAND } from '@bean-lsp/shared/constraint/command';
import * as vscode from 'vscode';
import { LanguageClient, type ServerOptions, TransportKind } from 'vscode-languageclient/node';
import {
	clientLogger,
	createClientOptions,
	setupConfigurationWatchers,
	setupCustomMessageHandlers,
	setupInlayHints,
	setupLLMFeatures,
	setupLogger,
	setupQueueInit,
	setupStatusBar,
} from '../common/client';
import type { ExtensionContext } from '../common/types';
import { resolveWebTreeSitterWasmPath } from '../common/utils';
let client: LanguageClient;
let statusBarItem: vscode.StatusBarItem;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
	// Initialize logger
	setupLogger();

	// Create status bar item
	statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
	statusBarItem.text = '$(sync~spin) Beancount: Initializing...';
	statusBarItem.show();
	context.subscriptions.push(statusBarItem);

	// The server is implemented in node
	const serverModule = vscode.Uri.joinPath(vscode.Uri.file(context.extensionPath), 'server', 'node.js').fsPath;

	// If the extension is launched in debug mode then the debug server options are used
	// Otherwise the run options are used
	const debugOptions = { execArgv: ['--nolazy', '--inspect=6009'] };

	const serverOptions: ServerOptions = {
		run: { module: serverModule, transport: TransportKind.ipc },
		debug: {
			module: serverModule,
			transport: TransportKind.ipc,
			options: debugOptions,
		},
	};

	// Resolve the web-tree-sitter.wasm path
	const webTreeSitterWasmPath = resolveWebTreeSitterWasmPath(context);

	// Options to control the language client
	const clientOptions = createClientOptions({
		webTreeSitterWasmPath,
		globalStorageUri: context.globalStorageUri,
		extensionUri: context.extensionUri,
	});

	// Create the language client and start the client.
	client = new LanguageClient(
		'beanLsp',
		'BeanCount Language Server',
		serverOptions,
		clientOptions,
	);

	// Create the extension context object
	const extensionContext: ExtensionContext<'node'> = {
		context,
		client,
		statusBarItem,
	};

	// Set up status bar updates
	setupStatusBar(extensionContext);

	// Set up custom message handlers
	setupCustomMessageHandlers(extensionContext);

	// Set up configuration watchers
	setupConfigurationWatchers(extensionContext);

	const trustedAtStart = vscode.workspace.isTrusted;
	await client.start();

	const restart = async () => {
		await client.restart();
		await setupQueueInit(extensionContext);
	};
	context.subscriptions.push(
		vscode.commands.registerCommand(RESTART_LANGUAGE_SERVER_COMMAND, async () => {
			vscode.window.showInformationMessage('Restarting Beancount Language Server...');
			await restart();
		}),
		vscode.workspace.onDidGrantWorkspaceTrust(async () => {
			try {
				await restart();
			} catch (error) {
				clientLogger.error(`Failed to restart after workspace trust was granted: ${error}`);
				vscode.window.showErrorMessage(
					'Failed to enable Beancount runtime. Restart the language server to retry.',
				);
			}
		}),
	);

	// Trust may have been granted while the first server was starting.
	if (!trustedAtStart && vscode.workspace.isTrusted) {
		await restart();
	} else {
		void setupQueueInit(extensionContext);
	}

	// Setup inlay hints
	setupInlayHints(extensionContext);

	setupLLMFeatures(extensionContext);

	// Log when the extension is activated
	clientLogger.info('Beancount LSP extension is now active');
}

export function deactivate(): Promise<void> {
	if (!client) {
		return Promise.resolve();
	}
	return client.stop();
}
