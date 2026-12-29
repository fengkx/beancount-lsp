import { Logger } from '@bean-lsp/shared';
import * as lsp from 'vscode-languageserver';
import { ErrorCodes, ResponseError } from 'vscode-languageserver';
import { URI } from 'vscode-uri';
import { DocumentStore } from '../document-store';
import type { LedgerSourceContext } from '../ledger/context-registry';
import { Trees } from '../trees';
import { DefinitionFeature } from './definitions';
import * as positionUtils from './position-utils';
import { ReferencesFeature } from './references';
import { planDocumentRenames } from './rename-documents';
import { SymbolIndex } from './symbol-index';

// Create a logger for the rename module
const logger = new Logger('rename');
type RenameTargetKind = 'account' | 'commodity' | 'tag' | 'link' | 'payee' | 'narration';

/**
 * Provides rename functionality for the Beancount Language Server.
 * This feature handles renaming symbols (accounts, commodities, tags, etc.) across files.
 */
export class RenameFeature {
	private references: ReferencesFeature;
	private definitions: DefinitionFeature;

	constructor(
		private readonly documents: DocumentStore,
		private readonly trees: Trees,
		readonly symbolIndex: SymbolIndex,
		private readonly findLedger?: (uri: string) => Promise<LedgerSourceContext | null>,
	) {
		// Create a references feature to use for finding all references
		this.references = new ReferencesFeature(documents, trees, symbolIndex);
		// Create a definitions feature to use for finding definitions
		this.definitions = new DefinitionFeature(documents, trees, symbolIndex);
	}

	/**
	 * Registers the rename handlers with the language server connection
	 */
	register(connection: lsp.Connection): void {
		connection.onPrepareRename((params) => this.onPrepareRename(params));
		connection.onRenameRequest((params) => this.onRename(params));
	}

	/**
	 * Validates if the symbol at the current position can be renamed
	 */
	private async onPrepareRename(
		params: lsp.PrepareRenameParams,
	): Promise<lsp.Range | { range: lsp.Range; placeholder: string } | null> {
		logger.debug(`Prepare rename requested at position: ${JSON.stringify(params.position)}`);

		const document = await this.documents.retrieve(params.textDocument.uri);
		if (!document) {
			logger.warn(`Document not found: ${params.textDocument.uri}`);
			return null;
		}

		// Get range at position first - we'll use it to extract the exact text
		const range = await positionUtils.getRangeAtPosition(this.trees, document, params.position);

		// Get exact text from document at this range
		const textAtRange = document.getText(range);

		// Get relevant symbol at position using helper methods
		// Check for account at position
		const accountAtPosition = await positionUtils.getAccountAtPosition(this.trees, document, params.position);
		if (accountAtPosition) {
			logger.debug(`Found renamable account at position: ${accountAtPosition}`);
			return {
				range,
				placeholder: textAtRange, // Use exact text from document
			};
		}

		// Check for commodity at position
		const commodityAtPosition = await positionUtils.getCommodityAtPosition(this.trees, document, params.position);
		if (commodityAtPosition) {
			logger.debug(`Found renamable commodity at position: ${commodityAtPosition}`);
			return {
				range,
				placeholder: textAtRange, // Use exact text from document
			};
		}

		// Check for tag at position
		const tagAtPosition = await positionUtils.getTagAtPosition(this.trees, document, params.position);
		if (tagAtPosition) {
			logger.debug(`Found renamable tag at position: ${tagAtPosition}`);
			return {
				range,
				placeholder: textAtRange, // Use exact text from document
			};
		}

		// Check for link at position
		const linkAtPosition = await positionUtils.getLinkAtPosition(this.trees, document, params.position);
		if (linkAtPosition) {
			logger.debug(`Found renamable link at position: ${linkAtPosition}`);
			return {
				range,
				placeholder: textAtRange, // Use exact text from document
			};
		}

		// Check for payee at position
		const payeeAtPosition = await positionUtils.getPayeeAtPosition(this.trees, document, params.position);
		if (payeeAtPosition) {
			logger.debug(`Found renamable payee at position: ${payeeAtPosition}`);
			return {
				range,
				placeholder: textAtRange, // Use exact text from document
			};
		}

		// Check for narration at position
		const narrationAtPosition = await positionUtils.getNarrationAtPosition(this.trees, document, params.position);
		if (narrationAtPosition) {
			logger.debug(`Found renamable narration at position: ${narrationAtPosition}`);
			return {
				range,
				placeholder: textAtRange, // Use exact text from document
			};
		}

		logger.debug('No renamable symbol found at the current position');
		return null;
	}

	/**
	 * Handles the actual rename request
	 */
	private async onRename(
		params: lsp.RenameParams,
	): Promise<lsp.WorkspaceEdit | null> {
		logger.debug(`Rename requested at position: ${JSON.stringify(params.position)} to "${params.newName}"`);

		const document = await this.documents.retrieve(params.textDocument.uri);
		if (!document) {
			logger.warn(`Document not found: ${params.textDocument.uri}`);
			return null;
		}

		const target = await this.detectRenameTargetKind(document, params.position);
		if (!target) {
			logger.warn('No renamable symbol found for rename request');
			return null;
		}
		this.validateNewName(target.kind, params.newName, target.rawText);
		const replacementText = params.newName;

		// Step 1: Get all references using the ReferencesFeature
		const referencesParams: lsp.ReferenceParams = {
			textDocument: params.textDocument,
			position: params.position,
			context: { includeDeclaration: true },
		};

		const references = await this.references.onReferences(referencesParams) || [];

		// Step 2: Get all definitions using the DefinitionFeature
		const definitionParams: lsp.DefinitionParams = {
			textDocument: params.textDocument,
			position: params.position,
		};

		// Get the definitions - they might be returned as a single location or an array
		const definitionResult = await this.definitions.getDefinition(definitionParams, true);
		let definitions: lsp.Location[] = [];

		// Handle different possible return types from onDefinition
		if (definitionResult) {
			if (Array.isArray(definitionResult)) {
				definitions = definitionResult;
			} else {
				// Single location
				definitions = [definitionResult];
			}
		}

		// Step 3: Combine references and definitions, ensuring no duplicates
		// Helper function to generate a unique key for a location
		const getLocationKey = (loc: lsp.Location): string => {
			return `${loc.uri}:${loc.range.start.line}:${loc.range.start.character}:${loc.range.end.line}:${loc.range.end.character}`;
		};

		const allLocations: lsp.Location[] = [...references];
		// Create a Set to track existing locations for O(1) lookup
		const locationKeys = new Set<string>();
		for (const ref of references) {
			locationKeys.add(getLocationKey(ref));
		}

		// Add definitions that aren't already in the references
		for (const def of definitions) {
			const key = getLocationKey(def);
			if (!locationKeys.has(key)) {
				locationKeys.add(key);
				allLocations.push(def);
			}
		}

		if (allLocations.length === 0) {
			logger.warn('No references or definitions found for renaming');
			return null;
		}

		// Step 4: Create the edit map (same as before)
		const editsMap = new Map<string, lsp.TextEdit[]>();

		// Create text edits for all locations (references and definitions)
		allLocations.forEach(location => {
			const uri = location.uri;
			if (!editsMap.has(uri)) {
				editsMap.set(uri, []);
			}

			const edits = editsMap.get(uri)!;
			edits.push({
				range: location.range,
				newText: replacementText,
			});
		});

		// Convert the map to the LSP-required format
		const changes: { [uri: string]: lsp.TextEdit[] } = {};
		editsMap.forEach((edits, uri) => {
			changes[uri] = edits;
		});

		logger.debug(
			`Rename will update ${
				Object.keys(changes).length
			} files and ${allLocations.length} occurrences (${references.length} references, ${definitions.length} definitions)`,
		);
		const fileRenames = target.kind === 'account' && target.currentName !== replacementText
				&& this.documents.supportsDocumentRename
			? await this.planAccountDocumentRenames(document.uri, target.currentName, replacementText)
			: [];

		this.invalidateAffectedUris(Object.keys(changes));
		if (fileRenames.length === 0) return { changes };

		return {
			// A failed resource operation must precede any ledger text edits.
			documentChanges: [
				...fileRenames,
				...Array.from(editsMap, ([uri, edits]) => lsp.TextDocumentEdit.create({ uri, version: null }, edits)),
			],
		};
	}

	private async planAccountDocumentRenames(uri: string, oldName: string, newName: string): Promise<lsp.RenameFile[]> {
		const context = await this.findLedger?.(uri);
		if (!context?.sources.snapshot.reachableUris.has(URI.parse(uri).toString())) return [];
		return planDocumentRenames(this.documents, this.trees, context.mainFileUri, oldName, newName);
	}

	private invalidateAffectedUris(uris: string[]): void {
		for (const uri of uris) {
			this.documents.removeFile(uri);
			this.trees.invalidateCache(uri);
			logger.debug(`Invalidated rename-affected caches for ${uri}`);
		}
	}

	private async detectRenameTargetKind(
		document: import('vscode-languageserver-textdocument').TextDocument,
		position: lsp.Position,
	): Promise<{ kind: RenameTargetKind; currentName: string; rawText: string } | null> {
		const range = await positionUtils.getRangeAtPosition(this.trees, document, position);
		const rawText = document.getText(range);
		const accountAtPosition = await positionUtils.getAccountAtPosition(this.trees, document, position);
		if (accountAtPosition) return { kind: 'account', currentName: accountAtPosition, rawText };

		const commodityAtPosition = await positionUtils.getCommodityAtPosition(this.trees, document, position);
		if (commodityAtPosition) return { kind: 'commodity', currentName: commodityAtPosition, rawText };

		const tagAtPosition = await positionUtils.getTagAtPosition(this.trees, document, position);
		if (tagAtPosition) return { kind: 'tag', currentName: tagAtPosition, rawText };

		const linkAtPosition = await positionUtils.getLinkAtPosition(this.trees, document, position);
		if (linkAtPosition) return { kind: 'link', currentName: linkAtPosition, rawText };

		const payeeAtPosition = await positionUtils.getPayeeAtPosition(this.trees, document, position);
		if (payeeAtPosition) return { kind: 'payee', currentName: payeeAtPosition, rawText };

		const narrationAtPosition = await positionUtils.getNarrationAtPosition(this.trees, document, position);
		if (narrationAtPosition) return { kind: 'narration', currentName: narrationAtPosition, rawText };

		return null;
	}

	private validateNewName(kind: RenameTargetKind, newName: string, rawSelectedText: string): void {
		if (!newName || newName.trim().length === 0) {
			throw new ResponseError(ErrorCodes.InvalidParams, 'Rename target cannot be empty');
		}
		if (/\r|\n/.test(newName)) {
			throw new ResponseError(ErrorCodes.InvalidParams, `Invalid ${kind} name: newline is not allowed`);
		}

		switch (kind) {
			case 'account': {
				if (newName !== newName.trim()) {
					throw new ResponseError(
						ErrorCodes.InvalidParams,
						'Invalid account name: no leading/trailing spaces',
					);
				}
				const parts = newName.split(':');
				if (parts.length < 2 || parts.some(p => p.length === 0)) {
					throw new ResponseError(ErrorCodes.InvalidParams, 'Invalid account name');
				}
				return;
			}
			case 'commodity':
				if (!/^[A-Z][A-Z0-9._-]*$/.test(newName)) {
					throw new ResponseError(ErrorCodes.InvalidParams, 'Invalid commodity name');
				}
				return;
			case 'tag':
				if (rawSelectedText.startsWith('#') && !newName.startsWith('#')) {
					throw new ResponseError(ErrorCodes.InvalidParams, 'Invalid tag name: must keep "#" prefix');
				}
				if (/[\s"]/u.test(newName) || newName.includes('^')) {
					throw new ResponseError(ErrorCodes.InvalidParams, 'Invalid tag name');
				}
				return;
			case 'link':
				if (rawSelectedText.startsWith('^') && !newName.startsWith('^')) {
					throw new ResponseError(ErrorCodes.InvalidParams, 'Invalid link name: must keep "^" prefix');
				}
				if (/[\s"]/u.test(newName) || newName.includes('#')) {
					throw new ResponseError(ErrorCodes.InvalidParams, 'Invalid link name');
				}
				return;
			case 'payee':
			case 'narration':
				if (rawSelectedText.startsWith('"') && rawSelectedText.endsWith('"')) {
					if (!(newName.startsWith('"') && newName.endsWith('"'))) {
						throw new ResponseError(ErrorCodes.InvalidParams, `Invalid ${kind} name: must keep quotes`);
					}
				}
				return;
		}
	}
}
