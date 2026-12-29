import { ErrorCodes, RenameFile, ResponseError } from 'vscode-languageserver';
import { URI, Utils as UriUtils } from 'vscode-uri';
import type { DocumentStore } from '../document-store';
import type { Trees } from '../trees';
import { getRecoverableTopLevelNodes } from '../utils/top-level-nodes';

function resolveDocumentsDirectory(main: URI, path: string): URI {
	if (main.scheme === 'file' && /^(?:[a-z]:[\\/]|\\\\)/i.test(path)) {
		return URI.file(path.replaceAll('\\', '/'));
	}

	const isWindows = main.scheme === 'file' && (main.authority || /^\/[a-z]:\//i.test(main.path));
	const normalized = isWindows ? path.replaceAll('\\', '/') : path;
	return UriUtils.resolvePath(UriUtils.dirname(main), normalized);
}

function isDatedDocument(name: string): boolean {
	const prefix = /^(\d{4}-\d{2}-\d{2})./u.exec(name)?.[1];
	if (!prefix || prefix.startsWith('0000-')) return false;

	const date = new Date(`${prefix}T00:00:00Z`);
	return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === prefix;
}

function isAccountPathSegment(value: string): boolean {
	return /^[\p{L}\p{N}-]+$/u.test(value);
}

export async function planDocumentRenames(
	documents: DocumentStore,
	trees: Trees,
	mainFileUri: string,
	oldName: string,
	newName: string,
): Promise<RenameFile[]> {
	const roots = await trees.withParseTree(mainFileUri, tree => {
		const main = URI.parse(mainFileUri);
		const directories = new Set<string>();
		for (const node of getRecoverableTopLevelNodes(tree, 'option')) {
			if (node.childForFieldName('key')?.text !== '"documents"') continue;
			const value = node.childForFieldName('value');
			if (!value || value.hasError() || !value.text.endsWith('"')) continue;
			const path = value.text.slice(1, -1).replace(/\\(["\\])/g, '$1');
			directories.add(resolveDocumentsDirectory(main, path).toString());
		}
		return directories;
	});
	if (!roots?.size) return [];

	const oldParts = oldName.split(':');
	const newParts = newName.split(':');
	if (!oldParts.every(isAccountPathSegment)) return [];

	const renames = new Map<string, RenameFile>();
	for (const root of roots) {
		const oldDirectory = UriUtils.joinPath(URI.parse(root), ...oldParts);
		const files = (await documents.listDocumentFiles(oldDirectory.toString())).filter(isDatedDocument);
		if (files.length === 0) continue;
		if (!newParts.every(isAccountPathSegment)) {
			throw new ResponseError(ErrorCodes.InvalidParams, 'Invalid account name for a document folder');
		}

		const newDirectory = UriUtils.joinPath(URI.parse(root), ...newParts);
		for (const name of files) {
			if (name.includes('/')) continue;
			const oldUri = UriUtils.joinPath(oldDirectory, name).toString();
			const newUri = UriUtils.joinPath(newDirectory, name).toString();
			if (oldUri !== newUri) renames.set(oldUri, RenameFile.create(oldUri, newUri, { overwrite: false }));
		}
	}
	if (renames.size === 0) return [];

	const moves = [...renames.values()];
	const conflict = await documents.findDocumentConflict(moves.map(move => move.newUri));
	if (conflict) {
		throw new ResponseError(
			ErrorCodes.InvalidParams,
			`Cannot rename account because a document already exists at ${URI.parse(conflict).path}`,
		);
	}
	return moves;
}
