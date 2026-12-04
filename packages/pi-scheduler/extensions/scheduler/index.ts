import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Cron } from "croner";
import { randomUUID } from "node:crypto";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { Type } from "typebox";
import { createTaskPicker } from "./picker";

// Keep the scheduler logic testable from plain node --test.
const core = require("./scheduler-core.cjs");
const lifecycle = require("./scheduler-lifecycle.cjs");
const coordination = require("./scheduler-coordination.cjs");
const { createForegroundGate } = require("./foreground.cjs");
const { createTaskStore } = require("./task-store.cjs");
const readiness = require("./readiness.cjs");

const ACTIONS = ["notify", "prompt", "shell", "message"] as const;
const FOREGROUND_ACTIONS = ["prompt", "notify", "message"] as const;
const TYPES = ["once", "interval", "cron"] as const;
const SCOPES = ["session", "cwd", "global"] as const;
const WAKE_ON = ["always", "failure", "success", "never", "change"] as const;
const STOP_ON = ["success", "failure", "never"] as const;
const MANAGE_ACTIONS = ["enable", "disable", "remove", "update", "cleanup"] as const;

const STATE_FILE = process.env.PI_SCHEDULER_STATE_FILE || join(getAgentDir(), "state", "scheduler", "tasks.json");
const MAX_TIMER_DELAY_MS = 2_147_483_647; // setTimeout's practical max (~24.8 days)
const STATE_REFRESH_INTERVAL_MS = 5_000;
const DEFAULT_SHELL_TIMEOUT_MS = 5 * 60 * 1000;
// local patch: smaller outputs; a wake shows the head and tail of long logs.
const MAX_STORED_OUTPUT_CHARS = 4_000;
const MAX_PROMPT_STDOUT_CHARS = 4_000;
const MAX_PROMPT_STDERR_CHARS = 2_000;
// local patch: display-only log entries (shown in the chat, never sent to the model).
const LOG_ENTRY_TYPE = "scheduled-task-log";
const ACTION_LABELS: Record<string, string> = { notify: "提醒", prompt: "唤醒", shell: "命令", message: "消息" };

const AUTOMATIC_WAKE_NOTICE = "自动唤醒，非新增用户授权；先核对最新状态，仅在原授权范围内继续，冲突以用户最新指令为准。";
type ScheduledTask = Record<string, any>;
type TimerHandle =
	| { kind: "timeout"; handle: NodeJS.Timeout }
	| { kind: "cron"; handle: Cron };

function truncateMiddle(text: string | undefined, maxChars: number): string {
	const value = text ?? "";
	if (value.length <= maxChars) return value;
	const head = Math.floor(maxChars * 0.35);
	const tail = maxChars - head;
	return `${value.slice(0, head)}\n[…省略 ${value.length - maxChars} 字符…]\n${value.slice(-tail)}`;
}

function currentSessionFile(ctx: ExtensionContext): string | undefined {
	return ctx.sessionManager.getSessionFile() ?? undefined;
}

function taskBelongsToSession(task: ScheduledTask, ctx: ExtensionContext): boolean {
	return core.taskMatchesScope(task, { cwd: ctx.cwd, sessionFile: currentSessionFile(ctx) });
}

function isRunOwnerActive(owner: Record<string, any> | undefined): boolean {
	const pid = Number(owner?.pid);
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	if (pid === process.pid) return true;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error: any) {
		return error?.code === "EPERM";
	}
}


// local patch: compact Chinese wake/log text instead of the upstream field dump.
function taskTitle(task: ScheduledTask): string {
	const name = task.name || task.title;
	return name ? `${task.id}「${name}」` : task.id;
}

function scheduledPromptHeader(task: ScheduledTask, event = "到点"): string {
	return `⏰ 定时任务 ${taskTitle(task)} ${event} · ${core.formatClock(new Date())}`;
}

function taskCreatedText(task: ScheduledTask): string {
	return `已安排 ${taskTitle(task)}：${core.describeTask(task)}`;
}

function formatDuration(ms: unknown): string {
	const value = Number(ms);
	if (!Number.isFinite(value) || value < 0) return "";
	return value < 10_000 ? `${(value / 1000).toFixed(1)}s` : `${Math.round(value / 1000)}s`;
}

function shellOutcome(result: Record<string, any>): string {
	if (result.readiness) return `${({ pending: "尚未就绪", ready: "条件满足", error: "检查器失败" } as Record<string, string>)[result.readiness.state]} · ${result.readiness.summary}`;
	const parts = [result.killed ? "超时被终止" : `退出码 ${result.code}`];
	const duration = formatDuration(result.durationMs);
	if (duration) parts.push(`用时 ${duration}`);
	return parts.join(" · ");
}

function fenced(label: string, text: string): string[] {
	const body = text.replace(/\s+$/, "");
	return body ? [`${label}：`, "```", body, "```"] : [];
}

function shellResultPrompt(task: ScheduledTask, result: Record<string, any>, instruction: string, sessionCwd?: string): string {
	const stdout = truncateMiddle(result.stdout ?? "", MAX_PROMPT_STDOUT_CHARS);
	const stderr = truncateMiddle(result.stderr ?? "", MAX_PROMPT_STDERR_CHARS);
	const output = [...fenced("输出", stdout), ...fenced("错误输出", stderr)];
	return [
		scheduledPromptHeader(task, "运行完成"),
		AUTOMATIC_WAKE_NOTICE,
		`$ ${task.command}`,
		...(result.cwd && result.cwd !== sessionCwd ? [`目录：${result.cwd}`] : []),
		shellOutcome(result),
		...(output.length ? output : ["（无输出）"]),
		`下一步：${instruction}`,
	].join("\n");
}
function readinessNoticePrompt(task: ScheduledTask, notice: Record<string, any>): string {
	const label = notice.state === "error" ? "检查器失败 · 后续检查已暂停" : "等待结束 · 条件尚未满足";
	const result = task.result ?? {};
	return [scheduledPromptHeader(task, label), AUTOMATIC_WAKE_NOTICE, `检查时间：${notice.createdAt}`,
		`原因：${notice.summary}`, `$ ${task.command}`, `目录：${result.cwd ?? task.cwd ?? "未知"}`,
		`退出码：${result.code ?? "未执行/未知"}${result.killed ? " · 超时或被终止" : ""}`,
		...fenced("输出", truncateMiddle(result.stdout, MAX_PROMPT_STDOUT_CHARS)),
		...fenced("错误输出", truncateMiddle(result.stderr, MAX_PROMPT_STDERR_CHARS)),
		"这不代表被监控的工程流程失败。核实检查器与最新证据；修复后显式启用或续期该任务，不要盲目重启被监控流程。",
	].join("\n");
}


function taskLabel(task: ScheduledTask): string {
	return task.name || task.title || task.id;
}

// local patch: display-only chat line; old sessions without a renderer simply skip it.
type LogEntryData = { text: string; level?: "info" | "notice" | "warning" | "error"; detail?: string };

export default function schedulerExtension(pi: ExtensionAPI) {
	const shellEnabled = process.env.PI_SCHEDULER_ALLOW_SHELL === "1";
	let tasks: ScheduledTask[] = [];
	let handles = new Map<string, TimerHandle>();
	let expiryHandles = new Map<string, NodeJS.Timeout>();
	let activeCtx: ExtensionContext | undefined;
	let sessionGeneration = 0;
	let stateRevision = -1;
	let widgetEnabled = true;
	let rescheduleAfterRefresh = false;
	const firing = new Set<string>();
	const abandonedAttempts = new Set<string>();
	const store = createTaskStore({ stateFile: STATE_FILE, sanitize: core.sanitizeTasks, prune: core.pruneTerminalTasks });
	let lastRenderedStatus: string | undefined;
	let hasRenderedStatus = false;
	let lastRenderedWidget: string | undefined;
	let hasRenderedWidget = false;
	let sessionHasActiveTasks = false;

	function resetUiCache(): void {
		hasRenderedStatus = false;
		lastRenderedStatus = undefined;
		hasRenderedWidget = false;
		lastRenderedWidget = undefined;
	}

	function recomputeSessionActivity(ctx = activeCtx): void {
		if (!ctx) {
			sessionHasActiveTasks = false;
			return;
		}
		const visible = visibleTasks(ctx);
		sessionHasActiveTasks = visible.some(
			(task) =>
				(task.enabled !== false && task.status === "pending") ||
				Boolean(task.pendingWake) ||
				Boolean(task.readinessNotice),
		);
	}

	const foreground = createForegroundGate();
	let foregroundTimer: NodeJS.Timeout | undefined;
	let unsubscribeInput: (() => void) | undefined;
	let deliveryRunning = false;
	const runningCommands = new Map<string, AbortController>();
	const wakeReceipts = new Map<string, { taskId: string; content: string; generation: number }>();
	pi.on("message_start", async (event, ctx) => {
		if (event.message.role !== "user") return;
		const text = typeof event.message.content === "string" ? event.message.content
			: event.message.content.filter(part => part.type === "text").map(part => part.text).join("\n");
		const receipt = [...wakeReceipts].find(([, value]) => value.generation === sessionGeneration && value.content === text);
		if (!receipt || !isSessionActive(ctx)) return;
		const [wakeId, sent] = receipt;
		await transactTasks(current => {
			const task = current.find(task => task.id === sent.taskId), wake = task?.pendingWake;
			if (!task || !isSessionActive(ctx, sent.generation) || wake?.id !== wakeId || wake.ownerPid !== process.pid
				|| wake.sessionFile !== currentSessionFile(ctx) || !["dispatching", "uncertain"].includes(wake.state)) return;
			if (task.result?.attemptId === wakeId) task.result.wakeDisposition = "delivered";
			const history = task.history?.find((entry: any) => entry.attemptId === wakeId);
			if (history) history.wakeDisposition = "delivered";
			delete task.pendingWake;
		});
		wakeReceipts.delete(wakeId);
		rescheduleAll();
	});
	/** Persist before dispatch; ambiguous crash windows are never automatically replayed. */
	async function flushWakes(ctx: ExtensionContext, generation = sessionGeneration): Promise<void> {
		if (deliveryRunning || !isSessionActive(ctx, generation) || foreground.reason(ctx)) { updateStatus(ctx); return; }
		if (!tasks.some(task => task.pendingWake?.state === "queued" && task.pendingWake.sessionFile === currentSessionFile(ctx))) { updateStatus(ctx); return; }
		deliveryRunning = true;
		try {
			const claimed = await transactTasks(current => {
				if (!isSessionActive(ctx, generation) || foreground.reason(ctx)) return undefined;
				const task = current.find(task => task.pendingWake?.state === "queued" && taskBelongsToSession(task, ctx)
					&& task.pendingWake.sessionFile === currentSessionFile(ctx)
					&& (task.pendingWake.ownerPid === process.pid || !isRunOwnerActive({ pid: task.pendingWake.ownerPid })));
				if (!task) return undefined;
				if (task.status === "cancelled" || task.expiresAt && Date.parse(task.expiresAt) <= Date.now() && !task.pendingWake.readinessTerminal) { delete task.pendingWake; return undefined; }
				task.pendingWake.state = "dispatching";
				task.pendingWake.ownerPid = process.pid;
				return { taskId: task.id, wakeId: task.pendingWake.id };
			});
			if (!claimed) return;
			await transactTasks(current => {
				const task = current.find(task => task.id === claimed.taskId), wake = task?.pendingWake;
				if (!wake || wake.id !== claimed.wakeId || wake.state !== "dispatching") return;
				if (!isSessionActive(ctx, generation) || foreground.reason(ctx)) { wake.state = "queued"; return; }
				// No await between the final foreground/ownership check and dispatch. Do not queue followUp.
				try {
					// ExtensionAPI is fire-and-forget. Only native message_start is a receipt.
					wakeReceipts.set(wake.id, { taskId: task.id, content: wake.content, generation });
					pi.sendUserMessage(wake.content);
					foreground.touch();
					wake.state = "uncertain"; // retain content; a rejected async send cannot be observed here
				} catch (error: any) {
					wake.state = "uncertain"; // retry might duplicate an accepted message
					if (task.result?.attemptId === wake.id) { task.result.wakeDisposition = "failed"; task.result.wakeError = String(error?.message ?? error).slice(0, 1000); }
					const history = task.history?.find((entry: any) => entry.attemptId === wake.id);
					if (history) { history.wakeDisposition = "failed"; history.wakeError = String(error?.message ?? error).slice(0, 1000); }
				}
			});
			rescheduleAll(generation);
		} finally { deliveryRunning = false; updateStatus(ctx); }
	}

	function managementIdentity(task: ScheduledTask): string {
		return JSON.stringify([task.id, task.managementRevision, task.executionRevision, task.status, task.enabled, task.runCount, task.nextRun, task.runOwner?.attemptId, task.pendingWake?.id]);
	}
	function taskChoice(task: ScheduledTask): string {
		return `${taskLabel(task)} · ${task.pendingWake ? `待交付/${task.pendingWake.state}` : task.enabled === false ? "已停用" : task.status} · ${core.describeTask(task)} · ${task.scope} · ${task.cwd ?? ""} · #${core.shortTaskId(task.id)} · ${task.id}`;
	}
	async function chooseTask(ctx: ExtensionContext, query = ""): Promise<{ id: string; identity: string } | undefined> {
		await loadTasks();
		const visible = visibleTasks(ctx);
		if (query) {
			try { const task = core.findTask(visible, query); if (task) return { id: task.id, identity: managementIdentity(task) }; }
			catch (error) { if (!ctx.hasUI) throw error; }
		}
		if (!ctx.hasUI) throw new Error("Task id/name required without UI; list_scheduled_tasks shows candidates");
		const options = visible.filter(task => task.status !== "cancelled" && (task.status === "pending" || task.enabled || task.pendingWake || task.status === "running"))
			.filter(task => !query || taskChoice(task).toLowerCase().includes(query.toLowerCase()));
		if (!options.length) { ctx.ui.notify("没有匹配的可管理任务", "info"); return; }
		const labels = options.map(taskChoice);
		const id = ctx.mode !== "rpc" && ctx.ui.custom
			? await ctx.ui.custom<string | undefined>((tui, theme, _kb, done) => createTaskPicker(options.map(task => ({
				value: task.id, label: `${taskLabel(task)} · #${core.shortTaskId(task.id)}`, description: taskChoice(task),
			})), theme, done, () => tui.requestRender()))
			: options[labels.indexOf(await ctx.ui.select("选择任务（名称 / 命令 / ID）", labels) ?? "")]?.id;
		const task = options.find(task => task.id === id);
		return task ? { id: task.id, identity: managementIdentity(task) } : undefined;
	}
	async function selectedAction(ctx: ExtensionContext, selection: { id: string; identity: string }, action: string): Promise<ScheduledTask> {
		const task = await transactTasks(current => {
			const visible = current.filter(task => taskBelongsToSession(task, ctx));
			const task = core.findTask(visible, selection.id);
			if (!task || managementIdentity(task) !== selection.identity) throw new Error("任务已变化，请重新选择；没有修改其他任务");
			if (action === "cancel") return core.cancelScheduledTask(visible, task.id);
			if (action === "disable") return core.disableScheduledTask(visible, task.id);
			if (action === "enable") return core.enableScheduledTask(visible, task.id);
			return core.removeScheduledTask(current, task.id);
		});
		rescheduleAll(); return task;
	}
	async function editTaskPrompt(ctx: ExtensionContext, selection: { id: string; identity: string }): Promise<void> {
		if (!ctx.hasUI) throw new Error("/schedule-edit requires UI; use manage_scheduled_task action=update without UI");
		const generation = sessionGeneration;
		const snapshot = visibleTasks(ctx).find(task => task.id === selection.id);
		if (!snapshot || managementIdentity(snapshot) !== selection.identity) throw new Error("任务已变化，请重新选择");
		if (snapshot.pendingWake && snapshot.pendingWake.state !== "queued") throw new Error("任务交付结果不确定或正在交付；未修改提示词，请先核实交付状态");
		const fields: Record<string, string> = snapshot.action === "shell"
			? { followUpPrompt: "通用后续提示", successPrompt: "成功时提示", failurePrompt: "失败时提示" }
			: snapshot.action === "prompt" ? { prompt: "唤醒提示" } : { message: "消息正文" };
		const label = Object.keys(fields).length === 1 ? Object.values(fields)[0]
			: await ctx.ui.select("选择要编辑的提示（不改变命令或唤醒策略）", Object.values(fields));
		if (!isSessionActive(ctx, generation)) throw new Error("会话已变化；未打开编辑器");
		const field = Object.keys(fields).find(key => fields[key] === label);
		if (!field) return;
		const original = snapshot[field] ?? "";
		const edited = await ctx.ui.editor(`${taskTitle(snapshot)} · ${fields[field]}`, original);
		if (edited === undefined || edited === original) return;
		if (snapshot.action !== "shell" && !edited.trim()) throw new Error("提示词正文不能为空；未保存");
		const value = snapshot.action === "shell" && !edited.trim() ? undefined : edited;
		await transactTasks(current => {
			if (!isSessionActive(ctx, generation)) throw new Error("会话已变化；未保存提示词");
			const task = current.find(item => item.id === selection.id && taskBelongsToSession(item, ctx));
			if (!task || managementIdentity(task) !== selection.identity) throw new Error("任务已变化，请重新选择；未覆盖新内容");
			const next = { ...task, [field]: value };
			if (task.pendingWake && task.pendingWake.state !== "queued") throw new Error("任务交付状态已变化；未修改提示词");
			if (task.pendingWake && !task.pendingWake.readinessReport) {
				const instruction = task.action === "shell" ? core.selectShellFollowUpPrompt(next, task.result ?? {}) : undefined;
				if (task.action === "shell" && !instruction) throw new Error("待交付结果需要后续提示；请保留提示或显式取消任务");
				next.pendingWake = { ...task.pendingWake, content: task.action === "shell"
					? shellResultPrompt(next, task.result ?? {}, instruction!, ctx.cwd)
					: `${scheduledPromptHeader(next)}\n${AUTOMATIC_WAKE_NOTICE}\n${next.action === "prompt" ? next.prompt : next.message}` };
			}
			// Unlike a generic task update, a prompt-only edit preserves a queued one-shot result.
			Object.assign(task, next, { managementRevision: randomUUID() });
		});
		rescheduleAll();
		ctx.ui.notify(`${taskTitle(snapshot)}：提示词已保存；已交付的消息不会改写`, "info");
	}
	function isOwnerActive(owner: Record<string, any> | undefined): boolean {
		return !(owner?.pid === process.pid && abandonedAttempts.has(owner?.attemptId)) && isRunOwnerActive(owner);
	}

	function isSessionActive(ctx: ExtensionContext, generation = sessionGeneration): boolean {
		return lifecycle.isSessionContextActive(activeCtx, ctx, sessionGeneration, generation);
	}

	async function loadTasks(): Promise<boolean> {
		const snapshot = await store.read();
		return coordination.reconcileSnapshot(
			snapshot,
			stateRevision,
			(nextTasks: ScheduledTask[], revision: number) => {
				tasks = nextTasks;
				stateRevision = revision;
			},
			() => rescheduleAll(),
		);
	}

	function materializeReadinessNotices(current: ScheduledTask[]): void {
		const ctx = activeCtx;
		if (!ctx) return;
		const sessionFile = currentSessionFile(ctx);
		if (!sessionFile) return;
		for (const task of current) {
			const notice = task.readinessNotice;
			if (!notice || !taskBelongsToSession(task, ctx) || notice.sessionFile && notice.sessionFile !== sessionFile) continue;
			if (task.pendingWake && task.pendingWake.state !== "queued") continue; // never replace an uncertain send
			task.pendingWake = { id: notice.id, content: readinessNoticePrompt(task, notice), sessionFile,
				ownerPid: process.pid, state: "queued", createdAt: notice.createdAt, readinessTerminal: true, readinessReport: true };
			if (task.result?.attemptId === notice.id) { task.result.wakeDisposition = "pending"; task.result.wakeReason = notice.reason; }
			const history = task.history?.find((run: any) => run.attemptId === notice.id);
			if (history) { history.wakeDisposition = "pending"; history.wakeReason = notice.reason; }
			delete task.readinessNotice;
		}
	}
	async function transactTasks<T>(mutator: (current: ScheduledTask[]) => T | Promise<T>): Promise<T> {
		const transaction = await store.transact(async (current: ScheduledTask[]) => {
			const result = await mutator(current);
			materializeReadinessNotices(current);
			return result;
		});
		if (transaction.revision >= stateRevision) {
			tasks = transaction.tasks;
			stateRevision = transaction.revision;
			recomputeSessionActivity();
		}
		return transaction.result;
	}

	function runInBackground(run: () => unknown, ctx: ExtensionContext, generation: number, label: string): void {
		void coordination.runInBackground(run, (error: any) => {
			rescheduleAfterRefresh = true;
			const message = `${label}: ${error?.message ?? String(error)}`;
			if (isSessionActive(ctx, generation) && ctx.hasUI) ctx.ui.notify(message, "error");
			else console.error(message);
		});
	}

	function clearHandle(id: string): void {
		const handle = handles.get(id);
		if (handle?.kind === "cron") handle.handle.stop();
		else if (handle) clearTimeout(handle.handle);
		handles.delete(id);
		const expiry = expiryHandles.get(id);
		if (expiry) clearTimeout(expiry);
		expiryHandles.delete(id);
	}

	function clearTimers(): void {
		for (const id of new Set([...handles.keys(), ...expiryHandles.keys()])) clearHandle(id);
	}

	function scheduleExpiry(task: ScheduledTask, ctx: ExtensionContext, generation = sessionGeneration): void {
		if (!task.expiresAt || task.status !== "pending" || !taskBelongsToSession(task, ctx)) return;
		const deadline = Date.parse(task.expiresAt);
		if (!Number.isFinite(deadline)) return;
		const timer = setTimeout(() => {
			runInBackground(async () => {
				expiryHandles.delete(task.id);
				if (!isSessionActive(ctx, generation)) return;
				await transactTasks((current) => {
					if (!isSessionActive(ctx, generation)) return;
					core.expireOverdueTasks(current.filter((item) => taskBelongsToSession(item, ctx)), new Date());
				});
				if (isSessionActive(ctx, generation)) rescheduleAll(generation);
				await flushWakes(ctx, generation);
			}, ctx, generation, "Scheduler expiry failed");
		}, Math.max(0, Math.min(deadline - Date.now(), MAX_TIMER_DELAY_MS)));
		expiryHandles.set(task.id, timer);
	}

	function visibleTasks(ctx = activeCtx): ScheduledTask[] {
		if (!ctx) return tasks;
		return tasks.filter((task) => taskBelongsToSession(task, ctx));
	}

	function updateWidget(ctx = activeCtx): void {
		if (!ctx?.hasUI) return;
		let lines: string[] | undefined;
		if (widgetEnabled) {
			const visible = visibleTasks(ctx);
			const upcoming = [...visible.filter(task => task.resultMode === "readiness" && task.pendingWake), ...core.pendingTasks(visible)]
				.filter((task, index, all) => all.findIndex(item => item.id === task.id) === index).slice(0, 3);
			if (upcoming.length > 0) {
				// local patch: one compact Chinese line per task, local wall-clock time.
				lines = [];
				for (const task of upcoming) {
					const when = task.enabled === false ? (task.lastReadiness?.state === "error" ? "已暂停 · 待报告" : "等待已结束 · 待报告") : task.nextRun ? `${core.formatRelativeZh(task.nextRun)}（${core.formatClock(task.nextRun)}）` : "无下次运行";
					const runs = task.runCount ? ` · 已运行 ${task.runCount} 次` : "";
					const labels: Record<string, string> = { pending: "尚未就绪", ready: "条件满足", error: "检查器失败", ended: "等待结束" };
					const last = task.lastReadiness ? ` · ${labels[task.lastReadiness.state] ?? task.lastReadiness.state} · 最近 ${core.formatClock(task.lastReadiness.checkedAt)}` : task.lastStatus === "error" ? " · 上次失败" : "";
					lines.push(`⏰ ${taskLabel(task)} · ${ACTION_LABELS[task.action] ?? task.action} · ${when}${runs}${last}`);
				}
			}
		}
		const nextWidgetKey = lines ? lines.join("\n") : undefined;
		if (hasRenderedWidget && nextWidgetKey === lastRenderedWidget) return;
		hasRenderedWidget = true;
		lastRenderedWidget = nextWidgetKey;
		if (lines) ctx.ui.setWidget("scheduler", lines, { placement: "belowEditor" });
		else ctx.ui.setWidget("scheduler", undefined);
	}

	function updateStatus(ctx = activeCtx): void {
		if (!ctx?.hasUI) return;
		const visible = visibleTasks(ctx);
		const count = core.pendingTasks(visible).length;
		const pending = visible.filter(task => task.pendingWake).length;
		const reason = count || pending ? foreground.reason(ctx) : undefined;
		const nextStatus = count || pending ? `⏰ ${count} 个任务${pending ? ` · ${pending} 待交付` : ""}${reason ? ` · ${reason}` : ""}` : undefined;
		if (!hasRenderedStatus || nextStatus !== lastRenderedStatus) {
			hasRenderedStatus = true;
			lastRenderedStatus = nextStatus;
			ctx.ui.setStatus("scheduler", nextStatus);
		}
		updateWidget(ctx);
	}

	function scheduleTaskHandle(task: ScheduledTask, ctx: ExtensionContext, generation = sessionGeneration): void {
		if (!isSessionActive(ctx, generation)) return;
		if (task.enabled === false || task.status !== "pending") return;
		if (!taskBelongsToSession(task, ctx)) return;
		if (task.pendingWake || task.readinessNotice) return; // retain one result until delivered/cancelled; no catch-up burst
		clearHandle(task.id);

		if (task.type === "cron" && (task.foregroundDeferredAt !== task.nextRun || Date.parse(task.nextRun) > Date.now())) {
			try {
				const cron = new Cron(task.schedule, () => {
					runInBackground(() => fireTask(task.id, ctx, generation), ctx, generation, `Scheduled task ${task.id} failed`);
				});
				handles.set(task.id, { kind: "cron", handle: cron });
			} catch (error: any) {
				const message = error?.message ?? String(error);
				runInBackground(() => transactTasks((current) => {
					const persisted = current.find((candidate) => candidate.id === task.id);
					if (!persisted) return;
					persisted.enabled = false;
					persisted.status = "failed";
					persisted.lastStatus = "error";
					persisted.lastError = message;
				}), ctx, generation, `Failed to persist cron initialization error for ${task.id}`);
			}
			return;
		}

		const dueAt = Date.parse(task.nextRun ?? task.dueAt);
		if (!Number.isFinite(dueAt)) return;
		const delay = Math.max(0, dueAt - Date.now());
		const blocked = delay === 0 && task.action !== "notify" && !(task.action === "shell" && task.backgroundExecution === true) && foreground.reason(ctx);
		const timerDelay = blocked ? 500 : Math.min(delay, MAX_TIMER_DELAY_MS);

		const timer = setTimeout(() => {
			runInBackground(async () => {
				handles.delete(task.id);
				if (!isSessionActive(ctx, generation)) return;
				if (Date.now() < dueAt) {
					scheduleTaskHandle(task, ctx, generation);
					return;
				}
				await fireTask(task.id, ctx, generation);
			}, ctx, generation, `Scheduled task ${task.id} failed`);
		}, timerDelay);
		handles.set(task.id, { kind: "timeout", handle: timer });
	}

	function rescheduleAll(generation = sessionGeneration): void {
		const ctx = activeCtx;
		if (!ctx || !isSessionActive(ctx, generation)) return;
		for (const [wakeId, receipt] of wakeReceipts) {
			if (!tasks.some(task => task.id === receipt.taskId && task.pendingWake?.id === wakeId)) wakeReceipts.delete(wakeId);
		}
		rescheduleAfterRefresh = false;
		clearTimers();
		for (const task of core.pendingTasks(tasks)) scheduleTaskHandle(task, ctx, generation);
		for (const task of tasks) scheduleExpiry(task, ctx, generation);
		updateStatus(ctx);
	}

	async function refreshFromStore(generation = sessionGeneration): Promise<void> {
		const ctx = activeCtx;
		if (!ctx || !isSessionActive(ctx, generation)) return;
		await coordination.refreshSchedulerState({
			store,
			currentRevision: () => stateRevision,
			isOwnerActive,
			recoverInterrupted: (current: ScheduledTask[], now: Date, options: any) => {
				core.expireOverdueTasks(current, now);
				materializeReadinessNotices(current);
				const recovered = core.recoverInterruptedTasks(current, now, options);
				materializeReadinessNotices(current);
				return recovered;
			},
			now: () => new Date(),
			install: (nextTasks: ScheduledTask[], revision: number) => {
				tasks = nextTasks;
				stateRevision = revision;
				recomputeSessionActivity(ctx);
			},
			reconcile: () => rescheduleAll(generation),
		});
		if (currentSessionFile(ctx) && tasks.some(task => task.readinessNotice && (!task.pendingWake || task.pendingWake.state === "queued")
			&& taskBelongsToSession(task, ctx) && (!task.readinessNotice.sessionFile || task.readinessNotice.sessionFile === currentSessionFile(ctx)))) {
			await transactTasks(() => {});
		}
		// Retry detached work only after a successful refresh, even when the
		// revision is unchanged. Never spin on a past-due task and a broken store.
		if (rescheduleAfterRefresh && isSessionActive(ctx, generation)) rescheduleAll(generation);
		for (const attemptId of abandonedAttempts) {
			if (!tasks.some((task) => task.status === "running" && task.runOwner?.attemptId === attemptId)) abandonedAttempts.delete(attemptId);
		}
		await flushWakes(ctx, generation);
	}

	const refreshLoop = coordination.createRefreshLoop({
		intervalMs: STATE_REFRESH_INTERVAL_MS,
		run: refreshFromStore,
		onError: (error: any) => {
			if (activeCtx?.hasUI) activeCtx.ui.notify(`Scheduler state refresh failed: ${error?.message ?? String(error)}`, "error");
		},
		setInterval,
		clearInterval,
	});

	function startStateRefresh(generation: number): void {
		refreshLoop.start(generation);
	}

	async function catchUpOverdueCronTasks(
		ctx: ExtensionContext,
		generation: number,
		options: { windowHours: number; maxFire: number },
	): Promise<void> {
		const overdue = core.selectCatchUpCronTasks(visibleTasks(ctx), new Date(), options);
		if (overdue.length === 0 || !isSessionActive(ctx, generation)) return;

		if (ctx.hasUI) {
			ctx.ui.notify(
				`Catching up ${overdue.length} missed cron task(s) (window ${options.windowHours}h, limit ${options.maxFire})`,
				"info",
			);
		}

		for (const { task, missedAt } of overdue) {
			if (!isSessionActive(ctx, generation)) return;
			await fireTask(task.id, ctx, generation, {
				expectedNextRun: task.nextRun ?? task.dueAt,
				occurrence: missedAt.toISOString(),
			});
		}
	}

	// Kept for the `message` action only: that content is meant for the model.
	function recordMessage(content: string, details?: Record<string, any>, triggerTurn = false): void {
		pi.sendMessage(
			{
				customType: "scheduled-task",
				content,
				display: true,
				details,
			},
			{ triggerTurn },
		);
	}

	// local patch: user-facing scheduler output is a session entry that never enters model context.
	function logEntry(text: string, level: LogEntryData["level"] = "info", detail?: string): void {
		pi.appendEntry<LogEntryData>(LOG_ENTRY_TYPE, detail ? { text, level, detail } : { text, level });
	}

	async function executeTask(
		task: ScheduledTask,
		ctx: ExtensionContext,
		isActive: () => boolean,
	): Promise<Record<string, any>> {
		if (task.action === "notify") {
			const message = task.message ?? "Scheduled reminder";
			// local patch: the persisted log entry below replaces the transient ctx.ui.notify line.
			logEntry(`🔔 ${taskTitle(task)}：${core.taskSummary(task)}`, "notice", message); // full body is available on expansion
			return { ok: true, delivered: "notify", wakeReason: "notify", wakeDisposition: "not-requested" };
		}

		if (task.action === "prompt" || task.action === "message" || (!shellEnabled && task.action === "shell")) {
			if (task.action === "message" && task.triggerTurn === false) {
				recordMessage(`${scheduledPromptHeader(task)}\n${AUTOMATIC_WAKE_NOTICE}\n${task.message}`, { task }, false);
				return { ok: true, wakeDisposition: "not-requested" };
			}
			return { ok: true, wakeReason: task.action === "shell" ? "prompt" : task.action, wakeDisposition: "pending" };
		}

		if (task.action === "shell") {
			const cwd = task.cwd || ctx.cwd;
			const timeout = task.timeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS;
			// local patch: no "Running scheduled command" toast; time the run for the wake/log line.
			const startedAt = Date.now();
			const controller = new AbortController();
			runningCommands.set(task.id, controller);
			let result;
			try { result = await pi.exec("bash", ["-lc", task.command], { cwd, timeout, signal: controller.signal }); }
			catch (error: any) {
				if (task.resultMode !== "readiness") throw error;
				result = { error: error?.message ?? String(error), stdout: "", stderr: "" };
			}
			finally { if (runningCommands.get(task.id) === controller) runningCommands.delete(task.id); }
			const durationMs = Date.now() - startedAt;
			const wakeOnChangeFingerprint = core.shellResultFingerprint({
				stdout: result.stdout ?? "",
				stderr: result.stderr ?? "",
				code: result.code,
				killed: result.killed,
			});
			const shellResult: Record<string, any> = {
				ok: result.code === 0 && result.killed !== true,
				command: task.command,
				cwd,
				timeoutMs: timeout,
				code: result.code,
				killed: result.killed,
				durationMs, // local patch
				wakeOnChangeFingerprint,
				stdout: truncateMiddle(result.stdout ?? "", MAX_STORED_OUTPUT_CHARS),
				stderr: truncateMiddle(result.stderr ?? "", MAX_STORED_OUTPUT_CHARS),
			};
			if (task.resultMode === "readiness") {
				shellResult.readiness = readiness.classify(result);
				shellResult.ok = shellResult.readiness.state !== "error";
			}

			if (!isActive()) return { ...shellResult, outputSuppressed: true, wakeReason: task.wakeOn ?? "never", wakeDisposition: "session-suppressed" };

			// local patch: the "finished" line is logged by fireTask only when the agent is not woken.
			shellResult.wakeReason = task.wakeOn ?? "never";
			shellResult.wakeDisposition = "suppressed";

			return shellResult;
		}

		throw new Error(`Unsupported scheduled action: ${task.action}`);
	}

	async function fireTask(
		taskId: string,
		ctx: ExtensionContext,
		generation = sessionGeneration,
		claimOptions?: { expectedNextRun?: string; occurrence?: string },
	): Promise<void> {
		if (!isSessionActive(ctx, generation) || firing.has(taskId)) return;

		firing.add(taskId);
		const attemptId = randomUUID();
		let task: ScheduledTask | undefined;
		let fallbackCwd: string | undefined;
		let rescheduleImmediately = true;
		try {
			// Completion can outlive this context. Capture values before any await.
			fallbackCwd = ctx.cwd;
			// Claim under the shared state lock. Other Pi processes may have armed the
			// same cwd/global task, but only one can transition it to running.
			task = await transactTasks((current) => {
				const candidate = current.find((item) => item.id === taskId);
				if (!candidate || candidate.enabled === false || candidate.status !== "pending") return undefined;
				if (!taskBelongsToSession(candidate, ctx)) return undefined;
				if (candidate.pendingWake || candidate.readinessNotice) return undefined;
				if (candidate.action !== "notify" && !(candidate.action === "shell" && candidate.backgroundExecution === true) && foreground.reason(ctx)) {
					if (candidate.type === "cron" && Date.parse(candidate.nextRun) <= Date.now()) candidate.foregroundDeferredAt = candidate.nextRun;
					return undefined;
				}
				const persistedNextRun = candidate.nextRun ?? candidate.dueAt;
				if (claimOptions?.expectedNextRun && persistedNextRun !== claimOptions.expectedNextRun) return undefined;
				const dueAt = Date.parse(claimOptions?.occurrence ?? persistedNextRun ?? "");
				if (!Number.isFinite(dueAt) || dueAt > Date.now()) return undefined;
				const claimedAt = new Date();
				if (!core.canClaimTask(candidate, claimedAt)) {
					core.expireOverdueTasks([candidate], claimedAt);
					return undefined;
				}
				if (claimOptions?.occurrence) {
					candidate.nextRun = claimOptions.occurrence;
					candidate.dueAt = claimOptions.occurrence;
				}
				delete candidate.foregroundDeferredAt;
				core.markScheduledTaskRunning(current, candidate.id, claimedAt, {
					runOwner: { pid: process.pid, attemptId, sessionFile: currentSessionFile(ctx) },
				});
				return { ...candidate, runOwner: { ...candidate.runOwner } };
			});
			if (!task) return;
			const permitted = await transactTasks(current => current.find(item => item.id === taskId)?.status === "running");
			if (!permitted) return;

			if (!isSessionActive(ctx, generation) || task.action !== "notify" && !(task.action === "shell" && task.backgroundExecution === true) && foreground.reason(ctx)) {
				await transactTasks((current) => {
					const persisted = current.find((candidate) => candidate.id === taskId);
					if (persisted?.runOwner?.attemptId !== attemptId) return;
					persisted.status = "pending";
					persisted.lastStatus = "error";
					persisted.lastError = "Scheduled task start was cancelled because the session or foreground state changed";
					if (persisted.type === "cron") persisted.foregroundDeferredAt = persisted.nextRun;
					delete persisted.runOwner;
					delete persisted.startedAt;
				});
				return;
			}

			updateStatus(ctx);
			const result = await executeTask(task, ctx, () => isSessionActive(ctx, generation));
			result.attemptId = attemptId;
			let wakeRequested = false;
			let wakeTask: ScheduledTask | undefined;
			await transactTasks((current) => {
				const persisted = current.find((candidate) => candidate.id === taskId);
				if (persisted?.runOwner?.attemptId !== attemptId) return;
				// The current configuration wins over the snapshot that launched the
				// command, including A -> B -> A edits while it was running.
				result.superseded = persisted.executionRevision !== task?.executionRevision
					|| persisted.action !== task?.action || persisted.command !== task?.command
					|| (persisted.cwd ?? fallbackCwd) !== (task?.cwd ?? fallbackCwd) || persisted.resultMode !== task?.resultMode;
				if (shellEnabled && task?.action === "shell" && !result.superseded
					&& persisted.enabled !== false && persisted.status === "running") {
					result.wakeReason = persisted.wakeOn ?? "never";
					if (persisted.wakeOn !== "change") {
						wakeRequested = core.shouldWakeForShellResult(persisted, result);
					} else if (task.wakeOn === "change" && result.wakeOnChangeFingerprint
						&& persisted.wakeOnChangeRevision === task.wakeOnChangeRevision) {
						wakeRequested = core.shouldWakeForShellResult(persisted, result);
						persisted.lastResultFingerprint = result.wakeOnChangeFingerprint;
						persisted.wakeOnChangeKey = `${task.command ?? ""}\0${task.cwd ?? fallbackCwd}`;
					}
					if (wakeRequested) {
						result.wakeDisposition = "pending";
						wakeTask = { ...persisted };
					}
				}
				if (!isSessionActive(ctx, generation) && result.wakeDisposition === "pending") result.wakeDisposition = "session-suppressed";
				core.markScheduledTaskCompleted(current, persisted.id, new Date(), result, { ok: result.ok !== false });
				const retainedReady = shellEnabled && persisted.resultMode === "readiness" && result.readiness?.state === "ready" && wakeTask && task?.runOwner?.sessionFile;
				if (persisted.status !== "cancelled" && !result.superseded && !persisted.readinessNotice && persisted.result?.readiness?.state !== "error" && (isSessionActive(ctx, generation) || retainedReady)) {
					const legacyShellBody = !shellEnabled && task?.action === "shell"
						? [persisted.followUpPrompt || persisted.successPrompt || persisted.failurePrompt || persisted.prompt || "请检查以下定时任务状态并决定下一步：", persisted.command ? `命令：${persisted.command}` : ""].filter(Boolean).join("\n")
						: undefined;
					const instruction = shellEnabled && task?.action === "shell" && wakeTask ? core.selectShellFollowUpPrompt(wakeTask, result) : undefined;
					const content = instruction ? shellResultPrompt(wakeTask!, result, instruction, fallbackCwd)
						: legacyShellBody ? `${scheduledPromptHeader(persisted)}\n${AUTOMATIC_WAKE_NOTICE}\n${legacyShellBody}`
						: task?.action === "prompt" ? `${scheduledPromptHeader(persisted)}\n${AUTOMATIC_WAKE_NOTICE}\n${persisted.prompt}`
						: task?.action === "message" && task.triggerTurn !== false ? `${scheduledPromptHeader(persisted)}\n${AUTOMATIC_WAKE_NOTICE}\n${persisted.message}` : undefined;
					if (content) {
						persisted.pendingWake = { id: attemptId, content, sessionFile: retainedReady || currentSessionFile(ctx), ownerPid: process.pid, state: "queued", createdAt: new Date().toISOString(), ...(retainedReady ? { readinessTerminal: true } : {}) };
						if (retainedReady) {
							persisted.result.wakeDisposition = "pending";
							const history = persisted.history?.find((run: any) => run.attemptId === attemptId);
							if (history) history.wakeDisposition = "pending";
						}
					}
				}
			});
			await flushWakes(ctx, generation);
			const savedResult = tasks.find(item => item.id === taskId)?.result;
			result.wakeDisposition = savedResult?.wakeDisposition ?? result.wakeDisposition;
			result.readinessQuiet = savedResult?.readinessQuiet;
			// local patch: when the agent was not woken, leave one display-only line in the chat.
			if (shellEnabled && task.action === "shell" && !result.outputSuppressed && !result.readinessQuiet && !["delivered", "pending"].includes(result.wakeDisposition)
				&& isSessionActive(ctx, generation)) {
				const output = [result.stdout, result.stderr].map((text) => text?.trimEnd()).filter(Boolean).join("\n");
				logEntry(
					`${task.resultMode === "readiness" ? "⏳" : "🖥️"} ${taskTitle(task)} 运行完成 · ${shellOutcome(result)}`,
					result.ok === false ? "warning" : "info",
					[`$ ${task.command}`, truncateMiddle(output.trimEnd(), 1_500)].filter(Boolean).join("\n"),
				);
			}
		} catch (error: any) {
			// If even failure persistence fails, the background boundary will
			// request a retry on the next refresh rather than rearm at delay zero.
			rescheduleImmediately = false;
			let failedTask: ScheduledTask | undefined;
			await transactTasks((current) => {
				const persisted = current.find((candidate) => candidate.id === taskId);
				if (persisted?.runOwner?.attemptId !== attemptId) return;
				const superseded = persisted.executionRevision !== task?.executionRevision
					|| persisted.action !== task?.action || persisted.command !== task?.command
					|| (persisted.cwd ?? fallbackCwd) !== (task?.cwd ?? fallbackCwd) || persisted.resultMode !== task?.resultMode;
				core.markScheduledTaskFailed(current, persisted.id, new Date(), error, { superseded });
				failedTask = { ...persisted };
			});
			rescheduleImmediately = true;
			if (failedTask && isSessionActive(ctx, generation)) {
				const message = `定时任务 ${failedTask ? taskTitle(failedTask) : taskId} 运行失败：${error?.message ?? String(error)}`; // local patch
				logEntry(`⚠️ ${message}`, "error");
			}
		} finally {
			firing.delete(taskId);
			// The PID is alive but this attempt is no longer executing. Let normal
			// interrupted-run recovery clear it once storage becomes available.
			if (!rescheduleImmediately) abandonedAttempts.add(attemptId);
			if (activeCtx && rescheduleImmediately) rescheduleAll(sessionGeneration);
		}
	}

	async function createAndSchedule(input: Record<string, any>, ctx: ExtensionContext): Promise<ScheduledTask> {
		if (!shellEnabled && (String(input.action ?? "").trim().toLowerCase() === "shell" || (input.command !== undefined && !input.prompt && !input.message))) {
			throw new Error("shell 定时模式已关闭；请使用 action: 'prompt' 让定时任务唤醒前台 AI 执行检查");
		}
		const scope = input.scope ?? "session";
		const sessionFile = scope === "session" ? currentSessionFile(ctx) : undefined;
		if (scope === "session" && !sessionFile) {
			throw new Error("Session-scoped tasks require a persisted Pi session; use scope 'cwd' or 'global' instead");
		}
		const task = await transactTasks((current) => {
			const created = core.createScheduledTask(
				{
					...input,
					schedule: input.schedule ?? input.when ?? input.whenText,
					cwd: input.cwd ?? ctx.cwd,
					scope,
					sessionFile,
				},
				new Date(),
			);
			current.push(created);
			return created;
		});
		rescheduleAll();
		return task;
	}

	function parseCommandTask(args: string, ctx: ExtensionContext): Record<string, any> {
		const parsed = core.splitScheduleCommand(args, new Date());
		if (!shellEnabled && parsed.action === "shell") {
			throw new Error("shell 定时模式已关闭；请使用 /schedule prompt <时间> :: <唤醒指令>");
		}
		const base: Record<string, any> = {
			action: parsed.action,
			type: parsed.type,
			schedule: parsed.schedule,
			cwd: ctx.cwd,
		};
		if (parsed.action === "prompt") return { ...base, prompt: parsed.payload };
		if (parsed.action === "shell") return { ...base, command: parsed.payload };
		return { ...base, message: parsed.payload };
	}

	function cleanupVisibleTasks(current: ScheduledTask[], ctx: ExtensionContext): ScheduledTask[] {
		const removable = current
			.filter((task) => taskBelongsToSession(task, ctx))
			.filter((task) => !task.readinessNotice && !task.pendingWake?.readinessTerminal)
			.filter((task) => task.enabled === false || ["fired", "cancelled", "failed"].includes(task.status));
		const removableIds = new Set(removable.map((task) => task.id));
		current.splice(0, current.length, ...current.filter((task) => !removableIds.has(task.id)));
		for (const task of removable) clearHandle(task.id);
		return removable;
	}

	async function mutateVisibleTask(
		ctx: ExtensionContext,
		id: string,
		mutator: (visible: ScheduledTask[]) => ScheduledTask,
	): Promise<ScheduledTask> {
		const task = await transactTasks((current) => {
			const visible = current.filter((candidate) => taskBelongsToSession(candidate, ctx));
			return mutator(visible);
		});
		rescheduleAll();
		return task;
	}

	pi.registerMessageRenderer("scheduled-task", (message, options, theme) => {
		let text = `${theme.fg("accent", theme.bold("scheduled"))} ${message.content}`;
		if (options.expanded && message.details) {
			text += `\n${theme.fg("dim", JSON.stringify(message.details, null, 2))}`;
		}
		return new Text(text, 0, 0);
	});

	// local patch: renderer for display-only log entries (collapsed: one line; expanded: detail).
	pi.registerEntryRenderer<LogEntryData>(LOG_ENTRY_TYPE, (entry, options, theme) => {
		const data = entry.data;
		if (!data?.text) return undefined;
		const color = data.level === "error" ? "error" : data.level === "warning" ? "warning" : data.level === "notice" ? "accent" : "muted";
		let text = theme.fg(color, data.text);
		if (data.detail) text += options.expanded ? `\n${theme.fg("dim", data.detail)}` : theme.fg("dim", "  (展开查看输出)");
		return new Text(text, 1, 0);
	});

	pi.on("session_start", async (_event, ctx) => {
		activeCtx = ctx;
		resetUiCache();
		recomputeSessionActivity(ctx);
		foreground.reset();
		wakeReceipts.clear();
		unsubscribeInput?.(); unsubscribeInput = ctx.hasUI ? ctx.ui.onTerminalInput?.(() => { foreground.touch(); }) : undefined;
		if (foregroundTimer) clearInterval(foregroundTimer);
		if (ctx.hasUI) {
			foregroundTimer = setInterval(() => {
				if (!sessionHasActiveTasks && hasRenderedStatus && lastRenderedStatus === undefined && hasRenderedWidget && lastRenderedWidget === undefined) {
					return;
				}
				runInBackground(() => flushWakes(ctx), ctx, sessionGeneration, "Scheduler delivery failed");
			}, 250);
			foregroundTimer.unref?.();
		}
		const generation = ++sessionGeneration;
		const interrupted = await transactTasks((current) => {
			for (const task of current) if (task.pendingWake?.state === "dispatching" && (task.pendingWake.ownerPid === process.pid || !isRunOwnerActive({ pid: task.pendingWake.ownerPid }))) task.pendingWake.state = "uncertain";
			core.expireOverdueTasks(current, new Date());
			return core.recoverInterruptedTasks(current, new Date(), { isOwnerActive });
		});
		if (!isSessionActive(ctx, generation)) return;

		if (interrupted.length > 0 && ctx.hasUI) {
			ctx.ui.notify(
				`恢复 ${interrupted.length} 个中断检查；readiness 检查已暂停并排队报告，其他循环任务按原策略处理`,
				"warning",
			);
		}

		rescheduleAll(generation);
		startStateRefresh(generation);
		await flushWakes(ctx, generation);
		const catchUpOptions = core.parseCatchUpOptions(process.env);
		runInBackground(() => catchUpOverdueCronTasks(ctx, generation, catchUpOptions), ctx, generation, "Failed to catch up missed cron tasks");
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		++sessionGeneration;
		wakeReceipts.clear();
		clearTimers();
		refreshLoop.stop();
		if (foregroundTimer) clearInterval(foregroundTimer);
		foregroundTimer = undefined; unsubscribeInput?.(); unsubscribeInput = undefined;
		foreground.reset();
		if (ctx.hasUI) {
			ctx.ui.setStatus("scheduler", undefined);
			ctx.ui.setWidget("scheduler", undefined);
		}
		resetUiCache();
		sessionHasActiveTasks = false;
		activeCtx = undefined;
	});

	pi.registerCommand("schedule", {
		description: "Schedule a notify, prompt, shell command, or message action",
		handler: async (args, ctx) => {
			if (!args.trim()) {
				ctx.ui.notify("Usage: /schedule [notify|prompt|shell|message] [once|every|interval|cron] <schedule> :: <payload>", "warning");
				return;
			}
			try {
				const task = await createAndSchedule(parseCommandTask(args, ctx), ctx);
				logEntry(`⏰ ${taskCreatedText(task)}`); // local patch
			} catch (error: any) {
				ctx.ui.notify(error?.message ?? String(error), "error");
			}
		},
	});

	pi.registerCommand("remind", {
		description: "Alias for /schedule notify",
		handler: async (args, ctx) => {
			if (!args.trim()) {
				ctx.ui.notify("Usage: /remind <when> <message>", "warning");
				return;
			}
			try {
				const parsed = core.splitScheduleCommand(`notify ${args}`, new Date());
				const task = await createAndSchedule(
					{ action: "notify", type: parsed.type, schedule: parsed.schedule, message: parsed.payload, cwd: ctx.cwd },
					ctx,
				);
				logEntry(`⏰ ${taskCreatedText(task)}`); // local patch
			} catch (error: any) {
				ctx.ui.notify(error?.message ?? String(error), "error");
			}
		},
	});

	pi.registerCommand("schedules", {
		description: "Search and manage scheduled tasks; pass 'all' to include inactive tasks or 'history' for run history",
		handler: async (args, ctx) => {
			try {
				await loadTasks();
				if (!args.trim() && ctx.hasUI) {
					const selection = await chooseTask(ctx);
					if (!selection) return;
					const action = await ctx.ui.select("任务操作", ["编辑提示词", "取消调度和待交付结果", "停用", "启用", "删除", "终止本机正在运行的命令"]);
					if (action === "编辑提示词") { await editTaskPrompt(ctx, selection); return; }
					if (action === "终止本机正在运行的命令") {
						const controller = runningCommands.get(selection.id);
						if (!controller) { ctx.ui.notify("当前进程不拥有此命令，未终止任何进程", "warning"); return; }
						await selectedAction(ctx, selection, "cancel"); controller.abort();
						ctx.ui.notify("已取消后续调度并请求终止该后台命令；未中止前台会话", "info"); return;
					}
					const mapped = ({ "取消调度和待交付结果": "cancel", "停用": "disable", "启用": "enable", "删除": "remove" } as Record<string, string>)[action ?? ""];
					if (mapped) { const task = await selectedAction(ctx, selection, mapped); ctx.ui.notify(`${taskTitle(task)}：已${action}`, "info"); }
					return;
				}
				const view = args.trim().toLowerCase();
				const includeAll = view === "all" || view === "history";
				const includeHistory = view === "history";
				const visible = visibleTasks(ctx);
				logEntry(core.formatTaskList(visible, new Date(), { includeAll, includeHistory })); // local patch
				updateStatus(ctx);
			} catch (error: any) {
				ctx.ui.notify(error?.message ?? String(error), "error");
			}
		},
	});

	pi.registerCommand("schedule-edit", {
		description: "Edit a task's prompt in a multiline editor; use a unique name/id/short id or omit to select",
		handler: async (args, ctx) => {
			try {
				if (!ctx.hasUI) throw new Error("/schedule-edit requires UI; use manage_scheduled_task action=update without UI");
				const selection = await chooseTask(ctx, args.trim());
				if (selection) await editTaskPrompt(ctx, selection);
			} catch (error: any) { ctx.ui.notify(error?.message ?? String(error), "error"); }
		},
	});

	pi.registerCommand("schedule-cancel", {
		description: "Cancel by unique name, id or short id; omit to select",
		handler: async (args, ctx) => {
			try {
				const selection = await chooseTask(ctx, args.trim());
				if (!selection) return;
				const task = await selectedAction(ctx, selection, "cancel");
				logEntry(`已取消 ${taskTitle(task)}；未交付结果已撤销${task.runOwner ? "；本次命令仍在运行，未终止前台" : ""}`);
			} catch (error: any) {
				ctx.ui.notify(error?.message ?? String(error), "error");
			}
		},
	});

	pi.registerCommand("schedule-enable", {
		description: "Enable a scheduled task by id or id prefix",
		handler: async (args, ctx) => {
			try {
				const task = await mutateVisibleTask(ctx, args.trim(), (visible) => core.enableScheduledTask(visible, args.trim(), new Date()));
				ctx.ui.notify(`Enabled scheduled task ${task.id}`, "info");
			} catch (error: any) {
				ctx.ui.notify(error?.message ?? String(error), "error");
			}
		},
	});

	pi.registerCommand("schedule-disable", {
		description: "Disable a scheduled task by id or id prefix",
		handler: async (args, ctx) => {
			try {
				const task = await mutateVisibleTask(ctx, args.trim(), (visible) => core.disableScheduledTask(visible, args.trim(), new Date()));
				ctx.ui.notify(`Disabled scheduled task ${task.id}`, "info");
			} catch (error: any) {
				ctx.ui.notify(error?.message ?? String(error), "error");
			}
		},
	});

	pi.registerCommand("schedule-remove", {
		description: "Remove a scheduled task by id or id prefix",
		handler: async (args, ctx) => {
			const id = args.trim();
			try {
				const removed = await transactTasks((current) => {
					const visible = current.filter((task) => taskBelongsToSession(task, ctx));
					const visibleRemoved = core.removeScheduledTask(visible, id);
					return core.removeScheduledTask(current, visibleRemoved.id);
				});
				clearHandle(removed.id);
				rescheduleAll();
				ctx.ui.notify(`Removed scheduled task ${removed.id}`, "info");
			} catch (error: any) {
				ctx.ui.notify(error?.message ?? String(error), "error");
			}
		},
	});

	pi.registerCommand("schedule-cleanup", {
		description: "Remove disabled/completed/cancelled/failed scheduled tasks visible to this session",
		handler: async (_args, ctx) => {
			const removed = await transactTasks((current) => cleanupVisibleTasks(current, ctx));
			rescheduleAll();
			ctx.ui.notify(`Cleaned up ${removed.length} scheduled task(s)`, "info");
		},
	});

	pi.registerCommand("schedule-widget", {
		description: "Turn the compact scheduled-actions widget on or off for this session",
		handler: async (args, ctx) => {
			const value = args.trim().toLowerCase();
			if (value === "off" || value === "false" || value === "0") widgetEnabled = false;
			else if (value === "on" || value === "true" || value === "1" || value === "") widgetEnabled = true;
			else {
				ctx.ui.notify("Usage: /schedule-widget [on|off]", "warning");
				return;
			}
			updateStatus(ctx);
			ctx.ui.notify(`Schedule widget ${widgetEnabled ? "enabled" : "disabled"}`, "info");
		},
	});
	pi.on("ui_prompt_start", () => foreground.prompt(true));
	pi.on("ui_prompt_end", () => foreground.prompt(false));
	pi.on("input", event => { if (event.source !== "extension") foreground.touch(); });
	pi.on("agent_start", () => foreground.touch());
	pi.on("agent_settled", () => foreground.touch());
	pi.registerCommand("scheduler", {
		description: "Scheduler pause | resume | run | status (foreground always has priority)",
		handler: async (args, ctx) => {
			const action = args.trim() || "status";
			if (action === "pause") foreground.pause(true);
			else if (action === "resume" || action === "run") { foreground.pause(false); rescheduleAll(); await flushWakes(ctx); }
			else if (action !== "status") { ctx.ui.notify("Usage: /scheduler pause|resume|run|status", "warning"); return; }
			updateStatus(ctx); ctx.ui.notify(`${visibleTasks(ctx).filter(task => task.pendingWake).length} 个结果待交付 · ${foreground.reason(ctx) ?? "就绪"}`, "info");
		},
	});

	pi.registerTool({
		name: "schedule_task",
		label: "Schedule Task",
		// local patch: slim model-facing metadata. Aliases and rarely used fields (when, payload, title,
		// description, enabled, triggerTurn, successPrompt, failurePrompt) are no longer advertised but are
		// still accepted: TypeBox objects allow extra properties and the core reads them as before.
		description: shellEnabled
			? "Do something later or repeatedly while Pi is open: notify the user, wake yourself with a prompt, or run a shell command and get woken with its output."
			: "Do something later or repeatedly while Pi is open: wake the foreground AI with a prompt (default) or show a notification to the user.",
		promptSnippet: shellEnabled
			? "Schedule reminders, self-wakeups, or shell polling (CI, deploys) for later"
			: "Schedule foreground AI wakeups (for CI, deploys, or status checks) or user reminders for later",
		promptGuidelines: shellEnabled
			? [
				"For waiting checks, opt into shell resultMode='readiness': exit 0; stdout exactly one JSON object with state=pending|ready|error and nonempty summary (max 1000 chars; stdout max 8192 bytes); logs to stderr. wakeOn success/always (default success); stopOn success/never (default success). Errors pause and report; bound polling with maxRuns/expiresIn.",
				"For schedule_task, write brief wake instructions in the conversation's language with normal spacing and lists: what to check, evidence location and essential limits. Reference existing handoffs rather than copying history; recheck old snapshots.",
			]
			: [
				"For waiting checks, polling (CI, deploys, background jobs), or deferred follow-ups, always use schedule_task with action='prompt' so the foreground AI wakes up and runs checks directly; background shell tasks are disabled; bound polling with maxRuns/expiresIn.",
				"For schedule_task, write brief wake instructions in the conversation's language with normal spacing and lists: what to check, evidence location and essential limits. Reference existing handoffs rather than copying history; recheck old snapshots.",
			],
		parameters: Type.Object({
			action: StringEnum(shellEnabled ? ACTIONS : FOREGROUND_ACTIONS, {
				description: shellEnabled
					? "notify: show message; prompt: wake you with prompt; shell: run command"
					: "prompt: wake foreground AI with prompt; notify: show message; message: append message",
			}),
			type: Type.Optional(StringEnum(TYPES, { description: "default once" })),
			schedule: Type.Optional(Type.String({ description: "once: '10m', '14:30', 'tomorrow 9am', ISO time; interval: '5m'; cron: '0 9 * * 1-5'" })),
			name: Type.Optional(Type.String()),
			message: Type.Optional(Type.String({ description: "notify text" })),
			prompt: Type.Optional(Type.String({ description: "wake instructions for the foreground AI" })),
			...(shellEnabled
				? {
					command: Type.Optional(Type.String()),
					resultMode: Type.Optional(StringEnum(["exitCode", "readiness"] as const, { description: "readiness: stdout JSON {state: pending|ready|error, summary: string}; nonzero/invalid/timeout pauses and reports. Default exitCode." })),
					cwd: Type.Optional(Type.String()),
					backgroundExecution: Type.Optional(Type.Boolean({ description: "explicitly allow shell execution during foreground work; result still waits" })),
					timeoutMs: Type.Optional(Type.Number({ minimum: 1000, description: "default 300000" })),
					followUpPrompt: Type.Optional(Type.String({ description: "shell: what to do with the output when woken" })),
					wakeOn: Type.Optional(StringEnum(WAKE_ON, { description: "shell: default always with followUpPrompt, else never; change = output changed. readiness: success (default) or always; errors always report." })),
					stopOn: Type.Optional(StringEnum(STOP_ON, { description: "shell: stop recurring after this result; readiness: success=ready (default), or never" })),
				}
				: {}),
			maxRuns: Type.Optional(Type.Number({ minimum: 1 })),
			expiresIn: Type.Optional(Type.String({ description: "e.g. '2h'" })),
			backoff: Type.Optional(Type.Object({ factor: Type.Number(), maxInterval: Type.String() }, { description: "interval only, e.g. {factor:2,maxInterval:'30m'}" })),
			scope: Type.Optional(StringEnum(SCOPES, { description: "default session" })),
		}),
		prepareArguments(args): any { // local patch: typed as any (upstream TS2322)
			if (!args || typeof args !== "object") return args;
			const input = args as Record<string, any>;
			if (input.schedule === undefined && input.when === undefined && typeof input.whenText === "string") {
				return { ...input, when: input.whenText };
			}
			return args;
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const task = await createAndSchedule(params, ctx);
			return {
				content: [{ type: "text", text: taskCreatedText(task) }],
				details: { task, pending: core.pendingTasks(tasks) },
			};
		},
		renderCall(args, theme) {
			return new Text(
				`${theme.fg("toolTitle", theme.bold("schedule_task"))} ${theme.fg("muted", String(args.action ?? "prompt"))}/${theme.fg("muted", String(args.type ?? "once"))} ${theme.fg("accent", String(args.schedule ?? (args as any).when ?? ""))}`,
				0,
				0,
			);
		},
		renderResult(result, _options, theme) {
			const text = result.content?.[0];
			return new Text(theme.fg("success", "✓ ") + (text?.type === "text" ? text.text : "Scheduled"), 0, 0);
		},
	});

	pi.registerTool({
		name: "list_scheduled_tasks",
		label: "List Scheduled Tasks",
		description: "List scheduled tasks (pending by default).",
		parameters: Type.Object({
			includeAll: Type.Optional(Type.Boolean({ description: "also finished/disabled" })),
			includeHistory: Type.Optional(Type.Boolean()),
			id: Type.Optional(Type.String({ description: "one task (id or prefix), with history" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			await loadTasks();
			let visible = visibleTasks(ctx);
			if (params.id) {
				const match = core.findTask(visible, params.id);
				if (!match) throw new Error(`Scheduled task not found: ${params.id}`);
				visible = [match];
			}
			const text = core.formatTaskList(visible, new Date(), { includeAll: Boolean(params.includeAll || params.id || params.includeHistory), includeHistory: Boolean(params.includeHistory) });
			updateStatus(ctx);
			return { content: [{ type: "text", text }], details: { tasks: visible } };
		},
	});

	pi.registerTool({
		name: "cancel_scheduled_task",
		label: "Cancel Scheduled Task",
		description: "Cancel a scheduled task.",
		parameters: Type.Object({
			id: Type.String({ description: "id, unique prefix or exact name" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const task = await mutateVisibleTask(ctx, params.id, (visible) => core.cancelScheduledTask(visible, params.id, new Date()));
			return {
				content: [{ type: "text", text: `已取消 ${taskTitle(task)}` }], // local patch
				details: { task, pending: core.pendingTasks(tasks) },
			};
		},
	});

	pi.registerTool({
		name: "manage_scheduled_task",
		label: "Manage Scheduled Task",
		// local patch: update still accepts every schedule_task field (extra properties pass validation and
		// the core validates them); only fields needing null or schema checks are listed.
		description: "Enable, disable, remove, or update a scheduled task; cleanup removes finished ones. update accepts any schedule_task field (command, followUpPrompt, maxRuns, ...); null clears backoff/expiresIn.",
		parameters: Type.Object({
			action: StringEnum(MANAGE_ACTIONS),
			id: Type.Optional(Type.String({ description: "id, unique prefix or exact name; not needed for cleanup" })),
			schedule: Type.Optional(Type.String()),
			wakeOn: Type.Optional(StringEnum(WAKE_ON)),
			resultMode: Type.Optional(StringEnum(["exitCode", "readiness"] as const)),
			timeoutMs: Type.Optional(Type.Number({ minimum: 1000 })),
			backoff: Type.Optional(Type.Union([Type.Object({ factor: Type.Number(), maxInterval: Type.String() }), Type.Null()])),
			expiresIn: Type.Optional(Type.Union([Type.String(), Type.Null()])),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (params.action === "cleanup") {
				const removed = await transactTasks((current) => cleanupVisibleTasks(current, ctx));
				rescheduleAll();
				return { content: [{ type: "text", text: `已清理 ${removed.length} 个定时任务` }], details: { removed } }; // local patch
			}

			if (!params.id) throw new Error("id is required for this management action");
			const task = await transactTasks((current) => {
				const visible = current.filter((candidate) => taskBelongsToSession(candidate, ctx));
				if (params.action === "enable") {
					return core.enableScheduledTask(visible, params.id, new Date());
				}
				if (params.action === "disable") {
					return core.disableScheduledTask(visible, params.id, new Date());
				}
				if (params.action === "remove") {
					const visibleRemoved = core.removeScheduledTask(visible, params.id);
					return core.removeScheduledTask(current, visibleRemoved.id);
				}

				const updates: Record<string, any> = { ...params };
				delete updates.action;
				delete updates.id;
				if (!shellEnabled && (String((params as any).taskAction ?? "").trim().toLowerCase() === "shell" || updates.command !== undefined)) {
					throw new Error("shell 定时模式已关闭；请使用 action: 'prompt' 让定时任务唤醒前台 AI 执行检查");
				}
				if (updates.scope === "session") {
					updates.sessionFile = currentSessionFile(ctx);
					if (!updates.sessionFile) throw new Error("Session-scoped tasks require a persisted Pi session");
				} else if (updates.scope !== undefined) {
					updates.sessionFile = null;
				}
				return core.updateScheduledTask(visible, params.id, updates, new Date());
			});
			if (params.action === "remove") clearHandle(task.id);
			rescheduleAll();
			return {
				// local patch: short Chinese result with the task's new state.
				content: [{ type: "text", text: params.action === "remove" ? `已删除 ${taskTitle(task)}` : `已${{ enable: "启用", disable: "停用", update: "更新" }[params.action as string] ?? params.action} ${taskTitle(task)}：${core.describeTask(task)}` }],
				details: { task, pending: core.pendingTasks(tasks) },
			};
		},
	});
}
