// Modified from https://github.com/microsoft/vscode-anycode/blob/26947588357c6256d50d0c59155ad16e4783c7a7/anycode/server/src/common/features/selectionRanges.ts

/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { LANGUAGE_ID } from '@bean-lsp/shared/constraint/language';
import {
	ClientCapabilities,
	Connection,
	SelectionRange,
	SelectionRangeParams,
	SelectionRangeRequest,
	ServerCapabilities,
} from 'vscode-languageserver';
import type Parser from 'web-tree-sitter';
import { asLspRange } from '../common';
import { DocumentStore } from '../document-store';
import { Trees } from '../trees';
import { Feature } from './types';

export class SelectionRangesFeature implements Feature {
	private readonly useDynamicRegistration: boolean;

	constructor(
		private _documents: DocumentStore,
		private _trees: Trees,
		clientCapabilities?: ClientCapabilities,
	) {
		this.useDynamicRegistration = clientCapabilities?.textDocument?.selectionRange?.dynamicRegistration === true;
	}

	getCapabilities(): ServerCapabilities {
		if (this.useDynamicRegistration) return {};
		return { selectionRangeProvider: true };
	}

	registerDynamically(connection: Connection) {
		return connection.client.register(SelectionRangeRequest.type, {
			documentSelector: [{ language: LANGUAGE_ID }],
		});
	}

	register(connection: Connection) {
		connection.onSelectionRanges(this.provideSelectionRanges);
		return this.useDynamicRegistration ? this.registerDynamically(connection) : undefined;
	}

	provideSelectionRanges = async (params: SelectionRangeParams): Promise<SelectionRange[]> => {
		const document = await this._documents.retrieve(params.textDocument.uri);
		return await this._trees.withParseTree(document, tree => {
			const result: SelectionRange[] = [];

			for (const position of params.positions) {
				const stack: Parser.SyntaxNode[] = [];
				const offset = document.offsetAt(position);

				const rootNode = tree.rootNode;
				let node: Parser.SyntaxNode | null = offset < rootNode.endIndex
					? rootNode.descendantForIndex(offset, offset + 1)
					: rootNode;
				while (node) {
					stack.push(node);
					node = node.parent;
				}
				stack.reverse();

				let parent: SelectionRange | undefined;
				for (const node of stack) {
					const range = SelectionRange.create(asLspRange(node), parent);
					parent = range;
				}
				if (parent) result.push(parent);
			}

			return result;
		}) ?? [];
	};
}
