export interface AgentSummaryData {
  commands: number;
  reads: number;
  edits: number;
  writes?: number;
  others: number;
  failed: number;
  durationMs: number;
  endedAt?: number;
}

const clock = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Shanghai",
  hourCycle: "h23",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

/** Use the persisted entry timestamp (or endedAt epoch ms), never the re-render wall clock. */
export function formatChinaTime(timestamp: string | number | undefined): string {
  if (typeof timestamp !== "string" && typeof timestamp !== "number") return "";
  const instant = new Date(timestamp);
  if (Number.isNaN(instant.getTime())) return "";
  return `${clock.format(instant)} (UTC+8)`;
}

function duration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  if (ms < 1000) return "<1s";
  const seconds = Math.floor(ms / 1000);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h) return `${h}h ${m}m ${s}s`;
  if (m) return `${m}m ${s}s`;
  return `${s}s`;
}

const plural = (n: number) => (n === 1 ? "" : "s");

export function classifySummaryTool(toolName: string): "bash" | "read" | "edit" | "other" {
  const base = toolName.split(".").pop() ?? toolName;
  if (base === "bash" || base === "powershell") return "bash";
  if (base === "read") return "read";
  if (base === "edit" || base === "write" || base === "replace" || base === "replace_match" || base === "insert" || base === "apply_patch") {
    return "edit";
  }
  return "other";
}

/**
 * Formats an agent-summary entry with optional tool counts, elapsed duration, and UTC+8 completion time.
 * Always renders elapsed time + completion time even for 0-tool replies.
 */
export function formatAgentSummary(
  data: AgentSummaryData,
  timestamp: string | undefined,
  colors: { success: string; failed: string } = { success: "", failed: "" },
): string {
  const parts: string[] = [];
  if (data?.commands) parts.push(`ran ${data.commands} command${plural(data.commands)}`);
  if (data?.reads) parts.push(`read ${data.reads} file${plural(data.reads)}`);
  if (data?.edits) parts.push(`edited ${data.edits} file${plural(data.edits)}`);
  if (data?.writes) parts.push(`wrote ${data.writes} file${plural(data.writes)}`);
  if (data?.others) parts.push(`${data.others} other tool${plural(data.others)}`);
  if (data?.failed) parts.push(`${data.failed} failed`);

  const text = parts
    .map((part, index) => (index === 0 ? part[0]!.toUpperCase() + part.slice(1) : part))
    .map((part) => {
      const code = part.endsWith("failed") ? colors.failed : colors.success;
      return code ? part.replace(/(\d+)/, `${code}$1\x1b[0m`) : part;
    })
    .join(", ");

  const elapsed = duration(data?.durationMs);
  const completedAt = formatChinaTime(timestamp ?? data?.endedAt);
  const segments = [text, elapsed, completedAt].filter(Boolean);
  if (!segments.length) return "";
  return `> *${segments.join(" · ")}*`;
}
