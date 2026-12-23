/**
 * Family-specific prompt adaptation (Gemini / DeepSeek / Kimi) and proactive subagent
 * delegation guidance. Registers zero slash commands and leaves GPT (owned by pi-gpt-codex)
 * and Claude native preambles untouched.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getModelProfile } from "./lib/model-profiles.ts";

export default function modelProfilesExtension(pi: ExtensionAPI): void {
	pi.on("before_agent_start", (event: any, ctx) => {
		const options = event?.systemPromptOptions;
		if (!options) return;
		const profile = getModelProfile(ctx.model);
		const sections = options.sections ?? (options.sections = {});

		if (profile.guidance) {
			sections.model_profile = profile.guidance;
		} else {
			delete sections.model_profile;
		}

		const selected: readonly string[] = Array.isArray(options.selectedTools) ? options.selectedTools : [];
		const hidden = new Set<string>(Array.isArray(options.hiddenTools) ? options.hiddenTools : []);
		if (profile.subagentGuidance && selected.includes("subagent") && !hidden.has("subagent")) {
			sections.subagent_delegation = profile.subagentGuidance;
		} else {
			delete sections.subagent_delegation;
		}
	});
}
