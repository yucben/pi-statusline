/**
 * Caches `ctx.getContextUsage()`, which walks the branch and is too expensive to
 * call on every render. A new leaf or selected model invalidates the cache.
 * Lifecycle events reset it after compaction and assistant completion (including
 * routed-model changes). A short TTL covers streaming updates within the same leaf.
 */

export interface ContextUsage {
	tokens: number | null;
	contextWindow: number;
	percent: number | null;
}

export interface ContextSource {
	model?: { provider: string; id: string; contextWindow: number };
	getContextUsage(): ContextUsage | undefined;
	sessionManager: { getLeafId(): string | null };
}

export class ContextCache {
	private leafId: string | null | undefined;
	private modelKey: string | undefined;
	private readAt = 0;
	private value: ContextUsage | null = null;

	get(source: ContextSource | null | undefined, ttlMs = 1000): ContextUsage | null {
		if (!source || typeof source.getContextUsage !== "function") return null;

		const leafId = source.sessionManager?.getLeafId?.() ?? null;
		const model = source.model;
		const modelKey = JSON.stringify([model?.provider, model?.id, model?.contextWindow]);
		const stale = this.leafId !== leafId || this.modelKey !== modelKey || Date.now() - this.readAt > ttlMs;
		if (stale) {
			this.leafId = leafId;
			this.modelKey = modelKey;
			this.readAt = Date.now();
			this.value = source.getContextUsage() ?? null;
		}
		return this.value;
	}

	reset(): void {
		this.leafId = undefined;
		this.modelKey = undefined;
		this.readAt = 0;
		this.value = null;
	}
}
