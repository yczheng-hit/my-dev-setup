/**
 * Shared runtime bridge helpers for TUI extensions that inspect Pi's live component tree.
 * Centralizes screen unwrapping, structural chatContainer lookup (avoiding brittle magic
 * child indices), and bounded component-tree traversal.
 */

export type AnyTuiObject = Record<string | symbol, any>;

export interface ChatContainerLike {
	children?: unknown[];
	invalidate?: () => void;
}

export interface ScreenLike {
	getPrimaryScrollView?: () => { child?: { children?: unknown[] } } | undefined;
	children?: Array<{ children?: unknown[] }>;
	requestRender?: () => void;
}

/**
 * Unwrap Pi's Proxy-wrapped TUI/screen reference to the underlying renderer instance.
 */
export function unwrapScreen<T extends object = ScreenLike>(raw: unknown): T | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const ref = raw as AnyTuiObject;
	const probe = Symbol("pi-tui-bridge-unwrap");
	let target: unknown;
	try {
		ref[probe] = function (this: unknown) {
			return this;
		};
		target = (ref[probe] as () => unknown)();
		return (target ?? ref) as T;
	} catch {
		return ref as T;
	} finally {
		if (target && typeof target === "object") {
			try {
				delete (target as AnyTuiObject)[probe];
			} catch {}
		}
		try {
			delete ref[probe];
		} catch {}
	}
}

function isChatMessageComponent(value: unknown): boolean {
	if (!value || typeof value !== "object") return false;
	const name = (value as { constructor?: { name?: string } }).constructor?.name;
	if (
		name === "UserMessageComponent" ||
		name === "AssistantMessageComponent" ||
		name === "SkillInvocationMessageComponent"
	) {
		return true;
	}
	const candidate = value as { lastMessage?: { role?: string }; contentContainer?: unknown };
	return candidate.lastMessage?.role === "assistant" && Boolean(candidate.contentContainer);
}

/**
 * Resolve the primary chat message container structurally rather than relying solely on a
 * hard-coded `doc.children[2]` offset. Falls back to index 2 only when the chat is empty.
 */
export function resolveChatContainer(screen: ScreenLike | undefined): ChatContainerLike | undefined {
	if (!screen) return undefined;
	const doc = screen.getPrimaryScrollView?.()?.child ?? screen.children?.[0];
	const children = doc?.children;
	if (!Array.isArray(children)) return undefined;

	// 1. Structural match: container whose children already hold chat message components.
	for (const candidate of children) {
		const sub = (candidate as ChatContainerLike | undefined)?.children;
		if (Array.isArray(sub) && sub.some(isChatMessageComponent)) {
			return candidate as ChatContainerLike;
		}
	}

	// 2. Named match if Pi exposes TranscriptContainer / ChatContainer.
	for (const candidate of children) {
		const name = (candidate as { constructor?: { name?: string } } | undefined)?.constructor?.name;
		if (
			(name === "TranscriptContainer" || name === "ChatContainer") &&
			Array.isArray((candidate as ChatContainerLike).children)
		) {
			return candidate as ChatContainerLike;
		}
	}

	// 3. Fallback for an empty transcript before the first message mounts.
	const fallback = children[2] as ChatContainerLike | undefined;
	return fallback && Array.isArray(fallback.children) ? fallback : undefined;
}

/**
 * Bounded BFS walk over a TUI component tree without mutating visited objects.
 */
export function walkComponentTree(root: unknown, visit: (node: AnyTuiObject) => void, maxNodes = 800): void {
	if (!root || typeof root !== "object") return;
	const seen = new Set<unknown>();
	const queue: unknown[] = [root];
	let visited = 0;

	while (queue.length > 0 && visited < maxNodes) {
		const cur = queue.shift();
		if (!cur || typeof cur !== "object" || seen.has(cur)) continue;
		seen.add(cur);
		visited += 1;

		const obj = cur as AnyTuiObject;
		visit(obj);

		if (Array.isArray(obj.children)) {
			for (const child of obj.children) queue.push(child);
		}
		for (const key of [
			"child",
			"content",
			"component",
			"contentContainer",
			"layoutRoot",
			"root",
			"chatContainer",
			"documentContainer",
			"screen",
		]) {
			const val = obj[key];
			if (!val || typeof val !== "object") continue;
			if (Array.isArray(val)) {
				for (const item of val) queue.push(item);
			} else {
				queue.push(val);
			}
		}
		if (Array.isArray(obj.overlayStack)) {
			for (const entry of obj.overlayStack) queue.push(entry);
		}
		if (typeof obj.getPrimaryScrollView === "function") {
			try {
				const sv = obj.getPrimaryScrollView();
				if (sv && typeof sv === "object") queue.push(sv);
			} catch {}
		}
	}
}
