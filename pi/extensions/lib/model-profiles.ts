/**
 * Provider-agnostic model family detection & prompt-adaptation profiles.
 *
 * Decouples model family classification from transport API (`openai-responses`, `devin-connect`,
 * `openai-completions`, etc.) and from edit-tool selection (`apply_patch` vs hashline), so routed
 * models like `devin/gpt-6-3-astra`, `nvidia-inference/openai/openai/eccn-gpt-6.1-sol`,
 * `openrouter/openai/gpt-6-luna`, `devin/gemini-4-neon`, `openrouter/deepseek/deepseek-v4.1-flash-1214`,
 * and `openrouter/moonshotai/kimi-k3.1-pro` each receive tailored guidance.
 */

export type ModelFamily = "gpt" | "gemini" | "deepseek" | "kimi" | "claude" | "other";

export interface ModelLike {
	provider?: string;
	api?: string;
	id?: string;
}

export interface ModelProfile {
	family: ModelFamily;
	/** Concise family-specific execution guidance appended to systemPromptOptions.sections. */
	guidance?: string;
	/** Subagent orchestration guidance shared across capable coding models. */
	subagentGuidance?: string;
}

function normalizedLeafId(model: ModelLike | undefined): string {
	const raw = (model?.id ?? "").trim().toLowerCase();
	if (!raw) return "";
	const tail = raw.split("/").pop() ?? raw;
	return tail.replace(/^eccn-/, "");
}

export function detectModelFamily(model: ModelLike | undefined): ModelFamily {
	if (!model) return "other";
	const provider = (model.provider ?? "").toLowerCase();
	const api = (model.api ?? "").toLowerCase();
	const fullId = (model.id ?? "").toLowerCase();
	const leaf = normalizedLeafId(model);

	if (
		provider === "openai-codex" ||
		api === "openai-codex-responses" ||
		/^(gpt-|codex|o[134](?:-|$))/.test(leaf) ||
		/(?:^|\/)(?:eccn-)?(?:gpt-|codex)/.test(fullId)
	) {
		return "gpt";
	}
	if (/^gemini-/.test(leaf) || /(?:^|\/)(?:eccn-)?gemini-/.test(fullId)) {
		return "gemini";
	}
	if (/^deepseek-/.test(leaf) || /(?:^|\/)(?:eccn-)?deepseek-/.test(fullId)) {
		return "deepseek";
	}
	if (/^kimi-/.test(leaf) || /(?:^|\/)(?:eccn-)?kimi-/.test(fullId) || fullId.includes("moonshotai/kimi")) {
		return "kimi";
	}
	if (/^claude-/.test(leaf) || /(?:^|\/)(?:eccn-)?claude-/.test(fullId)) {
		return "claude";
	}
	return "other";
}

export const SUBAGENT_ORCHESTRATION_GUIDANCE = [
	"# Parallel Subagent Delegation",
	"Use `subagent` proactively when parallelism speeds up or strengthens the work, without waiting for the user to ask:",
	"- Skip subagents for quick answers, single-file tweaks, or tightly sequential edits.",
	"- Delegate 2-4 parallel `scout` / `researcher` runs for cross-module exploration, root-cause hypotheses, or multi-angle research.",
	"- Delegate disjoint module edits to `worker` runs with explicit file ownership (never assign two writers to the same file).",
	"- After substantial multi-file or high-risk changes, run an independent `reviewer` (ideally a different model family when available) to catch regressions before finishing.",
	"- Keep concurrency bounded (at most 4 active children) and continue independent main-thread work while background children run.",
].join("\n");

const FAMILY_GUIDANCE: Partial<Record<ModelFamily, string>> = {
	gemini: [
		"# Gemini Execution Discipline",
		"- Keep every user constraint, edge case, and requested deliverable intact across long multi-step runs; do not drop sub-requirements when focusing on one part.",
		"- Batch independent read/grep/bash calls in parallel (`codemode` or parallel tool calls) instead of serializing them.",
		"- Verify actual runtime behavior after edits and report only observed results, never assumed outcomes.",
	].join("\n"),
	deepseek: [
		"# DeepSeek Execution Discipline",
		"- Double-check tool parameter names, anchors, and file paths against served rows before invoking edits.",
		"- When resuming after compaction or long tool chains, rely on verified files/test output rather than repeating already-completed exploration.",
		"- Separate observed facts from hypotheses and verify fixes with targeted checks.",
	].join("\n"),
	kimi: [
		"# Kimi Execution Discipline",
		"- Ground conclusions in primary file paths, line numbers, and concrete tool output.",
		"- Keep structure scannable and lead with the direct answer or verified change.",
	].join("\n"),
};

export function getModelProfile(model: ModelLike | undefined): ModelProfile {
	const family = detectModelFamily(model);
	return {
		family,
		guidance: FAMILY_GUIDANCE[family],
		subagentGuidance: SUBAGENT_ORCHESTRATION_GUIDANCE,
	};
}
