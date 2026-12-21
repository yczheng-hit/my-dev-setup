import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	resolveChatContainer,
	unwrapScreen,
	walkComponentTree,
} from "../../pi/extensions/lib/tui-bridge.ts";

const repo = fileURLToPath(new URL("../..", import.meta.url));

function findHost() {
	if (process.env.PI_HOST_DIR) return process.env.PI_HOST_DIR;
	const bin = spawnSync("sh", ["-c", "command -v pi"], { encoding: "utf8" }).stdout?.trim();
	if (bin) {
		for (let dir = path.dirname(fs.realpathSync(bin)); dir !== path.dirname(dir); dir = path.dirname(dir)) {
			try {
				if (JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).name === "@earendil-works/pi-coding-agent") {
					return dir;
				}
			} catch {}
		}
	}
	return undefined;
}

test("tui-bridge resolveChatContainer finds chat structurally even when leading banner shifts child index", () => {
	class UserMessageComponent {}
	class AssistantMessageComponent {}
	const chat = { children: [new UserMessageComponent(), new AssistantMessageComponent()] };
	const shiftedScreen = {
		getPrimaryScrollView: () => ({
			child: {
				children: [{ children: [] }, { children: [] }, { children: [] }, chat],
			},
		}),
	};
	assert.equal(resolveChatContainer(shiftedScreen), chat);

	// Fallback to index 2 when transcript is still empty
	const emptyChat = { children: [] };
	const emptyScreen = {
		getPrimaryScrollView: () => ({
			child: { children: [{}, {}, emptyChat] },
		}),
	};
	assert.equal(resolveChatContainer(emptyScreen), emptyChat);
});

test("tui-bridge unwrapScreen resolves proxy target and walkComponentTree visits nested components safely", () => {
	const raw = { id: "real-tui" };
	const proxy = new Proxy(raw, {
		get(target, prop) {
			const val = Reflect.get(target, prop, target);
			return typeof val === "function" ? val.bind(target) : val;
		},
	});
	assert.equal(unwrapScreen(proxy), raw);

	const cyclic = { name: "root", children: [] };
	const leaf = { name: "leaf" };
	cyclic.children.push(leaf, cyclic);
	const visited = [];
	walkComponentTree(cyclic, (n) => {
		if (n.name) visited.push(n.name);
	});
	assert.deepEqual(visited, ["root", "leaf"]);
});

test("installed Pi host TUI preserves contracts expected by markdown-br, esc-restore-input, turn-jump-rail, and model-selector-info", async (t) => {
	const host = findHost();
	if (!host) {
		t.skip("Pi host not installed on PATH");
		return;
	}
	const req = createRequire(path.join(host, "package.json"));
	const tuiPkg = req.resolve.paths("@earendil-works/pi-tui")
		?.map((base) => path.join(base, "@earendil-works/pi-tui/dist/index.js"))
		.find((file) => fs.existsSync(file));
	assert.ok(tuiPkg, "Expected @earendil-works/pi-tui dist/index.js alongside installed Pi host");

	const tuiMod = await import(tuiPkg);
	assert.equal(typeof tuiMod.Markdown?.prototype?.renderInlineTokens, "function");
	assert.equal(typeof tuiMod.Markdown?.prototype?.renderTable, "function");

	// Check Pi interactive mode bundle still contains expected component & scroll-view identifiers
	const bundleDir = path.join(host, "dist");
	const candidates = [
		path.join(bundleDir, "modes/interactive/interactive-mode.js"),
		path.join(bundleDir, "bundle/cli.js"),
	].filter((p) => fs.existsSync(p));
	const chunksDir = path.join(bundleDir, "bundle/chunks");
	if (fs.existsSync(chunksDir)) {
		for (const file of fs.readdirSync(chunksDir)) {
			if (file.endsWith(".js")) candidates.push(path.join(chunksDir, file));
		}
	}
	assert.ok(candidates.length > 0, `Expected interactive mode or cli bundle under ${bundleDir}`);
	const combined = candidates.map((p) => fs.readFileSync(p, "utf8")).join("\n");
	for (const symbol of ["UserMessageComponent", "AssistantMessageComponent", "ModelSelectorComponent", "getPrimaryScrollView"]) {
		assert.equal(combined.includes(symbol), true, `Pi host TUI contract missing symbol: ${symbol}`);
	}
	assert.ok(fs.existsSync(path.join(repo, "pi/extensions/lib/tui-bridge.ts")));
});
