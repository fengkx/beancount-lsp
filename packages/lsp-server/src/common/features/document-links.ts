import { Logger } from '@bean-lsp/shared';
import * as lsp from 'vscode-languageserver';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { URI, Utils } from 'vscode-uri';
import type Parser from 'web-tree-sitter';
import { asLspRange } from '../common';
import { DocumentStore } from '../document-store';
import { Trees } from '../trees';
import { getRecoverableTopLevelNodes } from '../utils/top-level-nodes';

// Create a logger for document links
const logger = new Logger('document-links');

/**
 * Implements the LSP DocumentLinks provider for Beancount files.
 * This feature detects include statements and converts them to clickable links.
 */
export class DocumentLinksFeature {
	private readonly linksCache = new WeakMap<Parser.Tree, lsp.DocumentLink[]>();

	constructor(
		private readonly documents: DocumentStore,
		private readonly trees: Trees,
	) {}

	/**
	 * Registers the document links handler with the language server connection
	 */
	getCapabilities(): lsp.ServerCapabilities {
		return { documentLinkProvider: { resolveProvider: true } };
	}

	register(connection: lsp.Connection): void {
		connection.onDocumentLinks((params) => this.onDocumentLinks(params));
		connection.onDocumentLinkResolve((link) => this.onDocumentLinkResolve(link));
	}

	/**
	 * Processes document links requests
	 */
	private async onDocumentLinks(params: lsp.DocumentLinkParams): Promise<lsp.DocumentLink[]> {
		const document = await this.documents.retrieve(params.textDocument.uri);
		if (!document) {
			logger.warn(`Document not found: ${params.textDocument.uri}`);
			return [];
		}

		logger.debug(`Finding document links in: ${params.textDocument.uri}`);
		return await this.findIncludeLinks(document);
	}

	/**
	 * Handles resolving document links (adding more data when a link is hovered/activated)
	 */
	private async onDocumentLinkResolve(link: lsp.DocumentLink): Promise<lsp.DocumentLink> {
		// Add tooltip information if not already present
		if (!link.tooltip && link.target) {
			// Extract the filename from the target URI
			try {
				const uri = URI.parse(link.target);
				// Use Utils.basename from vscode-uri which works consistently across platforms
				link.tooltip = Utils.basename(uri);
			} catch (_e) {
				// If we can't parse as URI, use the raw target
				link.tooltip = link.target;
			}
		}
		return link;
	}

	/**
	 * Finds all include directives in a document and converts them to links
	 */
	private async findIncludeLinks(document: TextDocument): Promise<lsp.DocumentLink[]> {
		const lease = await this.trees.acquireParseTree(document);

		if (!lease) {
			logger.warn(`Failed to get parse tree for document: ${document.uri}`);
			return [];
		}
		const tree = lease.tree;

		try {
			const cached = this.linksCache.get(tree);
			if (cached) {
				return cached;
			}

			const links: lsp.DocumentLink[] = [];
			const includeNodes = getRecoverableTopLevelNodes(tree, 'include');
			if (includeNodes.length === 0) {
				this.linksCache.set(tree, links);
				return links;
			}

			const docUri = URI.parse(document.uri);
			const docDirUri = Utils.dirname(docUri);

			for (const includeNode of includeNodes) {
				for (let i = 0; i < includeNode.namedChildCount; i++) {
					const pathNode = includeNode.namedChild(i);
					if (!pathNode || pathNode.type !== 'string') continue;

					// Extract the string content without quotes
					const pathText = pathNode.text;
					const filePath = pathText.replace(/^"|"$/g, '');

					// Create a range for the string node
					const range = asLspRange(pathNode);

					// Skip creating links for glob patterns
					if (this.containsGlobPattern(filePath)) {
						logger.debug(`Skipping link creation for glob pattern: ${filePath}`);
						continue;
					}

					try {
						const targetUri = filePath.startsWith('/')
							? docUri.with({ path: filePath })
							: Utils.joinPath(docDirUri, filePath);

						links.push({
							range,
							target: targetUri.toString(),
							tooltip: `Open ${Utils.basename(targetUri)}`,
						});

						logger.debug(`Found include link: ${filePath} -> ${targetUri.toString()}`);
					} catch (e) {
						logger.warn(`Failed to resolve include path: ${filePath}`, e);
					}
				}
			}
			this.linksCache.set(tree, links);
			return links;
		} catch (e) {
			logger.error(`Error finding include links: ${e}`);
			return [];
		} finally {
			lease.dispose();
		}
	}

	/**
	 * Checks if a file path contains glob pattern characters
	 * @param path The file path to check
	 * @returns true if the path contains glob pattern characters
	 */
	private containsGlobPattern(path: string): boolean {
		// Check for common glob pattern characters: *, ?, [, ], {, }, and **
		return /[*?[\]{}]/.test(path) || path.includes('**');
	}
}
