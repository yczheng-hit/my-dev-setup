/**
 * Lightweight, non-blocking background task coordinator shared across extensions.
 *
 * Design guarantees:
 * - Never blocks the foreground interactive turn (`schedule()` returns immediately).
 * - Deduplicates by `key`: scheduling a newer task with the same key aborts the previous one.
 * - Enforces bounded timeouts and supports scope cancellation (e.g., when a new user prompt starts).
 * - Swallows rejected background promises after invoking optional `onError` so auxiliary failures
 *   can never crash or stall the main Pi session.
 */

export type BackgroundPriority = "high" | "normal" | "low";

export interface BackgroundTaskOptions {
	key: string;
	scope?: "turn" | "session";
	priority?: BackgroundPriority;
	timeoutMs?: number;
	run: (signal: AbortSignal) => Promise<void>;
	onError?: (error: unknown) => void;
}

interface ActiveTask {
	key: string;
	scope: "turn" | "session";
	priority: BackgroundPriority;
	controller: AbortController;
	timer?: ReturnType<typeof setTimeout>;
	startedAt: number;
}

export interface BackgroundCoordinator {
	schedule(options: BackgroundTaskOptions): AbortController;
	cancel(key: string): boolean;
	cancelScope(scope: "turn" | "session"): number;
	cancelAll(): number;
	activeKeys(): string[];
	size(): number;
}

const COORDINATOR_SYM = Symbol.for("pi.my-dev-setup.background-coordinator.v1");

export function createBackgroundCoordinator(): BackgroundCoordinator {
	const active = new Map<string, ActiveTask>();

	function cleanup(key: string, controller: AbortController): void {
		const entry = active.get(key);
		if (!entry || entry.controller !== controller) return;
		if (entry.timer) clearTimeout(entry.timer);
		active.delete(key);
	}

	function cancel(key: string): boolean {
		const entry = active.get(key);
		if (!entry) return false;
		if (entry.timer) clearTimeout(entry.timer);
		active.delete(key);
		try {
			entry.controller.abort();
		} catch {
			// Ignore abort listener errors.
		}
		return true;
	}

	function schedule(options: BackgroundTaskOptions): AbortController {
		cancel(options.key);
		const controller = new AbortController();
		const entry: ActiveTask = {
			key: options.key,
			scope: options.scope ?? "turn",
			priority: options.priority ?? "low",
			controller,
			startedAt: Date.now(),
		};
		if (typeof options.timeoutMs === "number" && options.timeoutMs > 0) {
			entry.timer = setTimeout(() => {
				if (active.get(options.key)?.controller === controller) {
					cancel(options.key);
				}
			}, options.timeoutMs);
			entry.timer.unref?.();
		}
		active.set(options.key, entry);

		void Promise.resolve()
			.then(() => (controller.signal.aborted ? undefined : options.run(controller.signal)))
			.catch((error) => {
				if (!controller.signal.aborted) {
					try {
						options.onError?.(error);
					} catch {
						// Never propagate auxiliary error-handler failures.
					}
				}
			})
			.finally(() => {
				cleanup(options.key, controller);
			});

		return controller;
	}

	function cancelScope(scope: "turn" | "session"): number {
		let count = 0;
		for (const [key, entry] of [...active.entries()]) {
			if (entry.scope === scope) {
				if (cancel(key)) count += 1;
			}
		}
		return count;
	}

	function cancelAll(): number {
		let count = 0;
		for (const key of [...active.keys()]) {
			if (cancel(key)) count += 1;
		}
		return count;
	}

	return {
		schedule,
		cancel,
		cancelScope,
		cancelAll,
		activeKeys: () => [...active.keys()],
		size: () => active.size,
	};
}

export function getSharedBackgroundCoordinator(): BackgroundCoordinator {
	const g = globalThis as Record<symbol, unknown>;
	if (!g[COORDINATOR_SYM]) {
		g[COORDINATOR_SYM] = createBackgroundCoordinator();
	}
	return g[COORDINATOR_SYM] as BackgroundCoordinator;
}
