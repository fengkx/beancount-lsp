import { glob } from 'fast-glob';
import { constants } from 'node:fs';
import { access, lstat, readdir, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createConnection, ProposedFeatures } from 'vscode-languageserver/node';
import { URI } from 'vscode-uri';
import { DocumentStore } from '../common/document-store';
import { ServerOptions, startServer } from '../common/startServer';
import { beananagerFactory } from './beancount-manager';
import { factory } from './storage';

class DocumentStoreInNode extends DocumentStore {
	protected override async fallbackListBeanFiles(workspaceFolder: { uri: string }): Promise<string[]> {
		const workspacePath = URI.parse(workspaceFolder.uri).fsPath;
		const files = await glob('**/*.{bean,beancount}', {
			cwd: workspacePath,
			ignore: ['.venv/**', '**/*.log', '**/*.tmp', '**/*.tmp.*', '**/*.tmp.*.*', '**/*.pyc'],
			absolute: true,
		});
		return files.map((p) => pathToFileURL(p).toString());
	}

	protected override async fallbackListDocumentFiles(directoryUri: string): Promise<string[]> {
		if (URI.parse(directoryUri).scheme !== 'file') return [];
		try {
			const directory = new URL(directoryUri);
			await access(directory, constants.W_OK);
			const entries = await readdir(directory, { withFileTypes: true });
			return entries.filter(entry => entry.isFile()).map(entry => entry.name);
		} catch (error) {
			if (
				['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EROFS'].includes((error as NodeJS.ErrnoException).code ?? '')
			) return [];
			throw error;
		}
	}

	protected override async fallbackFindDocumentConflict(uris: string[]): Promise<string | null> {
		for (const uri of uris) {
			try {
				await lstat(new URL(uri));
				return uri;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
			}
		}
		return null;
	}

	protected override async fallbackFileRead(uri: string): Promise<ArrayBuffer> {
		const buffer = await readFile(new URL(uri));
		const ab = new ArrayBuffer(buffer.byteLength);
		new Uint8Array(ab).set(buffer);
		return ab;
	}
}

// Create a connection for the server, using Node's IPC as a transport.
// Also include all preview / proposed LSP features.
const connection = createConnection(ProposedFeatures.all);

// Server options - will be populated by the initialization options in startServer
const serverOptions: ServerOptions = {
	isBrowser: false,
};

const documents = new DocumentStoreInNode(connection);
// Start the server with the options
startServer(connection, factory, documents, beananagerFactory, serverOptions);

// Listen on the connection
connection.listen();
