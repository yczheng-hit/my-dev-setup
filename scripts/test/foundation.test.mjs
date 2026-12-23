import test from "node:test";
import assert from "node:assert/strict";
import {
	getCachedBranch,
	getCachedContextUsage,
	getLastMessageEntryId,
} from "../../pi/extensions/lib/session-index.ts";
import { createBackgroundCoordinator } from "../../pi/extensions/lib/background-coordinator.ts";
import { detectModelFamily, getModelProfile } from "../../pi/extensions/lib/model-profiles.ts";

test("session-index caches branch and context usage per (sessionId, leafId, entryCount)", () => {
	let branchCalls = 0;
	let usageCalls = 0;
	let leafId = "e2";
	let entryCount = 2;
	const entries = [
		{ id: "e1", type: "message", message: { role: "user" } },
		{ id: "e2", type: "custom", customType: "meta" },
	];
	const sm = {
		getSessionId: () => "s1",
		getLeafId: () => leafId,
		getEntryCount: () => entryCount,
		getBranch: () => {
			branchCalls += 1;
			return entries.slice();
		},
	};
	const ctx = {
		sessionManager: sm,
		model: { provider: "devin", id: "gemini-4-neon" },
		getContextUsage: () => {
			usageCalls += 1;
			return { tokens: 1234, contextWindow: 1_000_000, percent: 0.12 };
		},
	};

	const b1 = getCachedBranch(sm);
	const b2 = getCachedBranch(sm);
	assert.equal(b1, b2);
	assert.equal(branchCalls, 1);
	assert.equal(getLastMessageEntryId(b1), "e1");

	const u1 = getCachedContextUsage(ctx);
	const u2 = getCachedContextUsage(ctx);
	assert.equal(u1, u2);
	assert.equal(usageCalls, 1);

	// Advancing leafId invalidates both caches cleanly.
	leafId = "e3";
	entryCount = 3;
	getCachedBranch(sm);
	getCachedContextUsage(ctx);
	assert.equal(branchCalls, 2);
	assert.equal(usageCalls, 2);
});

test("background-coordinator deduplicates by key, enforces timeouts, and cancels by scope without throwing", async () => {
	const coord = createBackgroundCoordinator();
	const events = [];

	coord.schedule({
		key: "cue",
		scope: "turn",
		run: async (signal) => {
			await new Promise((resolve) => {
				signal.addEventListener("abort", () => {
					events.push("first-aborted");
					resolve();
				});
			});
		},
	});
	await new Promise((r) => setTimeout(r, 5));
	// Scheduling same key aborts previous run.
	coord.schedule({
		key: "cue",
		scope: "turn",
		run: async (signal) => {
			await new Promise((resolve) => {
				signal.addEventListener("abort", () => {
					events.push("second-aborted");
					resolve();
				});
			});
		},
	});

	assert.equal(coord.size(), 1);
	assert.deepEqual(coord.activeKeys(), ["cue"]);

	await new Promise((r) => setTimeout(r, 5));
	const cancelled = coord.cancelScope("turn");
	assert.equal(cancelled, 1);
	await new Promise((r) => setTimeout(r, 15));
	assert.deepEqual(events, ["first-aborted", "second-aborted"]);
	assert.equal(coord.size(), 0);

	// Timeout aborts stuck task cleanly.
	let timedOut = false;
	coord.schedule({
		key: "slow",
		timeoutMs: 25,
		run: async (signal) => {
			await new Promise((resolve) => {
				signal.addEventListener("abort", () => {
					timedOut = true;
					resolve();
				});
			});
		},
	});
	await new Promise((r) => setTimeout(r, 60));
	assert.equal(timedOut, true);
	assert.equal(coord.size(), 0);
});

test("model-profiles classifies routed GPT, Gemini, DeepSeek, Kimi, and Claude models regardless of API", () => {
	assert.equal(detectModelFamily({ provider: "devin", api: "devin-connect", id: "gpt-6-3-astra" }), "gpt");
	assert.equal(
		detectModelFamily({ provider: "nvidia-inference", api: "openai-responses", id: "openai/openai/eccn-gpt-6.1-sol" }),
		"gpt",
	);
	assert.equal(detectModelFamily({ provider: "openrouter", api: "openai-completions", id: "openai/gpt-6-luna" }), "gpt");
	assert.equal(detectModelFamily({ provider: "devin", api: "devin-connect", id: "gemini-4-neon" }), "gemini");
	assert.equal(
		detectModelFamily({ provider: "openrouter", api: "openai-completions", id: "deepseek/deepseek-v4.1-flash-1214" }),
		"deepseek",
	);
	assert.equal(
		detectModelFamily({ provider: "openrouter", api: "openai-completions", id: "moonshotai/kimi-k3.1-pro" }),
		"kimi",
	);
	assert.equal(detectModelFamily({ provider: "anthropic", api: "anthropic-messages", id: "claude-opus-4-6" }), "claude");

	const geminiProfile = getModelProfile({ provider: "devin", api: "devin-connect", id: "gemini-4-neon" });
	assert.ok(geminiProfile.guidance?.includes("Gemini"));
	assert.ok(geminiProfile.subagentGuidance?.includes("subagent"));
});
