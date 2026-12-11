import type { ConfigurationItem, Connection } from 'vscode-languageserver';

const configurations = new WeakMap<Connection, { canPull: boolean; settings: Record<string, unknown> }>();

function isSettings(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function initializeClientConfiguration(connection: Connection, canPull: boolean): void {
	configurations.set(connection, { canPull, settings: {} });
}

export function updateClientConfiguration(connection: Connection, settings: unknown): void {
	const configuration = configurations.get(connection);
	if (configuration) configuration.settings = isSettings(settings) ? settings : {};
}

export async function getClientConfiguration(connection: Connection, item: ConfigurationItem) {
	const configuration = configurations.get(connection);
	if (configuration?.canPull !== false) {
		try {
			const result = await connection.workspace.getConfiguration(item);
			if (result && typeof result === 'object' && !Array.isArray(result)) return result;
			return {};
		} catch (error) {
			if (!configuration) throw error;
			connection.console.warn(`Failed to read workspace configuration: ${String(error)}`);
		}
	}

	let value: unknown = configuration?.settings;
	for (const key of item.section?.split('.') ?? []) {
		value = isSettings(value) ? value[key] : undefined;
	}
	return isSettings(value) ? value : {};
}
