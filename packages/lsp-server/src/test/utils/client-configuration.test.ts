import { describe, expect, it, vi } from 'vitest';
import type { Connection } from 'vscode-languageserver';
import {
	getClientConfiguration,
	initializeClientConfiguration,
	updateClientConfiguration,
} from '../../common/utils/client-configuration';

describe('client configuration', () => {
	it('reads pushed settings without requesting configuration from clients that cannot provide it', async () => {
		const getConfiguration = vi.fn();
		const connection = { workspace: { getConfiguration } } as unknown as Connection;
		initializeClientConfiguration(connection, false);
		updateClientConfiguration(connection, { beanLsp: { formatter: { enabled: false } } });

		expect(await getClientConfiguration(connection, { section: 'beanLsp.formatter' })).toEqual({ enabled: false });
		expect(await getClientConfiguration(connection, { section: 'beanLsp.hover' })).toEqual({});
		expect(getConfiguration).not.toHaveBeenCalled();
	});

	it.each([null, undefined])(
		'resets previously pushed settings when the notification sends %s',
		async (emptySettings) => {
			const getConfiguration = vi.fn();
			const connection = { workspace: { getConfiguration } } as unknown as Connection;
			initializeClientConfiguration(connection, false);
			const item = { section: 'beanLsp' };
			updateClientConfiguration(connection, { beanLsp: { mainBeanFile: 'ledger.bean' } });
			expect(await getClientConfiguration(connection, item)).toEqual({ mainBeanFile: 'ledger.bean' });

			updateClientConfiguration(connection, emptySettings);
			expect(await getClientConfiguration(connection, item)).toEqual({});
			expect(getConfiguration).not.toHaveBeenCalled();
		},
	);

	it('uses resource-scoped configuration and defaults an unanswered section', async () => {
		const getConfiguration = vi.fn().mockResolvedValueOnce({ mainBeanFile: 'ledger.bean' }).mockResolvedValue(null);
		const connection = { workspace: { getConfiguration } } as unknown as Connection;
		initializeClientConfiguration(connection, true);
		updateClientConfiguration(connection, { beanLsp: { mainBeanFile: 'other-workspace.bean' } });
		const item = { scopeUri: 'file:///ledger', section: 'beanLsp' };

		expect(await getClientConfiguration(connection, item)).toEqual({ mainBeanFile: 'ledger.bean' });
		expect(getConfiguration).toHaveBeenCalledWith(item);
		expect(await getClientConfiguration(connection, item)).toEqual({});
	});
});
