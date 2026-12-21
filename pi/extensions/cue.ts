/**
 * Cue — lightweight post-turn user-facing thinking cue (0 main-context pollution).
 *
 * Runs asynchronously ONLY after the primary agent finishes outputting (`agent_settled`).
 * Speaks to the human operator (not the primary agent), stays silent on routine turns,
 * renders a clean multi-line widget above the editor with top/bottom rules only (no
 * left/right vertical borders for easy macOS copy-paste), and reports status alongside
 * `advisor` in the bottom status bar.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { uuidv7, type Message, type Model, type ThinkingLevel } from "@earendil-works/pi-ai";
import {
  convertToLlm,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type AutocompleteItem,
  type Component,
} from "@earendil-works/pi-tui";

const CUE_WIDGET_ID = "cue-nudge";
const CUE_STATUS_ID = "cue";
const VALID_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;
type CueEffort = (typeof VALID_EFFORTS)[number];
const VALID_THINKING = new Set<string>(["minimal", "low", "medium", "high", "xhigh"]);
const GREETING_RE = /^(?:hi|hello|hey|ok|okay|thanks|thx|好的|收到|谢谢|明白|行|嗯|继续|开始|可以|没问题|我reload\s*了)[!！.。?？\s]*$/i;

export interface CueConfig {
  enabled: boolean;
  model: string;
  maxRecentMessages: number;
  minReplyChars: number;
}

export const DEFAULT_CUE_CONFIG: CueConfig = {
  enabled: true,
  model: "openrouter/deepseek/deepseek-v4.1-flash-1214:high",
  maxRecentMessages: 16,
  minReplyChars: 40,
};

const FALLBACK_CORE = [
  "共通底线：",
  "- 依据优先：适用于技术和非技术思考，紧扣目标、约束、材料、观察和验证结果，不凭空编造。",
  "- 区分确定性：明确区分「已知事实」「探索假设」与「已确认结论」，未验证的推断不包装成确定结论。",
  "- 不把赞同当验证：多个角色（或同一对话多轮）的赞同不等于独立验证；结论成立必须看实际证据与边界。",
  "- 直击要害且公平：用大白话短句直说重点，不客套、不铺垫、不为反对而反对、不硬找茬；证据充分就明确认可。",
  "- 便于扫读：短句为主，每条尽量不超过两行，避免多层嵌套和长段落。",
].join("\n");

export const CUE_MAX_LINES = 6;
export const MANUAL_NO_SUPPLEMENT_TEXT = "目前没有发现值得补充的点。";

const FALLBACK_CUE_PROMPT = [
  "你是用户的随身思考搭档（对**用户**说话，不是对主 Agent 说话），自然、克制、有帮助。",
  "根据当前进展，每次只围绕 1 个最有价值的点给用户一条补充：",
  "- 有明确问题时（通常 3–5 行）：说清具体问题、依据、影响和处理方向，不夸大；",
  "- 进展正常、没发现明显问题时（通常 1–3 行）：给一个相关的小提醒、新角度或顺手可做的下一步；",
  "- 当前目标已经完成时（通常 1–2 行）：帮助用户收口（如保存成果、交接或结束），不要不断制造新任务；",
  "- 没有任何有价值的补充时（例如单纯查 API/概念、简单确认或已完整回答且无后续动作，不必硬补延伸知识）：直接只输出一个词 SILENT。",
  "不要默认认为当前方案有问题，不要为了显得聪明而硬找漏洞、追求反直觉或提出尖锐质疑，不要重复主 Agent 已说清楚的内容。",
  "防脑补：你看的是带 `[…truncated]` 的近期摘要，看不全的地方不要断言“漏写了/有 Bug”，明确标为待确认的可能性。",
  "样式：严禁标题（#）/代码块/工单标签；不必套固定栏目；最多 6 个非空内容行；可按需使用 `⚡ `、`💡 `、`→ `，但不强制每条都带追问。",
  "仅确有必要展开时才顺带建议 `/btw-next`（多个方向）、`/btw-grill`（深入推敲逻辑）或 `/btw-leader`（改善表达），不要每条提醒都附带命令。",
].join("\n");

function getAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

function readTrimmed(filePath: string): string | null {
  try {
    const raw = fs.readFileSync(filePath, "utf8").trim();
    return raw || null;
  } catch {
    return null;
  }
}

export function loadCueConfig(cwd: string, agentDir = getAgentDir()): CueConfig {
  const merged: CueConfig = { ...DEFAULT_CUE_CONFIG };
  for (const file of [
    path.join(agentDir, "cue", "config.json"),
    path.join(cwd, ".pi", "cue", "config.json"),
  ]) {
    try {
      if (!fs.existsSync(file)) continue;
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!parsed || typeof parsed !== "object") continue;
      if (typeof parsed.enabled === "boolean") merged.enabled = parsed.enabled;
      if (typeof parsed.model === "string" && parsed.model.trim()) merged.model = parsed.model.trim();
      if (typeof parsed.maxRecentMessages === "number" && parsed.maxRecentMessages >= 2) {
        merged.maxRecentMessages = Math.floor(parsed.maxRecentMessages);
      }
      if (typeof parsed.minReplyChars === "number" && parsed.minReplyChars >= 0) {
        merged.minReplyChars = Math.floor(parsed.minReplyChars);
      }
    } catch {
      // Ignore malformed local overrides and fall back to defaults.
    }
  }
  return merged;
}

export function saveUserCueConfig(patch: Partial<CueConfig>, agentDir = getAgentDir()): string {
  const file = path.join(agentDir, "cue", "config.json");
  let current: Record<string, unknown> = { ...DEFAULT_CUE_CONFIG };
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) current = parsed;
    }
  } catch {}
  const next = { ...current, ...patch };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + "\n", "utf8");
  return file;
}

export function loadCueSystemPrompt(
  cwd: string,
  agentDir = getAgentDir(),
  options: { force?: boolean } = {},
): string {
  const core =
    readTrimmed(path.join(cwd, ".pi", "cue", "core.md")) ??
    readTrimmed(path.join(agentDir, "cue", "core.md")) ??
    FALLBACK_CORE;
  const prompt =
    readTrimmed(path.join(cwd, ".pi", "cue", "prompts", "cue.md")) ??
    readTrimmed(path.join(agentDir, "cue", "prompts", "cue.md")) ??
    FALLBACK_CUE_PROMPT;
  const base = `${core}\n\n${prompt}`;
  if (!options.force) return base;
  return [
    base,
    "### 手动触发说明（`/cue now`）",
    "本次是用户主动执行 `/cue now`，希望你检查一下当前进展有没有值得补充的点。",
    "- 如果有明确问题、有帮助的轻提醒、顺手可做的下一步，或适合收口的提示，正常输出（1–6 行）。",
    "- 如果确实没有任何有价值的补充，**不要为了凑数编造问题或制造新任务**，请直接输出 `SILENT`（或只回复一句「目前没有发现值得补充的点。」）。",
  ].join("\n\n");
}

export function buildCueUserMessage(
  transcript: string,
  options: { force?: boolean; focus?: string } = {},
): string {
  if (!options.force) {
    return `以下是主会话最近几轮记录：\n\n${transcript}`;
  }
  const focus = options.focus?.trim();
  const header = [
    "【用户主动执行 `/cue now`：请检查当前进展是否有值得补充的点；有则给出 1–6 行自然克制的补充或收口提醒，确实没有就直接输出 `SILENT` 或坦诚说明无补充，不要硬编】",
    ...(focus ? [`本次重点关注：${focus}`] : []),
    "",
    "以下是主会话最近几轮记录：",
    "",
  ];
  return `${header.join("\n")}${transcript}`;
}

export function splitModelSelectorEffort(selector: string): { base: string; effort?: CueEffort } {
  const trimmed = selector.trim();
  const colon = trimmed.lastIndexOf(":");
  if (colon > trimmed.indexOf("/")) {
    const suffix = trimmed.slice(colon + 1).toLowerCase();
    if ((VALID_EFFORTS as readonly string[]).includes(suffix)) {
      return { base: trimmed.slice(0, colon), effort: suffix as CueEffort };
    }
  }
  return { base: trimmed };
}

export function formatModelWithEffort(selector: string, effort: CueEffort): string {
  const { base } = splitModelSelectorEffort(selector);
  return effort === "off" ? base : `${base}:${effort}`;
}

export function cleanModelName(modelKey: string | undefined): string | undefined {
  if (!modelKey) return undefined;
  const { base } = splitModelSelectorEffort(modelKey);
  const parts = base.split("/").filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : base;
}

export function formatCueStatusBar(options: {
  enabled: boolean;
  running: boolean;
  modelSelector?: string;
  thinkingLevel?: ThinkingLevel;
  missingModel?: boolean;
}): string {
  if (!options.enabled) {
    return options.missingModel ? "cue: OFF (no model) ⚠" : "cue: OFF";
  }
  const clean = cleanModelName(options.modelSelector) ?? "model";
  const effortTag = options.thinkingLevel ? `:${options.thinkingLevel}` : "";
  return options.running ? `cue: ${clean}${effortTag} …` : `cue: ${clean}${effortTag} ON`;
}

export function resolveCueModel(
  selector: string,
  available: readonly Model<any>[],
): { model: Model<any>; thinkingLevel?: ThinkingLevel } | undefined {
  const findExact = (key: string): Model<any> | undefined => {
    const sep = key.indexOf("/");
    if (sep <= 0) return undefined;
    const provider = key.slice(0, sep);
    const id = key.slice(sep + 1);
    return available.find((m) => m.provider === provider && m.id === id);
  };
  const trimmed = selector.trim();
  if (!trimmed) return undefined;
  const direct = findExact(trimmed);
  if (direct) return { model: direct };
  const colon = trimmed.lastIndexOf(":");
  if (colon > trimmed.indexOf("/")) {
    const level = trimmed.slice(colon + 1).toLowerCase();
    if (VALID_THINKING.has(level)) {
      const stripped = trimmed.slice(0, colon);
      const model = findExact(stripped);
      if (model) return { model, thinkingLevel: level as ThinkingLevel };
    }
    if (level === "off") {
      const stripped = trimmed.slice(0, colon);
      const model = findExact(stripped);
      if (model) return { model, thinkingLevel: undefined };
    }
  }
  return undefined;
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block: any) => (block?.type === "text" && typeof block.text === "string" ? block.text : ""))
    .filter(Boolean)
    .join("\n");
}

const DIFF_TOOL_NAMES = new Set(["replace", "replace_match", "insert", "write", "edit", "apply_patch", "move", "copy"]);

function clipWithMarker(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)} […truncated, ${text.length} chars total]`;
}

export function summarizeRecentBranch(branch: readonly SessionEntry[], maxMessages: number): {
  transcript: string;
  lastUserText: string;
  lastAssistantText: string;
  hadToolCallsInLastTurn: boolean;
  lastStopReason: string | undefined;
} {
  const rawMessages: any[] = [];
  for (const entry of branch) {
    if (entry.type === "message") rawMessages.push(entry.message);
    else if (entry.type === "compaction") {
      rawMessages.push({
        role: "compactionSummary",
        summary: entry.summary,
        tokensBefore: entry.tokensBefore,
        timestamp: new Date(entry.timestamp).getTime(),
      });
    }
  }
  const allLlm = convertToLlm(rawMessages);
  let lastUserIdx = -1;
  for (let i = allLlm.length - 1; i >= 0; i--) {
    if (allLlm[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  let lastUserText = "";
  let lastAssistantText = "";
  let hadToolCallsInLastTurn = false;
  let lastStopReason: string | undefined;

  if (lastUserIdx >= 0) {
    lastUserText = extractText(allLlm[lastUserIdx].content).trim();
    for (let i = lastUserIdx + 1; i < allLlm.length; i++) {
      const m: any = allLlm[i];
      if (m.role === "assistant") {
        const text = extractText(m.content).trim();
        if (text) lastAssistantText = text;
        if (Array.isArray(m.content) && m.content.some((b: any) => b?.type === "toolCall")) {
          hadToolCallsInLastTurn = true;
        }
        if (typeof m.stopReason === "string") lastStopReason = m.stopReason;
      }
    }
  }

  const windowStart = Math.max(0, allLlm.length - maxMessages);
  const windowed =
    lastUserIdx >= 0 && lastUserIdx < windowStart
      ? [allLlm[lastUserIdx], ...allLlm.slice(windowStart)]
      : allLlm.slice(windowStart);

  let lastAssistantWindowIdx = -1;
  for (let i = windowed.length - 1; i >= 0; i--) {
    if ((windowed[i] as any)?.role === "assistant") {
      lastAssistantWindowIdx = i;
      break;
    }
  }

  const lines: string[] = [];
  for (let idx = 0; idx < windowed.length; idx++) {
    const m: any = windowed[idx];
    if (m.role === "user") {
      const text = extractText(m.content).trim();
      if (text) lines.push(`[USER]\n${clipWithMarker(text, 1500)}`);
    } else if (m.role === "assistant") {
      const text = extractText(m.content).trim();
      const tools = Array.isArray(m.content)
        ? m.content
            .filter((b: any) => b?.type === "toolCall")
            .map((b: any) => `${b.name}(${clipWithMarker(JSON.stringify(b.arguments ?? {}), 140)})`)
        : [];
      const parts: string[] = [];
      if (tools.length > 0) parts.push(`tools: ${tools.join(", ")}`);
      const textLimit = idx === lastAssistantWindowIdx ? 4000 : 1600;
      if (text) parts.push(clipWithMarker(text, textLimit));
      if (parts.length > 0) lines.push(`[ASSISTANT]\n${parts.join("\n")}`);
    } else if (m.role === "toolResult") {
      const raw = extractText(m.content).trim();
      const toolName = String(m.toolName ?? "tool");
      let preview: string;
      if (m.isError) {
        preview = clipWithMarker(raw, 1000);
      } else if (DIFF_TOOL_NAMES.has(toolName)) {
        preview = clipWithMarker(raw, 1500);
      } else {
        const rawLines = raw.split("\n");
        const head = rawLines.slice(0, 6).join("\n");
        if (rawLines.length > 6 || head.length > 360) {
          const clippedHead = head.length > 360 ? head.slice(0, 360) : head;
          preview = `${clippedHead} […truncated, ${rawLines.length} lines / ${raw.length} chars total]`;
        } else {
          preview = head;
        }
      }
      lines.push(`[TOOL ${toolName}${m.isError ? " ERROR" : ""}] ${preview}`);
    }
  }

  return {
    transcript: lines.join("\n\n"),
    lastUserText,
    lastAssistantText,
    hadToolCallsInLastTurn,
    lastStopReason,
  };
}

export function shouldRunCueForTurn(input: {
  lastUserText: string;
  lastAssistantText: string;
  hadToolCallsInLastTurn: boolean;
  lastStopReason?: string;
  minReplyChars: number;
}): boolean {
  if (!input.lastAssistantText) return false;
  if (input.lastStopReason && input.lastStopReason !== "stop") return false;
  if (input.hadToolCallsInLastTurn) return true;
  if (GREETING_RE.test(input.lastUserText) && input.lastAssistantText.length < input.minReplyChars * 2) {
    return false;
  }
  const trimmedUser = input.lastUserText.trim();
  const isRoutineAck =
    trimmedUser.length <= 16 &&
    /^(?:ok|okay|yes|yep|sure|thanks|thank you|got it|done|lgtm|好|好的|可以|行|嗯|收到|继续|谢谢|推送吧?|提交吧?|push吧?)[!！。.~～]*$/i.test(
      trimmedUser,
    );
  if (isRoutineAck && input.lastAssistantText.length < input.minReplyChars * 4) {
    return false;
  }
  return input.lastAssistantText.length >= input.minReplyChars;
}

export function parseCueOutput(raw: string, options: { maxLines?: number } = {}): string[] | null {
  const cleaned = raw
    .replace(/^```[\w-]*\n?/gm, "")
    .replace(/```$/gm, "")
    .trim();
  if (!cleaned || /^SILENT\b/i.test(cleaned)) return null;
  const maxLines = Math.max(1, options.maxLines ?? CUE_MAX_LINES);
  const lines = cleaned
    .split("\n")
    .map((line) =>
      line
        .replace(/^[│┃|\s•*-]+(?=(?:⚡|💡|→))/, "")
        .replace(/^[│┃|]+\s*/, "")
        .trim(),
    )
    .filter((line) => line.length > 0 && !/^#{1,6}\s/.test(line) && !/^[-─━]+$/.test(line));
  if (lines.length === 0 || /^SILENT\b/i.test(lines[0])) return null;
  return lines.slice(0, maxLines);
}

/**
 * Full-width rendering with top and bottom horizontal rules ONLY — zero left/right
 * vertical borders so macOS terminal drag-selection copies pure text cleanly.
 */
export function renderCueLines(
  cueLines: readonly string[],
  width: number,
  theme: { fg: (color: any, text: string) => string; bold: (text: string) => string },
): string[] {
  if (width <= 0 || cueLines.length === 0) return [];
  const boxWidth = width;
  const label = "── cue ";
  const top =
    visibleWidth(label) >= boxWidth
      ? truncateToWidth(label, boxWidth, "")
      : `${label}${"─".repeat(Math.max(0, boxWidth - visibleWidth(label)))}`;
  const bottom = "─".repeat(boxWidth);
  const out: string[] = [theme.fg("dim", top)];
  cueLines.forEach((rawLine, index) => {
    const prevLine = index > 0 ? cueLines[index - 1] : "";
    const addBreathingLine =
      index > 0 &&
      (cueLines.length <= 2 || (rawLine.startsWith("→ ") && !prevLine.startsWith("→ ")));
    if (addBreathingLine) out.push("");
    let styled: string;
    if (rawLine.startsWith("⚡ ")) {
      styled = `${theme.fg("warning", theme.bold("⚡"))} ${rawLine.slice("⚡ ".length)}`;
    } else if (rawLine.startsWith("💡 ")) {
      styled = `${theme.fg("warning", theme.bold("💡"))} ${rawLine.slice("💡 ".length)}`;
    } else if (rawLine.startsWith("→ ")) {
      styled = `${theme.fg("accent", theme.bold("→"))} ${rawLine.slice("→ ".length)}`;
    } else {
      styled = rawLine;
    }
    const wrapped = wrapTextWithAnsi(styled, Math.max(1, boxWidth));
    for (const part of wrapped) out.push(part);
  });
  out.push(theme.fg("dim", bottom));
  return out;
}

class CueWidgetComponent implements Component {
  constructor(
    private readonly cueLines: readonly string[],
    private readonly theme: any,
  ) {}
  invalidate(): void {}
  render(width: number): string[] {
    return renderCueLines(this.cueLines, width, this.theme);
  }
}

const CUE_COMPLETIONS: readonly AutocompleteItem[] = [
  { value: "on", label: "on", description: "开启回合后思维提示" },
  { value: "off", label: "off", description: "关闭回合后思维提示" },
  { value: "now", label: "now", description: "立刻针对当前进展生成一次提示" },
  { value: "model", label: "model [provider/id[:effort]]", description: "查看或切换 cue 模型（并保存）" },
  { value: "effort", label: "effort [off|minimal|low|medium|high|xhigh]", description: "切换 cue 思考深度（并保存）" },
  { value: "clear", label: "clear", description: "清除当前提示卡片" },
  { value: "status", label: "status", description: "查看 cue 开关、模型与思考深度" },
];

export default function cueExtension(pi: ExtensionAPI): void {
  let config: CueConfig = { ...DEFAULT_CUE_CONFIG };
  let enabled = false;
  let running = false;
  let missingModel = false;
  let disabledReason: string | undefined;
  let activeModel: Model<any> | undefined;
  let activeThinking: ThinkingLevel | undefined;
  if (typeof pi.registerEntryRenderer === "function") {
    pi.registerEntryRenderer<{ lines?: string[] }>(CUE_WIDGET_ID, (entry, _options, theme) => {
      const lines = Array.isArray(entry.data?.lines)
        ? entry.data.lines.filter((line): line is string => typeof line === "string" && line.length > 0)
        : [];
      return lines.length > 0 ? new CueWidgetComponent(lines, theme) : undefined;
    });
  }
  let generation = 0;
  let inFlightAbort: AbortController | undefined;
  let inFlightQueue: Promise<void> = Promise.resolve();
  let lastCtx: ExtensionContext | undefined;
  let lastOutcome = "未触发";
  let sessionManualOff = false;
  let lastConfigSignature = "";
  let configWatchers: fs.FSWatcher[] = [];
  let configDebounceTimer: ReturnType<typeof setTimeout> | undefined;

  function cueConfigPaths(cwd: string, agentDir = getAgentDir()): string[] {
    return [
      path.join(agentDir, "cue", "config.json"),
      path.join(cwd, ".pi", "cue", "config.json"),
    ];
  }

  function readCueConfigSignature(cwd: string, agentDir = getAgentDir()): string {
    return cueConfigPaths(cwd, agentDir)
      .map((file) => {
        try {
          const st = fs.statSync(file);
          return `${st.mtimeMs}:${st.size}`;
        } catch {
          return "missing";
        }
      })
      .join("|");
  }

  function stopConfigWatchers(): void {
    if (configDebounceTimer) {
      clearTimeout(configDebounceTimer);
      configDebounceTimer = undefined;
    }
    for (const watcher of configWatchers) {
      try {
        watcher.close();
      } catch {}
    }
    configWatchers = [];
  }

  function syncConfigIfChanged(ctx = lastCtx): boolean {
    if (!ctx) return false;
    const signature = readCueConfigSignature(ctx.cwd);
    if (signature === lastConfigSignature) return false;
    lastConfigSignature = signature;
    if (sessionManualOff) {
      config = loadCueConfig(ctx.cwd);
      updateStatusBar(ctx);
      return false;
    }
    configureForContext(ctx, { notifyOnMissing: false });
    return true;
  }

  function scheduleConfigHotSync(): void {
    if (configDebounceTimer) clearTimeout(configDebounceTimer);
    configDebounceTimer = setTimeout(() => {
      configDebounceTimer = undefined;
      syncConfigIfChanged(lastCtx);
    }, 120);
    configDebounceTimer.unref?.();
  }

  function startConfigWatchers(ctx: ExtensionContext): void {
    stopConfigWatchers();
    const dirs = new Set(cueConfigPaths(ctx.cwd).map((file) => path.dirname(file)));
    for (const dir of dirs) {
      try {
        if (!fs.existsSync(dir)) continue;
        const watcher = fs.watch(dir, (_eventType, filename) => {
          if (!filename || filename === "config.json") {
            scheduleConfigHotSync();
          }
        });
        watcher.on("error", () => {
          try {
            watcher.close();
          } catch {}
        });
        watcher.unref?.();
        configWatchers.push(watcher);
      } catch {
        // Fall back gracefully to mtime check inside scheduleCue().
      }
    }
  }
  function lastMessageEntryId(branch: readonly SessionEntry[]): string | null {
    for (let i = branch.length - 1; i >= 0; i--) {
      if (branch[i]?.type === "message") return branch[i].id;
    }
    return null;
  }

  function updateStatusBar(ctx = lastCtx): void {
    if (!ctx?.hasUI || typeof ctx.ui.setStatus !== "function") return;
    ctx.ui.setStatus(
      CUE_STATUS_ID,
      formatCueStatusBar({
        enabled,
        running,
        modelSelector: config.model,
        thinkingLevel: activeThinking,
        missingModel,
      }),
    );
  }

  function clearWidget(ctx = lastCtx): void {
    if (!ctx?.hasUI) return;
    ctx.ui.setWidget(CUE_WIDGET_ID, undefined);
  }

  function cancelAndClear(ctx = lastCtx): void {
    generation += 1;
    inFlightAbort?.abort();
    inFlightAbort = undefined;
    running = false;
    clearWidget(ctx);
    updateStatusBar(ctx);
  }

  function configureForContext(
    ctx: ExtensionContext,
    options: { notifyOnMissing?: boolean; forceEnable?: boolean; overrideModel?: string } = {},
  ): boolean {
    lastCtx = ctx;
    config = loadCueConfig(ctx.cwd);
    lastConfigSignature = readCueConfigSignature(ctx.cwd);
    if (options.overrideModel) config.model = options.overrideModel;
    const wantEnabled = options.forceEnable ?? config.enabled;
    if (!wantEnabled) {
      enabled = false;
      missingModel = false;
      disabledReason = "disabled by config";
      activeModel = undefined;
      activeThinking = undefined;
      updateStatusBar(ctx);
      return false;
    }
    const available = ctx.modelRegistry.getAvailable();
    const resolved = resolveCueModel(config.model, available);
    if (!resolved) {
      enabled = false;
      missingModel = true;
      activeModel = undefined;
      activeThinking = undefined;
      disabledReason = `未找到可用模型 ${config.model}`;
      updateStatusBar(ctx);
      if (options.notifyOnMissing && ctx.hasUI) {
        ctx.ui.notify(`cue 已关闭：${disabledReason}（可用 /cue model 切换或检查凭据）`, "warning");
      }
      return false;
    }
    enabled = true;
    missingModel = false;
    disabledReason = undefined;
    activeModel = resolved.model;
    activeThinking = resolved.thinkingLevel;
    updateStatusBar(ctx);
    return true;
  }

  function scheduleCue(ctx: ExtensionContext, force = false, focus = ""): void {
    lastCtx = ctx;
    syncConfigIfChanged(ctx);
    if (!enabled || !activeModel || !ctx.hasUI) return;
    if (!force && (!ctx.isIdle() || ctx.hasPendingMessages())) return;

    const initialBranch = ctx.sessionManager.getBranch();
    const summary = summarizeRecentBranch(initialBranch, config.maxRecentMessages);
    if (!summary.transcript) {
      lastOutcome = "skipped (empty transcript)";
      if (force) ctx.ui.notify("cue：当前会话暂无可分析的记录。", "info");
      return;
    }
    if (!force && !shouldRunCueForTurn({ ...summary, minReplyChars: config.minReplyChars })) {
      lastOutcome = "skipped (routine/short turn)";
      return;
    }

    if (force) ctx.ui.notify("cue 正在后台生成提示…", "info");

    const myGen = ++generation;
    inFlightAbort?.abort();
    const controller = new AbortController();
    inFlightAbort = controller;
    // Compare the latest real `type: "message"` entry ID rather than raw getLeafId(), because
    // background extensions (pi-devin, ambient-compact, advisor, btw) append `type: "custom"`
    // metadata entries right after agent_settled, which would otherwise falsely drop valid cues.
    const capturedMessageId = lastMessageEntryId(initialBranch);
    const targetModel = activeModel;
    const thinkingLevel = activeThinking;
    const systemPrompt = loadCueSystemPrompt(ctx.cwd, undefined, { force });

    const run = async () => {
      if (myGen !== generation || controller.signal.aborted) return;
      running = true;
      updateStatusBar(ctx);
      const t0 = Date.now();
      try {
        const userMessage: Message = {
          role: "user",
          content: [{ type: "text", text: buildCueUserMessage(summary.transcript, { force, focus }) }],
          timestamp: Date.now(),
        };
        const stream = ctx.modelRegistry.streamSimple(
          targetModel,
          { systemPrompt, messages: [userMessage] },
          {
            reasoning: thinkingLevel,
            signal: controller.signal,
            cacheRetention: "short",
            maxTokens: 8192,
            sessionId: uuidv7(),
          },
        );
        const response = await stream.result();
        const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
        if (myGen !== generation || controller.signal.aborted) {
          lastOutcome = `stale (cancelled after ${elapsed}s)`;
          return;
        }
        if ((!force && !ctx.isIdle()) || lastMessageEntryId(ctx.sessionManager.getBranch()) !== capturedMessageId) {
          lastOutcome = `stale (conversation advanced after ${elapsed}s)`;
          return;
        }
        if (response.stopReason === "aborted" || response.stopReason === "error") {
          lastOutcome = `${response.stopReason}: ${response.errorMessage ?? "unknown"} (${elapsed}s)`;
          return;
        }

        const text = extractText(response.content);
        const lines = parseCueOutput(text);
        if (!lines) {
          lastOutcome = `SILENT (${elapsed}s)`;
          if (force) {
            pi.appendEntry(CUE_WIDGET_ID, {
              lines: [MANUAL_NO_SUPPLEMENT_TEXT],
              model: config.model,
              effort: activeThinking ?? "off",
              timestamp: Date.now(),
            });
            ctx.ui.notify(`cue：${MANUAL_NO_SUPPLEMENT_TEXT}`, "info");
          }
          return;
        }
        lastOutcome = `shown ${lines.length} line(s) (${elapsed}s)`;
        pi.appendEntry(CUE_WIDGET_ID, {
          lines,
          model: config.model,
          effort: activeThinking ?? "off",
          timestamp: Date.now(),
        });
      } catch (err) {
        const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
        lastOutcome = `error: ${err instanceof Error ? err.message : String(err)} (${elapsed}s)`;
      } finally {
        if (inFlightAbort === controller) {
          inFlightAbort = undefined;
          running = false;
          updateStatusBar(ctx);
        }
      }
    };

    inFlightQueue = inFlightQueue.then(run, run);
  }

  async function pickModelInteractively(ctx: ExtensionContext): Promise<string | undefined> {
    const available = ctx.modelRegistry.getAvailable();
    if (available.length === 0) {
      ctx.ui.notify("cue：当前没有可用模型。", "warning");
      return undefined;
    }
    const scopedKeys = new Set(
      ((ctx as any).scopedModels ?? []).map((entry: any) =>
        entry?.model ? `${entry.model.provider}/${entry.model.id}` : "",
      ),
    );
    const { base: currentBase } = splitModelSelectorEffort(config.model);
    const sorted = [...available].sort((a, b) => {
      const ka = `${a.provider}/${a.id}`;
      const kb = `${b.provider}/${b.id}`;
      if (ka === currentBase && kb !== currentBase) return -1;
      if (kb === currentBase && ka !== currentBase) return 1;
      const sa = scopedKeys.has(ka) ? 0 : 1;
      const sb = scopedKeys.has(kb) ? 0 : 1;
      if (sa !== sb) return sa - sb;
      return ka.localeCompare(kb);
    });
    const labels = sorted.map((m) => {
      const key = `${m.provider}/${m.id}`;
      const mark = key === currentBase ? " ●" : scopedKeys.has(key) ? " ★" : "";
      return `${key}${mark}`;
    });
    const picked = await ctx.ui.select(`选择 cue 模型（当前：${config.model}）`, [...labels, "取消"]);
    if (!picked || picked === "取消") return undefined;
    return picked.replace(/\s+[●★]$/, "");
  }

  async function pickEffortInteractively(ctx: ExtensionContext): Promise<CueEffort | undefined> {
    const currentEffort: CueEffort = (activeThinking as CueEffort | undefined) ?? "off";
    const labels = VALID_EFFORTS.map((level) => (level === currentEffort ? `${level} ●` : level));
    const picked = await ctx.ui.select(`选择 cue 思考深度（当前：${currentEffort}）`, [...labels, "取消"]);
    if (!picked || picked === "取消") return undefined;
    return picked.replace(/\s+●$/, "") as CueEffort;
  }

  pi.on("session_start", (_event, ctx) => {
    cancelAndClear(ctx);
    sessionManualOff = false;
    configureForContext(ctx, { notifyOnMissing: true });
    startConfigWatchers(ctx);
  });

  pi.on("input", (_event, ctx) => {
    cancelAndClear(ctx);
  });

  pi.on("agent_start", (_event, ctx) => {
    cancelAndClear(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    cancelAndClear(ctx);
  });

  pi.on("session_switch", (_event, ctx) => {
    cancelAndClear(ctx);
    sessionManualOff = false;
    configureForContext(ctx, { notifyOnMissing: false });
    startConfigWatchers(ctx);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    stopConfigWatchers();
    cancelAndClear(ctx);
    lastCtx = undefined;
  });

  // Fires only AFTER the primary session finishes outputting completely and settles to idle.
  pi.on("agent_settled", (event: any, ctx) => {
    lastCtx = ctx;
    if (event?.aborted) {
      cancelAndClear(ctx);
      return;
    }
    scheduleCue(ctx, false);
  });

  pi.registerCommand("cue", {
    description: "Toggle, configure, or trigger post-turn user thinking cues (on|off|now|model|effort|clear|status).",
    getArgumentCompletions: (prefix) => {
      const q = prefix.trimStart().toLowerCase();
      const hits = CUE_COMPLETIONS.filter((item) => item.value.startsWith(q));
      return hits.length > 0 ? [...hits] : null;
    },
    handler: async (args, ctx) => {
      lastCtx = ctx;
      const trimmed = args.trim();
      const [rawSub = "", ...restParts] = trimmed ? trimmed.split(/\s+/) : [];
      const sub = rawSub.toLowerCase();
      const rest = restParts.join(" ").trim();

      if (!sub || sub === "status") {
        const effortLabel = activeThinking ?? "off";
        const state = enabled
          ? `ON · model=${config.model} · effort=${effortLabel} · last=${lastOutcome}`
          : `OFF${disabledReason ? ` (${disabledReason})` : ""}`;
        ctx.ui.notify(`cue: ${state}`, enabled ? "info" : "warning");
        return;
      }
      if (sub === "off") {
        sessionManualOff = true;
        enabled = false;
        missingModel = false;
        disabledReason = "手动关闭";
        cancelAndClear(ctx);
        ctx.ui.notify("cue 已在本会话关闭。", "info");
        return;
      }
      if (sub === "on") {
        sessionManualOff = false;
        const ok = configureForContext(ctx, { notifyOnMissing: true, forceEnable: true });
        if (ok) ctx.ui.notify(`cue 已开启（model=${config.model}）。`, "info");
        return;
      }
      if (sub === "clear") {
        cancelAndClear(ctx);
        return;
      }
      if (sub === "model") {
        let nextModel = rest;
        if (!nextModel) {
          const chosen = await pickModelInteractively(ctx);
          if (!chosen) return;
          const { effort } = splitModelSelectorEffort(config.model);
          nextModel = effort ? formatModelWithEffort(chosen, effort) : chosen;
        } else {
          // If caller passed provider/id without explicit :effort, keep existing effort.
          const parsedNew = splitModelSelectorEffort(nextModel);
          const parsedOld = splitModelSelectorEffort(config.model);
          if (!parsedNew.effort && parsedOld.effort) {
            nextModel = formatModelWithEffort(nextModel, parsedOld.effort);
          }
        }
        sessionManualOff = false;
        const ok = configureForContext(ctx, { notifyOnMissing: true, forceEnable: true, overrideModel: nextModel });
        if (ok) {
          saveUserCueConfig({ model: nextModel, enabled: true });
          lastConfigSignature = readCueConfigSignature(ctx.cwd);
          startConfigWatchers(ctx);
          ctx.ui.notify(`cue 模型已切换并保存：${nextModel}`, "info");
        }
        return;
      }
      if (sub === "effort" || sub === "thinking") {
        let nextEffort: CueEffort | undefined;
        if (!rest) {
          nextEffort = await pickEffortInteractively(ctx);
          if (!nextEffort) return;
        } else {
          const lower = rest.toLowerCase();
          if (!(VALID_EFFORTS as readonly string[]).includes(lower)) {
            ctx.ui.notify(`用法：/cue effort <${VALID_EFFORTS.join("|")}>`, "warning");
            return;
          }
          nextEffort = lower as CueEffort;
        }
        const nextModel = formatModelWithEffort(config.model, nextEffort);
        const ok = configureForContext(ctx, { notifyOnMissing: true, forceEnable: enabled, overrideModel: nextModel });
        saveUserCueConfig({ model: nextModel });
        lastConfigSignature = readCueConfigSignature(ctx.cwd);
        startConfigWatchers(ctx);
        if (ok || !enabled) {
          ctx.ui.notify(`cue 思考深度已切换并保存：${nextEffort}（${nextModel}）`, "info");
        }
        return;
      }
      if (sub === "now") {
        sessionManualOff = false;
        syncConfigIfChanged(ctx);
        if (!enabled) {
          const ok = configureForContext(ctx, { notifyOnMissing: true, forceEnable: true });
          if (!ok) return;
        }
        scheduleCue(ctx, true, rest);
        return;
      }
      ctx.ui.notify("用法：/cue [on|off|now|model|effort|clear|status]", "warning");
    },
  });
}
