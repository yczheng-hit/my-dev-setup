import { Markdown } from "@earendil-works/pi-tui";
import { getMarkdownTheme, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { classifySummaryTool, formatAgentSummary, type AgentSummaryData } from "./summary.ts";

/**
 * Loaded before pi-cc-extensions in the packages list. Pi uses the first
 * renderer for a custom entry type (`agent-summary`).
 *
 * `pi-cc-extensions` only appends `agent-summary` when `toolCount >= 2`.
 * To guarantee EVERY completed turn displays elapsed duration + UTC+8 completion time
 * (and always lands synchronously in `agent_end`, BEFORE async `cue` runs on `agent_settled`),
 * this extension appends the entry for `toolCount < 2` turns without duplicating `>= 2` turns.
 */
export default function (pi: ExtensionAPI): void {
  pi.registerEntryRenderer<AgentSummaryData>("agent-summary", (entry, _options, theme) => {
    const line = formatAgentSummary(entry.data!, entry.timestamp, {
      success: theme.getFgAnsi("success"),
      failed: theme.getFgAnsi("error"),
    });
    return line ? new Markdown(line, 1, 0, getMarkdownTheme()) : undefined;
  });

  let active = false;
  let startedAt = 0;
  let toolCount = 0;
  let commands = 0;
  let reads = new Set<string>();
  let edits = new Set<string>();
  let others = 0;
  let failed = 0;

  pi.on("agent_start", () => {
    active = true;
    startedAt = Date.now();
    toolCount = 0;
    commands = 0;
    reads = new Set<string>();
    edits = new Set<string>();
    others = 0;
    failed = 0;
  });

  pi.on("tool_execution_start", (event: any) => {
    if (!active) return;
    toolCount += 1;
    const rawPath = event?.args?.path ?? event?.args?.file_path;
    const filePath = typeof rawPath === "string" && rawPath.length > 0 ? rawPath : undefined;
    switch (classifySummaryTool(String(event?.toolName ?? ""))) {
      case "bash":
        commands += 1;
        break;
      case "read":
        if (filePath) reads.add(filePath);
        else others += 1;
        break;
      case "edit":
        if (filePath) edits.add(filePath);
        else others += 1;
        break;
      default:
        others += 1;
    }
  });

  pi.on("tool_execution_end", (event: any) => {
    if (!active) return;
    if (event?.isError === true) failed += 1;
  });

  pi.on("agent_end", (event: any) => {
    if (!active) return;
    active = false;
    // Let pi-cc-extensions own the single entry for >= 2 tool calls so we never duplicate.
    if (toolCount >= 2) return;
    // Skip turns aborted before any assistant reply completed (e.g. Esc prompt restore).
    const messages = Array.isArray(event?.messages) ? event.messages : [];
    const hasCompletedAssistant = messages.some(
      (msg: any) => msg?.role === "assistant" && msg?.stopReason !== "aborted",
    );
    if (!hasCompletedAssistant && toolCount === 0) return;

    const now = Date.now();
    const snapshot: AgentSummaryData = {
      commands,
      reads: reads.size,
      edits: edits.size,
      others,
      failed,
      durationMs: Math.max(1, now - startedAt),
      endedAt: now,
    };
    pi.appendEntry("agent-summary", snapshot);
  });
}
