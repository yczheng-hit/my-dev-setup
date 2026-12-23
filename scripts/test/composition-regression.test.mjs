import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import modelProfilesExtension from "../../pi/extensions/model-profiles.ts";
import { createToolLoadoutDietController } from "../../pi/extensions/tool-loadout-diet.ts";
import { isGptModel, applyGptPrompt } from "../../packages/pi-gpt-codex/extensions/prompt.ts";

test("model-profiles registers zero commands and composes cleanly with pi-gpt-codex across model families", () => {
	const handlers = new Map();
	const commands = [];
	modelProfilesExtension({
		on(ev, fn) {
			handlers.set(ev, fn);
		},
		registerCommand(name) {
			commands.push(name);
		},
	});
	assert.equal(commands.length, 0, "model-profiles must register zero slash commands");
	const beforeAgentStart = handlers.get("before_agent_start");
	assert.equal(typeof beforeAgentStart, "function");

	// Gemini gets Gemini discipline + subagent delegation; GPT prompt does NOT trigger.
	const geminiModel = { provider: "devin", api: "devin-connect", id: "gemini-4-neon" };
	assert.equal(isGptModel(geminiModel), false);
	const geminiOpts = { selectedTools: ["read", "subagent"], hiddenTools: [], promptGuidelines: [], sections: {} };
	beforeAgentStart({ systemPromptOptions: geminiOpts }, { model: geminiModel });
	assert.ok(geminiOpts.sections.model_profile?.includes("Gemini"));
	assert.ok(geminiOpts.sections.subagent_delegation?.includes("subagent"));

	// Routed GPT-6 gets pi-gpt-codex prompt + subagent delegation without duplicate model_profile.
	const gptModel = { provider: "devin", api: "devin-connect", id: "gpt-6-3-astra" };
	assert.equal(isGptModel(gptModel), true);
	const gptOpts = { selectedTools: ["read", "bash", "subagent"], hiddenTools: [], promptGuidelines: [], sections: {} };
	applyGptPrompt(gptOpts);
	beforeAgentStart({ systemPromptOptions: gptOpts }, { model: gptModel });
	assert.equal(gptOpts.sections.model_profile, undefined);
	assert.ok(gptOpts.sections.gpt_tools);
	assert.ok(gptOpts.sections.subagent_delegation?.includes("subagent"));

	// Switching to Claude without subagent removes both sections cleanly.
	const claudeModel = { provider: "anthropic", api: "anthropic-messages", id: "claude-opus-4-6" };
	assert.equal(isGptModel(claudeModel), false);
	const claudeOpts = {
		selectedTools: ["read"],
		hiddenTools: [],
		promptGuidelines: [],
		sections: { model_profile: "stale", subagent_delegation: "stale" },
	};
	beforeAgentStart({ systemPromptOptions: claudeOpts }, { model: claudeModel });
	assert.equal(claudeOpts.sections.model_profile, undefined);
	assert.equal(claudeOpts.sections.subagent_delegation, undefined);
});

test("tool-loadout-diet registers no turn_end handler and preserves recall/review/bg capabilities", () => {
	const events = [];
	const diet = createToolLoadoutDietController({
		on(ev) {
			events.push(ev);
		},
		getFlag: () => undefined,
		getActiveTools: () => [],
		setActiveTools: () => {},
	});
	assert.equal(events.includes("turn_end"), false, "tool-loadout-diet must not add turn_end boundary overhead");
	const res = diet.prepareLoadout({
		declared: [
			{ name: "read" },
			{ name: "context_recall" },
			{ name: "obs_recall" },
			{ name: "review_run" },
			{ name: "bg_list" },
			{ name: "ExitPlanMode" },
		],
	});
	assert.deepEqual(res?.hiddenDeclarations, ["ExitPlanMode"]);
});


test("pi/settings.json configures worker tools='inherit' and project context for subagents", () => {
	const settings = JSON.parse(fs.readFileSync("pi/settings.json", "utf8"));
	assert.equal(settings.subagents?.agentOverrides?.worker?.tools, "inherit");
	assert.equal(settings.subagents?.agentOverrides?.worker?.inheritProjectContext, true);
	assert.equal(settings.subagents?.agentOverrides?.scout?.inheritProjectContext, true);
	assert.equal(settings.subagents?.agentOverrides?.reviewer?.inheritProjectContext, true);
});
