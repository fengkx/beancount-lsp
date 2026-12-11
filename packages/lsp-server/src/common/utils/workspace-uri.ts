import { URI } from 'vscode-uri';

export function normalizeUri(uri: string): string {
	return URI.parse(uri).toString();
}

function hasUriPrefix(candidate: string, parent: string): boolean {
	return candidate === parent || candidate.startsWith(parent.endsWith('/') ? parent : `${parent}/`);
}

export function isUriWithin(candidate: string, parent: string): boolean {
	if (hasUriPrefix(candidate, parent)) return true;
	try {
		return hasUriPrefix(normalizeUri(candidate), normalizeUri(parent));
	} catch {
		return false;
	}
}
