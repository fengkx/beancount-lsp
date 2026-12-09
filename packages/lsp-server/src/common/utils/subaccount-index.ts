import type { Amount } from '../features/types';

export interface AccountBalanceRecord {
	balance: string[];
}

type PrefixIndex = Map<string, Array<[accountName: string, balances: Amount[]]>>;

/**
 * Lazy WeakMap-backed prefix index for fast subaccount balance lookups.
 * Turns repeated O(A) full-map scans (e.g. CodeLens resolution across all open directives)
 * into O(subaccounts) lookups keyed by colon-delimited account prefixes.
 */
export class SubaccountBalanceIndex {
	private readonly cache = new WeakMap<Record<string, AccountBalanceRecord>, PrefixIndex>();

	getSubaccountBalances(
		accounts: Record<string, AccountBalanceRecord> | undefined,
		account: string,
		parseAmount: (raw: string) => Amount,
	): Map<string, Amount[]> {
		const result = new Map<string, Amount[]>();
		if (!accounts) {
			return result;
		}
		const entries = this.getOrBuildIndex(accounts, parseAmount).get(account);
		if (!entries) {
			return result;
		}
		for (let i = 0; i < entries.length; i++) {
			const [name, balances] = entries[i]!;
			result.set(name, balances);
		}
		return result;
	}

	private getOrBuildIndex(
		accounts: Record<string, AccountBalanceRecord>,
		parseAmount: (raw: string) => Amount,
	): PrefixIndex {
		let index = this.cache.get(accounts);
		if (index) {
			return index;
		}

		index = new Map();
		const addEntry = (key: string, entry: [string, Amount[]]) => {
			let list = index!.get(key);
			if (!list) {
				list = [];
				index!.set(key, list);
			}
			list.push(entry);
		};

		for (const [accountName, details] of Object.entries(accounts)) {
			const entry: [string, Amount[]] = [accountName, details.balance.map(parseAmount)];
			addEntry(accountName, entry);

			let colonIdx = accountName.indexOf(':');
			while (colonIdx !== -1) {
				addEntry(accountName.slice(0, colonIdx), entry);
				colonIdx = accountName.indexOf(':', colonIdx + 1);
			}
		}

		this.cache.set(accounts, index);
		return index;
	}
}
