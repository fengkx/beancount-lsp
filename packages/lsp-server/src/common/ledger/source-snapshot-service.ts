import { Emitter, Event } from 'vscode-languageserver';
import { URI, Utils as UriUtils } from 'vscode-uri';
import { DocumentStore } from '../document-store';
import { isUriWithin, normalizeUri } from '../utils/workspace-uri';
import {
	createLedgerContextId,
	IncludeGraph,
	SourceFileSnapshot,
	SourceSnapshot,
	SourceSnapshotChange,
} from './snapshots';

const INCLUDE_PATTERN = /^\s*include\s+"([^"]+)"/gm;
const EMPTY_INCLUDES: readonly string[] = [];

function extractRawIncludes(text: string): readonly string[] {
	if (!text.includes('include')) return EMPTY_INCLUDES;
	const includes: string[] = [];
	INCLUDE_PATTERN.lastIndex = 0;
	for (let match = INCLUDE_PATTERN.exec(text); match; match = INCLUDE_PATTERN.exec(text)) {
		includes.push(match[1]!);
	}
	return includes.length > 0 ? includes : EMPTY_INCLUDES;
}

function sameStringList(left: readonly string[] | undefined, right: readonly string[]): boolean {
	if (!left) return false;
	if (left.length !== right.length) return false;
	for (let i = 0; i < left.length; i++) {
		if (left[i] !== right[i]) return false;
	}
	return true;
}

export class SourceSnapshotService {
	private revision = 0;
	private fileUris = new Map<string, string>();
	private files = new Map<string, SourceFileSnapshot>();
	private readonly rawIncludesByUri = new Map<string, readonly string[]>();
	private cachedIncludeGraph: IncludeGraph;
	private cachedReachableUris: ReadonlySet<string>;
	private currentSnapshot: SourceSnapshot;
	private readonly contextId: string;
	private readonly onDidChangeEmitter = new Emitter<SourceSnapshotChange>();
	readonly onDidChange: Event<SourceSnapshotChange> = this.onDidChangeEmitter.event;

	constructor(
		private readonly documents: DocumentStore,
		readonly workspaceUri: string,
		readonly mainFileUri: string,
	) {
		this.contextId = createLedgerContextId(workspaceUri, mainFileUri);
		this.cachedIncludeGraph = { edges: new Map(), unresolved: new Map() };
		this.cachedReachableUris = new Set([mainFileUri]);
		this.currentSnapshot = this.buildSnapshot(true);
	}

	get snapshot(): SourceSnapshot {
		return this.currentSnapshot;
	}

	async reset(uris: readonly string[]): Promise<SourceSnapshot> {
		const next = new Map<string, SourceFileSnapshot>();
		// Keep one stable key per file even when the editor and disk encode its URI differently.
		const fileUris = new Map<string, string>();
		for (const uri of uris) {
			if (this.isManagedBeanFile(uri)) fileUris.set(normalizeUri(uri), uri);
		}
		fileUris.set(normalizeUri(this.mainFileUri), this.mainFileUri);
		for (const uri of fileUris.values()) {
			const document = await this.documents.retrieve(uri);
			next.set(uri, {
				uri,
				text: document.getText(),
				documentVersion: this.documents.isOpen(uri) ? document.version : undefined,
				origin: this.documents.isOpen(uri) ? 'open-buffer' : 'disk',
			});
		}
		this.fileUris = fileUris;
		const removed = [...this.files.keys()].filter(uri => !next.has(uri));
		this.files = next;
		this.rawIncludesByUri.clear();
		for (const [uri, file] of next) {
			this.rawIncludesByUri.set(uri, extractRawIncludes(file.text));
		}
		this.commit([...next.values()], removed, true);
		return this.currentSnapshot;
	}

	update(
		uri: string,
		text: string,
		documentVersion?: number,
		origin: SourceFileSnapshot['origin'] = 'open-buffer',
	): void {
		if (!this.isManagedBeanFile(uri)) return;
		const key = normalizeUri(uri);
		uri = this.fileUris.get(key) ?? uri;
		this.fileUris.set(key, uri);
		const previous = this.files.get(uri);
		if (previous?.text === text && previous.documentVersion === documentVersion && previous.origin === origin) {
			return;
		}
		const isNewFile = previous === undefined;
		const file = { uri, text, documentVersion, origin } satisfies SourceFileSnapshot;
		this.files.set(uri, file);
		const prevIncludes = this.rawIncludesByUri.get(uri);
		const nextIncludes = extractRawIncludes(text);
		const includeGraphChanged = isNewFile || !sameStringList(prevIncludes, nextIncludes);
		this.rawIncludesByUri.set(uri, nextIncludes);
		this.commit([file], [], includeGraphChanged);
	}

	remove(uri: string): void {
		const key = normalizeUri(uri);
		uri = this.fileUris.get(key) ?? uri;
		if (!this.files.delete(uri)) return;
		this.fileUris.delete(key);
		this.rawIncludesByUri.delete(uri);
		this.commit([], [uri], true);
	}

	private commit(
		updates: readonly SourceFileSnapshot[],
		removed: readonly string[],
		includeGraphChanged: boolean,
	): void {
		this.revision += 1;
		this.currentSnapshot = this.buildSnapshot(includeGraphChanged);
		this.onDidChangeEmitter.fire({
			contextId: this.contextId,
			revision: this.revision,
			updates,
			removed,
		});
	}

	private buildSnapshot(includeGraphChanged: boolean): SourceSnapshot {
		if (includeGraphChanged) {
			this.cachedIncludeGraph = this.buildIncludeGraph();
			this.cachedReachableUris = this.findReachable(this.cachedIncludeGraph);
		}
		return {
			contextId: this.contextId,
			workspaceUri: this.workspaceUri,
			mainFileUri: this.mainFileUri,
			revision: this.revision,
			files: new Map(this.files),
			reachableUris: this.cachedReachableUris,
			includeGraph: this.cachedIncludeGraph,
		};
	}

	private buildIncludeGraph(): IncludeGraph {
		const edges = new Map<string, ReadonlySet<string>>();
		const unresolved = new Map<string, readonly string[]>();
		for (const uri of this.files.keys()) {
			const targets = new Set<string>();
			const missing: string[] = [];
			const rawIncludes = this.rawIncludesByUri.get(uri) ?? EMPTY_INCLUDES;
			for (let i = 0; i < rawIncludes.length; i++) {
				const raw = rawIncludes[i]!;
				let target = this.resolveInclude(uri, raw) ?? undefined;
				if (target && !this.files.has(target)) {
					target = this.fileUris.get(target);
				}
				if (target) targets.add(target);
				else missing.push(raw);
			}
			edges.set(uri, targets);
			if (missing.length > 0) unresolved.set(uri, missing);
		}
		return { edges, unresolved };
	}

	private resolveInclude(fromUri: string, raw: string): string | null {
		if (/[*?[]/.test(raw)) return null;
		try {
			if (raw.startsWith('file:')) return URI.parse(raw).toString();
			if (raw.startsWith('/')) return URI.file(raw).toString();
			return UriUtils.resolvePath(UriUtils.dirname(URI.parse(fromUri)), raw).toString();
		} catch {
			return null;
		}
	}

	private findReachable(graph: IncludeGraph): ReadonlySet<string> {
		const reachable = new Set<string>();
		const pending = [this.mainFileUri];
		while (pending.length > 0) {
			const uri = pending.pop()!;
			if (reachable.has(uri)) continue;
			reachable.add(uri);
			for (const target of graph.edges.get(uri) ?? []) pending.push(target);
		}
		return reachable;
	}

	private isManagedBeanFile(uri: string): boolean {
		return isUriWithin(uri, this.workspaceUri)
			&& (uri.endsWith('.bean') || uri.endsWith('.beancount'));
	}

	dispose(): void {
		this.onDidChangeEmitter.dispose();
	}
}
