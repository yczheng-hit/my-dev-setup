/**
 * Lightweight, read-only per-SessionManager branch & metadata cache.
 *
 * Multiple extensions read `sessionManager.getBranch()` and scan recent entries on every
 * turn/context/HUD refresh. Caching by `(sessionId, leafId, entryCount)` eliminates repeated
 * O(N) path reconstructions in long (10,000+ entry) sessions without ever mutating history.
 */

export interface SessionManagerLike {
	getBranch?: () => readonly any[];
	getEntries?: () => readonly any[];
	getLeafId?: () => string | null | undefined;
	getSessionId?: () => string | undefined;
	getEntryCount?: () => number;
}

interface BranchCacheEntry {
	key: string;
	branch: readonly any[];
}

interface ContextUsageCacheEntry {
	key: string;
	usage: unknown;
}

const BRANCH_CACHE_SYM = Symbol.for("pi.my-dev-setup.session-branch-cache.v1");
const USAGE_CACHE_SYM = Symbol.for("pi.my-dev-setup.session-usage-cache.v1");

function getSharedWeakMap<T>(sym: symbol): WeakMap<object, T> {
	const g = globalThis as Record<symbol, unknown>;
	if (!(g[sym] instanceof WeakMap)) {
		g[sym] = new WeakMap<object, T>();
	}
	return g[sym] as WeakMap<object, T>;
}

export function buildSessionCacheKey(sm: SessionManagerLike | undefined, extra = ""): string | undefined {
	if (!sm || typeof sm.getLeafId !== "function") return undefined;
	const leafId = String(sm.getLeafId() ?? "");
	const sessionId = typeof sm.getSessionId === "function" ? String(sm.getSessionId() ?? "") : "";
	const entryCount = typeof sm.getEntryCount === "function" ? String(sm.getEntryCount()) : "";
	return `${sessionId}|${leafId}|${entryCount}|${extra}`;
}

/**
 * Return the active branch for `sm`, reusing the cached array while `(sessionId, leafId, entryCount)`
 * has not changed. Falls back directly to `getBranch()` / `getEntries()` if `getLeafId` is unavailable.
 */
export function getCachedBranch(sm: SessionManagerLike | undefined): readonly any[] {
	if (!sm) return [];
	const key = buildSessionCacheKey(sm);
	const cache = getSharedWeakMap<BranchCacheEntry>(BRANCH_CACHE_SYM);
	if (key !== undefined) {
		const hit = cache.get(sm);
		if (hit && hit.key === key) return hit.branch;
	}
	const branch =
		typeof sm.getBranch === "function"
			? sm.getBranch()
			: typeof sm.getEntries === "function"
				? sm.getEntries()
				: [];
	if (key !== undefined) {
		cache.set(sm, { key, branch });
	}
	return branch;
}

/**
 * Cache `ctx.getContextUsage()` per `(sessionManager, leafId, entryCount, modelKey)` so UI renders
 * (HUD border/footer, status widgets) do not trigger repeated `buildSessionProjection()` walks on
 * every keystroke or streaming token.
 */
export function getCachedContextUsage<T>(
	ctx: { sessionManager?: SessionManagerLike; model?: { provider?: string; id?: string }; getContextUsage?: () => T },
): T | undefined {
	if (typeof ctx.getContextUsage !== "function") return undefined;
	const sm = ctx.sessionManager;
	const modelKey = ctx.model ? `${ctx.model.provider ?? ""}/${ctx.model.id ?? ""}` : "";
	const key = buildSessionCacheKey(sm, modelKey);
	const cache = getSharedWeakMap<ContextUsageCacheEntry>(USAGE_CACHE_SYM);
	if (sm && key !== undefined) {
		const hit = cache.get(sm);
		if (hit && hit.key === key) return hit.usage as T;
	}
	const usage = ctx.getContextUsage();
	if (sm && key !== undefined) {
		cache.set(sm, { key, usage });
	}
	return usage;
}

/** Find the ID of the most recent `type === "message"` entry on a branch in O(tail). */
export function getLastMessageEntryId(branch: readonly any[]): string | undefined {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry && entry.type === "message" && typeof entry.id === "string") {
			return entry.id;
		}
	}
	return undefined;
}
