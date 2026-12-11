import { describe, expect, it, vi } from 'vitest';
import type { ClientCapabilities, Connection } from 'vscode-languageserver';
import type { DocumentStore } from '../../common/document-store';
import { FoldingRangeFeature } from '../../common/features/folding-ranges';
import { LinkedEditingRangeFeature } from '../../common/features/linked-editing-ranges';
import { SelectionRangesFeature } from '../../common/features/selection-ranges';
import { SemanticTokenFeature } from '../../common/features/semantic-token';
import type { Trees } from '../../common/trees';

vi.mock('@bean-lsp/shared', async () => ({
	...await import('@bean-lsp/shared/constraint/language'),
	Logger: class {},
}));
vi.mock('../../common/language', () => ({ TreeQuery: {} }));

async function negotiate(capabilities: ClientCapabilities) {
	const register = vi.fn().mockResolvedValue({ dispose() {} });
	const handlers = {
		onFoldingRanges: vi.fn(),
		onSelectionRanges: vi.fn(),
		onRequest: vi.fn(),
		on: vi.fn(),
		onDelta: vi.fn(),
		onRange: vi.fn(),
	};
	const connection = {
		client: { register },
		...handlers,
		languages: { semanticTokens: handlers },
	} as unknown as Connection;
	const documents = { onDidClose: vi.fn() } as unknown as DocumentStore;
	const trees = {} as Trees;
	const features = [
		new FoldingRangeFeature(documents, trees, capabilities),
		new SelectionRangesFeature(documents, trees, capabilities),
		new LinkedEditingRangeFeature(documents, trees, capabilities),
		new SemanticTokenFeature(documents, trees, capabilities),
	];
	const staticallyRegistered = Object.assign({}, ...features.map(feature => feature.getCapabilities()));
	expect(register).not.toHaveBeenCalled();
	await Promise.all(features.map(feature => feature.register(connection)));
	for (const handler of Object.values(handlers)) expect(handler).toHaveBeenCalledTimes(1);
	return { staticallyRegistered, register };
}

describe('document feature registration', () => {
	it('declares each feature statically when the client gives no registration preferences', async () => {
		const { staticallyRegistered, register } = await negotiate({});
		expect(staticallyRegistered).toEqual({
			foldingRangeProvider: true,
			selectionRangeProvider: true,
			linkedEditingRangeProvider: true,
			semanticTokensProvider: expect.objectContaining({ full: { delta: true }, range: true }),
		});
		expect(register).not.toHaveBeenCalled();
	});

	it('uses each capability flag independently and keeps semantic token options in both paths', async () => {
		const { staticallyRegistered: baseline } = await negotiate({});
		const { staticallyRegistered, register } = await negotiate({
			textDocument: {
				foldingRange: { dynamicRegistration: false },
				semanticTokens: {
					dynamicRegistration: true,
					requests: {},
					tokenTypes: [],
					tokenModifiers: [],
					formats: [],
				},
				linkedEditingRange: { dynamicRegistration: true },
			},
		});
		expect(staticallyRegistered).toEqual({ foldingRangeProvider: true, selectionRangeProvider: true });
		expect(register).toHaveBeenCalledTimes(2);
		expect(register).toHaveBeenCalledWith(expect.objectContaining({ method: 'textDocument/linkedEditingRange' }), {
			documentSelector: [{ language: 'beancount' }],
		});
		expect(register).toHaveBeenCalledWith(expect.objectContaining({ method: 'textDocument/semanticTokens' }), {
			...baseline.semanticTokensProvider,
			documentSelector: [{ language: 'beancount' }],
		});
	});

	it('can dynamically register folding and selection independently from semantic tokens and linked editing', async () => {
		const { staticallyRegistered, register } = await negotiate({
			textDocument: {
				foldingRange: { dynamicRegistration: true },
				selectionRange: { dynamicRegistration: true },
			},
		});
		expect(staticallyRegistered).toEqual({
			linkedEditingRangeProvider: true,
			semanticTokensProvider: expect.objectContaining({ full: { delta: true }, range: true }),
		});
		expect(register).toHaveBeenCalledTimes(2);
		for (const method of ['textDocument/foldingRange', 'textDocument/selectionRange']) {
			expect(register).toHaveBeenCalledWith(expect.objectContaining({ method }), {
				documentSelector: [{ language: 'beancount' }],
			});
		}
	});
});
