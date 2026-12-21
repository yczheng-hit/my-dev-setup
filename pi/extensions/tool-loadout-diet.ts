import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export interface ToolLoadoutState {
	planModeActive: boolean;
	goalModeActive: boolean;
	piContextUsed: boolean;
	reviewRunActive: boolean;
	reviewOutputActive: boolean;
	subagentResultsActive: boolean;
	webSearchUsed: boolean;
	schedulerManagementActive: boolean;
	bgTasksActive: boolean;
	obsRecallAvailable: boolean;
	contextRecallAvailable: boolean;
}

const DEFAULT_RECENT_WINDOW_MESSAGES = 24;
const SCHEDULE_PROMPT_RE = /\b(schedule|scheduled|cron|timer|reminder|wake)\b|定时|提醒|计划任务/i;
const BG_PROMPT_RE = /\b(bg_list|bg_output|bg_stop|background\s+task|background\s+process)\b|后台任务/i;
const REVIEW_PROMPT_RE = /\b(review|audit|code\s*review|pr\s*review|diff\s*review|supi)\b|审查|评审|代码检查/i;
const SUBAGENT_PROMPT_RE =
	/\b(subagent|subagents|agent_run|agent_result|agent_cancel|batchId|delegate|council)\b|子代理|并行代理/i;

export function deriveToolLoadoutState(
	entries: any[],
	options: {
		defaultPlanMode?: boolean;
		promptText?: string;
		recentMessageLimit?: number;
		reviewUsedInSession?: boolean;
		subagentUsedInSession?: boolean;
		webSearchUsedInSession?: boolean;
		schedulerUsedInSession?: boolean;
		bgTasksUsedInSession?: boolean;
	} = {},
): ToolLoadoutState {
	let planModeActive: boolean | undefined;
	let goalModeActive: boolean | undefined;
	let piContextUsed = false;
	let reviewRunActive = Boolean(options.reviewUsedInSession);
	let reviewOutputActive = Boolean(options.reviewUsedInSession);
	let subagentResultsActive = Boolean(options.subagentUsedInSession || options.reviewUsedInSession);
	let webSearchUsed = Boolean(options.webSearchUsedInSession);
	let schedulerManagementActive = Boolean(options.schedulerUsedInSession);
	let bgTasksActive = Boolean(options.bgTasksUsedInSession);
	let obsRecallAvailable = false;
	let contextRecallAvailable = false;

	const recentMessageLimit = options.recentMessageLimit ?? DEFAULT_RECENT_WINDOW_MESSAGES;
	let seenMessages = 0;
	let windowClosed = false;

	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (!entry || typeof entry !== "object") continue;

		if (planModeActive === undefined) {
			if (entry.type === "custom" && entry.customType === "modes") {
				planModeActive = entry.data?.mode === "plan";
			} else if (entry.type === "custom_message" && entry.customType === "permission-modes:plan-mode") {
				planModeActive = true;
			} else if (entry.type === "custom_message" && entry.customType === "permission-modes:plan-mode-exit") {
				planModeActive = false;
			}
		}

		if (goalModeActive === undefined) {
			if (entry.type === "custom" && (entry.customType === "goal-state" || entry.customType === "goals-state")) {
				const status = entry.data?.goal?.status;
				goalModeActive = Boolean(
					entry.data?.goal && (status === "active" || status === "budget_limited" || status === "waiting"),
				);
			} else if (entry.type === "custom_message" && entry.customType === "goal-contract") {
				goalModeActive = entry.details?.state === "active";
			}
		}

		if (windowClosed) {
			if (planModeActive !== undefined && goalModeActive !== undefined) break;
			continue;
		}

		if (entry.type === "compaction") {
			contextRecallAvailable = true;
			windowClosed = true;
			if (planModeActive !== undefined && goalModeActive !== undefined) break;
			continue;
		}

		if (typeof entry.customType === "string") {
			if (entry.customType.startsWith("pi-context")) piContextUsed = true;
			if (entry.customType.includes("supi-review")) {
				reviewRunActive = true;
				reviewOutputActive = true;
				subagentResultsActive = true;
			}
			if (entry.customType.includes("scheduler")) schedulerManagementActive = true;
			if (entry.customType === "subagent-notify") subagentResultsActive = true;
		}

		const msg = entry.type === "message" ? entry.message : undefined;
		if (msg) {
			seenMessages += 1;
		}
		if (msg?.role === "assistant" && Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (block?.type !== "toolCall") continue;
				const name = block.name;
				if (
					name === "context_checkpoint" ||
					name === "context_compact" ||
					name === "context_timeline"
				) {
					piContextUsed = true;
				}
				if (name === "review_run" || name === "review_output") {
					reviewRunActive = true;
					reviewOutputActive = true;
					subagentResultsActive = true;
				}
				if (
					name === "subagents_enable" ||
					name === "agent_run" ||
					name === "agent_result" ||
					name === "agent_cancel" ||
					name === "subagent"
				) {
					subagentResultsActive = true;
				}
				if (
					name === "web_search" ||
					name === "source_check" ||
					name === "fetch_content" ||
					name === "get_search_content"
				) {
					webSearchUsed = true;
				}
				if (
					name === "schedule_task" ||
					name === "list_scheduled_tasks" ||
					name === "cancel_scheduled_task" ||
					name === "manage_scheduled_task"
				) {
					schedulerManagementActive = true;
				}
				if (
					name === "bg_list" ||
					name === "bg_output" ||
					name === "bg_stop" ||
					(name === "bash" && block.arguments?.run_in_background === true)
				) {
					bgTasksActive = true;
				}
			}
		} else if (msg?.role === "toolResult" || msg?.role === "user") {
			const serialized = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? "");
			if (
				serialized.includes("pi-bg-tasks") ||
				serialized.includes("auto-backgrounded") ||
				serialized.includes("<task-notification>")
			) {
				bgTasksActive = true;
			}
			if (serialized.includes("obs_")) {
				obsRecallAvailable = true;
			}
			if (serialized.includes("ctx_")) {
				contextRecallAvailable = true;
			}
		}

		if (seenMessages >= recentMessageLimit) {
			windowClosed = true;
			if (planModeActive !== undefined && goalModeActive !== undefined) break;
		}
	}

	if (typeof options.promptText === "string" && options.promptText.length > 0) {
		if (options.promptText.includes("Goal mode is active") || options.promptText.includes("goal_complete")) {
			goalModeActive = true;
		}
		if (SCHEDULE_PROMPT_RE.test(options.promptText)) {
			schedulerManagementActive = true;
		}
		if (BG_PROMPT_RE.test(options.promptText) || options.promptText.includes("<task-notification>")) {
			bgTasksActive = true;
		}
		if (REVIEW_PROMPT_RE.test(options.promptText)) {
			reviewRunActive = true;
			subagentResultsActive = true;
		}
		if (SUBAGENT_PROMPT_RE.test(options.promptText)) {
			subagentResultsActive = true;
		}
	}

	return {
		planModeActive: planModeActive ?? Boolean(options.defaultPlanMode),
		goalModeActive: goalModeActive ?? false,
		piContextUsed,
		reviewRunActive,
		reviewOutputActive,
		subagentResultsActive,
		webSearchUsed,
		schedulerManagementActive,
		bgTasksActive,
		obsRecallAvailable,
		contextRecallAvailable,
	};
}

export function computeHiddenDeclarations(
	declaredToolNames: Iterable<string>,
	state: ToolLoadoutState,
): string[] {
	const declared = new Set(declaredToolNames);
	const hidden: string[] = [];

	if (!state.planModeActive && declared.has("ExitPlanMode")) {
		hidden.push("ExitPlanMode");
	}

	if (!state.goalModeActive) {
		for (const name of ["goal_complete", "goal_blocked", "goal_wait"]) {
			if (declared.has(name)) hidden.push(name);
		}
	}

	const ambientCompactActive = declared.has("update_plan") || declared.has("context_recall");
	if (ambientCompactActive && !state.piContextUsed) {
		for (const name of ["context_compact", "context_checkpoint", "context_timeline"]) {
			if (declared.has(name)) hidden.push(name);
		}
	}

	if (declared.has("questionnaire") && declared.has("question")) {
		hidden.push("question");
	}

	if (declared.has("update_plan") && declared.has("todo")) {
		hidden.push("todo");
	}

	if (!state.reviewRunActive && !state.reviewOutputActive && declared.has("review_run")) {
		hidden.push("review_run");
	}

	if (!state.reviewOutputActive && declared.has("review_output")) {
		hidden.push("review_output");
	}

	if (!state.subagentResultsActive && !state.reviewRunActive && !state.reviewOutputActive) {
		for (const name of ["agent_result", "agent_cancel"]) {
			if (declared.has(name)) hidden.push(name);
		}
	}

	if (!state.webSearchUsed && declared.has("get_search_content")) {
		hidden.push("get_search_content");
	}

	if (!state.schedulerManagementActive) {
		for (const name of ["manage_scheduled_task", "list_scheduled_tasks", "cancel_scheduled_task"]) {
			if (declared.has(name)) hidden.push(name);
		}
	}

	if (!state.bgTasksActive) {
		for (const name of ["bg_list", "bg_output", "bg_stop"]) {
			if (declared.has(name)) hidden.push(name);
		}
	}

	if (!state.obsRecallAvailable && declared.has("obs_recall")) {
		hidden.push("obs_recall");
	}

	if (!state.contextRecallAvailable && declared.has("context_recall")) {
		hidden.push("context_recall");
	}

	return hidden;
}

export function createToolLoadoutDietController(pi: ExtensionAPI) {
	let reviewUsedInSession = false;
	let subagentUsedInSession = false;
	let webSearchUsedInSession = false;
	let schedulerUsedInSession = false;
	let bgTasksUsedInSession = false;
	let lastSyncKey = "";
	let loadoutState: ToolLoadoutState = {
		planModeActive: process.env.PICC_PERMISSION_MODE === "plan",
		goalModeActive: false,
		piContextUsed: false,
		reviewRunActive: false,
		reviewOutputActive: false,
		subagentResultsActive: false,
		webSearchUsed: false,
		schedulerManagementActive: false,
		bgTasksActive: false,
		obsRecallAvailable: false,
		contextRecallAvailable: false,
	};

	function syncLoadoutState(ctx?: { sessionManager?: any }, promptText?: string, force = false): boolean {
		const sm = ctx?.sessionManager;
		const defaultPlanMode =
			pi.getFlag?.("permission-mode") === "plan" || process.env.PICC_PERMISSION_MODE === "plan";
		const leafId = typeof sm?.getLeafId === "function" ? String(sm.getLeafId() ?? "") : undefined;
		const sessionId = typeof sm?.getSessionId === "function" ? String(sm.getSessionId() ?? "") : "";
		const flagKey = `${reviewUsedInSession ? 1 : 0}${subagentUsedInSession ? 1 : 0}${webSearchUsedInSession ? 1 : 0}${schedulerUsedInSession ? 1 : 0}${bgTasksUsedInSession ? 1 : 0}${defaultPlanMode ? 1 : 0}`;
		const syncKey = leafId !== undefined ? `${sessionId}:${leafId}:${flagKey}:${promptText ?? ""}` : "";
		if (!force && syncKey && syncKey === lastSyncKey) {
			return false;
		}
		const entries = sm?.getBranch?.() ?? sm?.getEntries?.() ?? [];
		const next = deriveToolLoadoutState(entries, {
			defaultPlanMode,
			promptText,
			reviewUsedInSession,
			subagentUsedInSession,
			webSearchUsedInSession,
			schedulerUsedInSession,
			bgTasksUsedInSession,
		});
		if (syncKey) lastSyncKey = syncKey;
		const changed =
			next.planModeActive !== loadoutState.planModeActive ||
			next.goalModeActive !== loadoutState.goalModeActive ||
			next.piContextUsed !== loadoutState.piContextUsed ||
			next.reviewRunActive !== loadoutState.reviewRunActive ||
			next.reviewOutputActive !== loadoutState.reviewOutputActive ||
			next.subagentResultsActive !== loadoutState.subagentResultsActive ||
			next.webSearchUsed !== loadoutState.webSearchUsed ||
			next.schedulerManagementActive !== loadoutState.schedulerManagementActive ||
			next.bgTasksActive !== loadoutState.bgTasksActive ||
			next.obsRecallAvailable !== loadoutState.obsRecallAvailable ||
			next.contextRecallAvailable !== loadoutState.contextRecallAvailable;
		loadoutState = next;
		return changed;
	}

	function refreshActiveToolLoadout(): void {
		const active = pi.getActiveTools?.();
		if (Array.isArray(active) && active.length > 0) {
			pi.setActiveTools?.(active);
		}
	}

	function resetTransientFlags(): void {
		reviewUsedInSession = false;
		subagentUsedInSession = false;
		webSearchUsedInSession = false;
		schedulerUsedInSession = false;
		bgTasksUsedInSession = false;
		lastSyncKey = "";
	}

	pi.on("session_start", (_event, ctx) => {
		resetTransientFlags();
		syncLoadoutState(ctx, undefined, true);
		refreshActiveToolLoadout();
	});

	pi.on("session_compact", (_event, ctx) => {
		resetTransientFlags();
		if (syncLoadoutState(ctx, undefined, true)) {
			refreshActiveToolLoadout();
		}
	});

	pi.on("session_tree", (_event, ctx) => {
		lastSyncKey = "";
		if (syncLoadoutState(ctx, undefined, true)) {
			refreshActiveToolLoadout();
		}
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (syncLoadoutState(ctx, event?.prompt)) {
			refreshActiveToolLoadout();
		}
	});

	pi.on("tool_execution_start", (event) => {
		const toolName = event?.toolName;
		let changed = false;
		if ((toolName === "review_run" || toolName === "review_output") && !reviewUsedInSession) {
			reviewUsedInSession = true;
			subagentUsedInSession = true;
			loadoutState = { ...loadoutState, reviewRunActive: true, reviewOutputActive: true, subagentResultsActive: true };
			changed = true;
		}
		if (
			(toolName === "subagents_enable" || toolName === "agent_run" || toolName === "subagent") &&
			!subagentUsedInSession
		) {
			subagentUsedInSession = true;
			loadoutState = { ...loadoutState, subagentResultsActive: true };
			changed = true;
		}
		if (
			(toolName === "web_search" || toolName === "source_check" || toolName === "fetch_content") &&
			!webSearchUsedInSession
		) {
			webSearchUsedInSession = true;
			loadoutState = { ...loadoutState, webSearchUsed: true };
			changed = true;
		}
		if (toolName === "schedule_task" && !schedulerUsedInSession) {
			schedulerUsedInSession = true;
			loadoutState = { ...loadoutState, schedulerManagementActive: true };
			changed = true;
		}
		if (toolName === "bash" && event?.args?.run_in_background === true && !bgTasksUsedInSession) {
			bgTasksUsedInSession = true;
			loadoutState = { ...loadoutState, bgTasksActive: true };
			changed = true;
		}
		if (changed) {
			lastSyncKey = "";
			refreshActiveToolLoadout();
		}
	});

	pi.on("tool_execution_end", (event, ctx) => {
		if (event?.toolName === "bash" && !bgTasksUsedInSession) {
			const text = JSON.stringify(event?.result ?? "");
			if (text.includes("pi-bg-tasks") || text.includes("auto-backgrounded")) {
				bgTasksUsedInSession = true;
				lastSyncKey = "";
			}
		}
		if (syncLoadoutState(ctx)) {
			refreshActiveToolLoadout();
		}
	});

	pi.on("turn_end", (_event, ctx) => {
		if (syncLoadoutState(ctx)) {
			refreshActiveToolLoadout();
		}
	});

	pi.on("input", (event, ctx) => {
		const text = typeof event?.text === "string" ? event.text.trim() : "";
		if ((text.startsWith("/supi-review") || text.startsWith("/review")) && !reviewUsedInSession) {
			reviewUsedInSession = true;
			subagentUsedInSession = true;
			lastSyncKey = "";
			loadoutState = { ...loadoutState, reviewRunActive: true, reviewOutputActive: true, subagentResultsActive: true };
			refreshActiveToolLoadout();
		} else if (text.startsWith("/schedule") && !schedulerUsedInSession) {
			schedulerUsedInSession = true;
			lastSyncKey = "";
			loadoutState = { ...loadoutState, schedulerManagementActive: true };
			refreshActiveToolLoadout();
		} else if (text.startsWith("/plan") || text.startsWith("/mode") || text.startsWith("/goal")) {
			lastSyncKey = "";
			if (syncLoadoutState(ctx, undefined, true)) {
				refreshActiveToolLoadout();
			}
		}
	});

	pi.on("context", (event) => {
		const sanitized = sanitizeCompactedToolCalls(event.messages as any[]);
		return sanitized ? { messages: sanitized as any } : undefined;
	});

	return {
		getState(): ToolLoadoutState {
			return loadoutState;
		},
		prepareLoadout(loadout: { declared: ReadonlyArray<{ name: string }> }) {
			const hiddenDeclarations = computeHiddenDeclarations(
				loadout.declared.map((tool) => tool.name),
				loadoutState,
			);
			return hiddenDeclarations.length > 0 ? { hiddenDeclarations } : undefined;
		},
	};
}

const MINIMAL_VALID_ARGS: Record<string, Record<string, unknown>> = {
	bash: { command: ":" },
	exec_command: { cmd: ":" },
	shell_command: { command: ":" },
	read: { path: "." },
	grep: { pattern: "." },
	write: { path: ".", content: "" },
	apply_patch: { patch: "*** Begin Patch\n*** End Patch" },
	replace: { remove_from: "aaaaa", remove_to: "aaaaa", text: "" },
	replace_match: { replace_from: "aaaaa", replace_to: "aaaaa", match: "a", replacement: "a" },
	insert: { anchor: "aaaaa", direction: "after", text: "" },
	codemode: { code: "return '';" },
};

export function sanitizeCompactedToolCalls(messages: readonly any[]): any[] | undefined {
	if (!Array.isArray(messages)) return undefined;
	let changed = false;
	const next = messages.map((msg) => {
		if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) return msg;
		let msgChanged = false;
		const content = msg.content.map((block: any) => {
			if (
				!block ||
				block.type !== "toolCall" ||
				!block.arguments ||
				typeof block.arguments !== "object"
			) {
				return block;
			}
			const keys = Object.keys(block.arguments);
			if (keys.length === 1 && keys[0] === "compacted") {
				msgChanged = true;
				changed = true;
				const replacementArgs = MINIMAL_VALID_ARGS[block.name] ?? {};
				return { ...block, arguments: { ...replacementArgs } };
			}
			return block;
		});
		return msgChanged ? { ...msg, content } : msg;
	});
	return changed ? next : undefined;
}

function stripPatternMaxLengthConflict(node: unknown): { value: unknown; changed: boolean } {
	if (!node || typeof node !== "object") return { value: node, changed: false };
	if (Array.isArray(node)) {
		let changed = false;
		const next = node.map((item) => {
			const res = stripPatternMaxLengthConflict(item);
			if (res.changed) changed = true;
			return res.value;
		});
		return { value: changed ? next : node, changed };
	}
	const record = node as Record<string, unknown>;
	const hasConflict = typeof record.pattern === "string" && record.maxLength !== undefined;
	let changed = hasConflict;
	const out: Record<string, unknown> = {};
	for (const [key, val] of Object.entries(record)) {
		if (hasConflict && key === "maxLength") continue;
		const res = stripPatternMaxLengthConflict(val);
		if (res.changed) changed = true;
		out[key] = res.value;
	}
	return { value: changed ? out : node, changed };
}

/**
 * Some OpenRouter upstream routers (e.g. Switchpoint for deepseek/deepseek-v4.1-flash-1214)
 * reject tool JSON Schemas that combine `pattern` and `maxLength` on the same string property
 * with HTTP 400 invalid_request. Drop `maxLength` only when paired with `pattern` on outbound
 * tool definitions; runtime tool validation still enforces full limits locally.
 */
export function sanitizeOpenRouterToolSchemas(payload: unknown): unknown {
	if (!payload || typeof payload !== "object") return undefined;
	const record = payload as Record<string, unknown>;
	if (!Array.isArray(record.tools) || record.tools.length === 0) return undefined;
	const res = stripPatternMaxLengthConflict(record.tools);
	if (!res.changed) return undefined;
	return { ...record, tools: res.value };
}

export default function toolLoadoutDiet(pi: ExtensionAPI) {
	// Wired into questionnaire tool's prepareLoadout hook; also sanitize tool JSON Schemas
	// that trigger OpenRouter/Switchpoint's `pattern` + `maxLength` 400 rejection.
	pi.on("before_provider_request", (event: any, ctx) => {
		if (ctx.model?.provider !== "openrouter") return undefined;
		return sanitizeOpenRouterToolSchemas(event?.payload);
	});
}
