import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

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

const host = findHost();

async function loadCue() {
  if (!host) throw new Error("Set PI_HOST_DIR or install pi on PATH to run cue tests");
  const req = createRequire(path.join(host, "package.json"));
  const { createJiti } = req("jiti");
  const alias = { "@earendil-works/pi-coding-agent": path.join(host, "dist/index.js") };
  for (const name of ["pi-ai", "pi-tui", "pi-agent-core"]) {
    const pkg = `@earendil-works/${name}`;
    const resolved = req.resolve.paths(pkg)?.map((base) => path.join(base, `${pkg}/dist/index.js`)).find((file) => fs.existsSync(file));
    if (resolved) alias[pkg] = resolved;
  }
  const jiti = createJiti(import.meta.url, { fsCache: false, alias });
  return jiti.import(path.join(repo, "pi/extensions/cue.ts"));
}

test("resolveCueModel, shouldRunCueForTurn, parseCueOutput, and copy-friendly borderless rendering", async () => {
  const {
    resolveCueModel,
    shouldRunCueForTurn,
    parseCueOutput,
    renderCueLines,
    formatCueStatusBar,
    formatModelWithEffort,
  } = await loadCue();

  const kimi = { provider: "openrouter", id: "moonshotai/kimi-k3.1-pro", reasoning: true };
  const resolved = resolveCueModel("openrouter/moonshotai/kimi-k3.1-pro:high", [kimi]);
  assert.equal(resolved?.model, kimi);
  assert.equal(resolved?.thinkingLevel, "high");
  assert.equal(resolveCueModel("openrouter/moonshotai/kimi-k3.1-pro:high", []), undefined);
  assert.equal(formatModelWithEffort("openrouter/moonshotai/kimi-k3.1-pro:high", "medium"), "openrouter/moonshotai/kimi-k3.1-pro:medium");
  assert.equal(formatModelWithEffort("openrouter/moonshotai/kimi-k3.1-pro:high", "off"), "openrouter/moonshotai/kimi-k3.1-pro");

  assert.equal(formatCueStatusBar({ enabled: true, running: false, modelSelector: "openrouter/moonshotai/kimi-k3.1-pro:high", thinkingLevel: "high" }), "cue: kimi-k3.1-pro:high ON");
  assert.equal(formatCueStatusBar({ enabled: true, running: true, modelSelector: "openrouter/moonshotai/kimi-k3.1-pro:high", thinkingLevel: "high" }), "cue: kimi-k3.1-pro:high …");
  assert.equal(formatCueStatusBar({ enabled: false, running: false, missingModel: true }), "cue: OFF (no model) ⚠");
  assert.equal(formatCueStatusBar({ enabled: false, running: false, missingModel: false }), "cue: OFF");

  assert.equal(
    shouldRunCueForTurn({ lastUserText: "hi", lastAssistantText: "你好！", hadToolCallsInLastTurn: false, lastStopReason: "stop", minReplyChars: 120 }),
    false,
  );
  assert.equal(
    shouldRunCueForTurn({ lastUserText: "hi", lastAssistantText: "已改完。", hadToolCallsInLastTurn: true, lastStopReason: "stop", minReplyChars: 120 }),
    true,
  );
  assert.equal(
    shouldRunCueForTurn({ lastUserText: "分析下架构", lastAssistantText: "x".repeat(200), hadToolCallsInLastTurn: false, lastStopReason: "aborted", minReplyChars: 120 }),
    false,
  );

  assert.equal(parseCueOutput("SILENT"), null);
  assert.equal(parseCueOutput("```\nSILENT\n```"), null);
  assert.deepEqual(
    parseCueOutput("│ ⚡ 第一句点破\n- → 第二句追问\n多余第三行"),
    ["⚡ 第一句点破", "→ 第二句追问"],
  );

  const plainTheme = { fg: (_c, t) => t, bold: (t) => t };
  const rendered = renderCueLines(["⚡ 这里其实做重了。", "→ 能不能直接砍掉复杂配置？"], 200, plainTheme);
  assert.ok(rendered[0].startsWith("── cue ─"));
  assert.equal(rendered[0].length, 200, "uses full terminal width");
  assert.equal(rendered.at(-1).length, 200);
  assert.ok(rendered.includes(""), "blank breathing line between insight and question");
  assert.ok(rendered.some((l) => l.includes("⚡ ")));
  assert.ok(rendered.some((l) => l.includes("→ ")));
  for (const line of rendered) {
    assert.ok(!line.includes("│"), `no vertical border in rendered line: ${line}`);
  }
});

test("cue auto-disables when kimi-k3.1-pro is missing, fires on agent_settled, and guards stale in-flight results", async () => {
  const { default: cueExtension } = await loadCue();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cue-ext-test-"));
  const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;

  try {
    const handlers = new Map();
    const commands = new Map();
    const appendedEntries = [];
    const entryRenderers = new Map();
    const pi = {
      on: (name, fn) => handlers.set(name, fn),
      registerCommand: (name, def) => commands.set(name, def),
      registerEntryRenderer: (type, fn) => entryRenderers.set(type, fn),
      appendEntry: (customType, data) => appendedEntries.push({ customType, data }),
    };
    cueExtension(pi);
    assert.ok(commands.has("cue"));
    assert.ok(entryRenderers.has("cue-nudge"), "entry renderer registered for persistent zero-pollution chat cards");

    const notices = [];
    const widgets = [];
    let leafId = "leaf-1";
    let idle = true;
    const branch = [
      { type: "message", id: "m1", message: { role: "user", content: "把部署脚本改一下", timestamp: 1 } },
      {
        type: "message",
        id: "leaf-1",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "t1", name: "replace", arguments: { path: "setup.sh" } },
            { type: "text", text: "已经改好了 setup.sh 并跑通验证。" },
          ],
          stopReason: "stop",
          timestamp: 2,
        },
      },
    ];

    // 1. Missing model -> auto-disables cue + warns user
    const missingCtx = {
      cwd: root,
      hasUI: true,
      isIdle: () => true,
      hasPendingMessages: () => false,
      modelRegistry: { getAvailable: () => [], streamSimple: () => { throw new Error("must not be called"); } },
      sessionManager: { getBranch: () => branch, getLeafId: () => leafId },
      ui: { notify: (msg, level) => notices.push({ msg, level }), setWidget: (id, comp) => widgets.push({ id, comp }) },
    };
    handlers.get("session_start")({}, missingCtx);
    assert.ok(notices.some((n) => n.level === "warning" && n.msg.includes("cue 已关闭")));

    // 2. Available kimi-k3.1-pro -> fires on agent_settled and renders widget
    const kimi = { provider: "openrouter", id: "moonshotai/kimi-k3.1-pro", reasoning: true };
    let resolveDeferred;
    const calls = [];
    const liveCtx = {
      cwd: root,
      hasUI: true,
      isIdle: () => idle,
      hasPendingMessages: () => false,
      modelRegistry: {
        getAvailable: () => [kimi],
        streamSimple: (model, context, options) => {
          calls.push({ model, context, options });
          return {
            result: () =>
              new Promise((resolve) => {
                resolveDeferred = resolve;
              }),
          };
        },
      },
      sessionManager: { getBranch: () => branch, getLeafId: () => leafId },
      ui: { notify: (msg, level) => notices.push({ msg, level }), setWidget: (id, comp) => widgets.push({ id, comp }) },
    };

    handlers.get("session_start")({}, liveCtx);
    widgets.length = 0;
    handlers.get("agent_settled")({ aborted: false }, liveCtx);
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.reasoning, "high");

    resolveDeferred({ stopReason: "stop", content: [{ type: "text", text: "⚡ 这里其实做重了。\n→ 能不能直接砍掉复杂配置？" }] });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(appendedEntries.length, 1, "cue appended as custom entry after settled");
    assert.equal(appendedEntries[0].customType, "cue-nudge");
    const renderedComp = entryRenderers.get("cue-nudge")({ data: appendedEntries[0].data }, {}, { fg: (_c, t) => t, bold: (t) => t });
    assert.ok(renderedComp && renderedComp.render(60).some((l) => l.includes("⚡ ")));

    // 3. Stale guard: user submits input while cue request is still in-flight -> result dropped
    appendedEntries.length = 0;
    handlers.get("agent_settled")({ aborted: false }, liveCtx);
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.length, 2);
    handlers.get("input")({}, liveCtx);
    assert.equal(calls[1].options.signal.aborted, true, "in-flight cue request aborted on user input");
    resolveDeferred({ stopReason: "stop", content: [{ type: "text", text: "追问：过期提示" }] });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(appendedEntries.length, 0, "stale cue result never appended");

    // 4. Long tool-heavy turn (> maxRecentMessages=16 messages) still fires and retains the user ask
    const longBranch = [
      { type: "message", id: "u0", message: { role: "user", content: "重构整个部署流水线", timestamp: 1 } },
      ...Array.from({ length: 10 }, (_, i) => [
        { type: "message", id: `a${i}`, message: { role: "assistant", content: [{ type: "toolCall", id: `tc${i}`, name: "read", arguments: { path: `f${i}.ts` } }], stopReason: "toolUse", timestamp: 2 + i * 2 } },
        { type: "message", id: `r${i}`, message: { role: "toolResult", toolCallId: `tc${i}`, toolName: "read", content: [{ type: "text", text: `ok ${i}` }], isError: false, timestamp: 3 + i * 2 } },
      ]).flat(),
      { type: "message", id: "afinal", message: { role: "assistant", content: [{ type: "text", text: "重构已完成。" }], stopReason: "stop", timestamp: 100 } },
    ];
    const longCtx = { ...liveCtx, sessionManager: { getBranch: () => longBranch, getLeafId: () => "afinal" } };
    handlers.get("agent_settled")({ aborted: false }, longCtx);
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.length, 3, "long tool-heavy turn (>16 messages) must still trigger cue");
    assert.ok(JSON.stringify(calls[2].context).includes("重构整个部署流水线"), "original user prompt retained in transcript");
    resolveDeferred({ stopReason: "stop", content: [{ type: "text", text: "SILENT" }] });
    await new Promise((r) => setTimeout(r, 10));

    // 5. /cue effort & /cue model persist config and update bottom status bar
    const statuses = [];
    const statusCtx = {
      ...liveCtx,
      ui: { ...liveCtx.ui, setStatus: (id, text) => statuses.push({ id, text }) },
    };
    await commands.get("cue").handler("effort medium", statusCtx);
    assert.equal(statuses.at(-1)?.id, "cue");
    assert.equal(statuses.at(-1)?.text, "cue: kimi-k3.1-pro:medium ON");
    const savedCfg = JSON.parse(fs.readFileSync(path.join(root, "cue/config.json"), "utf8"));
    assert.equal(savedCfg.model, "openrouter/moonshotai/kimi-k3.1-pro:medium");

    // 6. Background `type: "custom"` entries appended while cue is in-flight must NOT falsely drop the cue card
    const branchWithCustom = [...branch];
    const customLeafCtx = {
      ...liveCtx,
      sessionManager: {
        getBranch: () => branchWithCustom,
        getLeafId: () => branchWithCustom.at(-1)?.id ?? null,
      },
    };
    appendedEntries.length = 0;
    handlers.get("agent_settled")({ aborted: false }, customLeafCtx);
    await new Promise((r) => setImmediate(r));
    // Simulate pi-ambient-compact / pi-devin writing a custom state entry while cue is thinking
    branchWithCustom.push({ type: "custom", id: "custom-state-1", customType: "sol-pi-online-context-state-v1", data: {} });
    resolveDeferred({ stopReason: "stop", content: [{ type: "text", text: "追问：这个边界验证了吗？" }] });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(appendedEntries.length, 1, "custom metadata entry must not falsely invalidate cue");

    // 7. Manual `/cue now` explicitly overrides SILENT rule even right after an auto-SILENT or short/routine turn
    appendedEntries.length = 0;
    const shortBranch = [
      { type: "message", id: "su1", message: { role: "user", content: "好的", timestamp: 1 } },
      { type: "message", id: "sa1", message: { role: "assistant", content: [{ type: "text", text: "收到，已同步完成。" }], stopReason: "stop", timestamp: 2 } },
    ];
    const shortCtx = {
      ...liveCtx,
      sessionManager: { getBranch: () => shortBranch, getLeafId: () => "sa1" },
    };
    const callsBeforeShortAuto = calls.length;
    handlers.get("agent_settled")({ aborted: false }, shortCtx);
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.length, callsBeforeShortAuto, "auto cue skips routine/short turn");

    await commands.get("cue").handler("now 看看后续风险", shortCtx);
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.length, callsBeforeShortAuto + 1, "/cue now always triggers even on routine/short turn");
    const manualCall = calls.at(-1);
    assert.ok(manualCall.context.systemPrompt.includes("禁用 `SILENT`"), "/cue now overrides SILENT rule in system prompt");
    const manualUserText = manualCall.context.messages[0].content[0].text;
    assert.ok(manualUserText.includes("禁止输出 `SILENT`") && manualUserText.includes("看看后续风险"), "/cue now passes force directive and optional focus");
    resolveDeferred({ stopReason: "stop", content: [{ type: "text", text: "⚡ 当前已稳妥同步，接下来优先把本地改动归档提交。\n→ 要不要顺手更新 maintenance.json 里的 pin？" }] });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(appendedEntries.length, 1, "/cue now renders the returned cue card");
  } finally {
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test("summarizeRecentBranch marks truncations explicitly and preserves final reply + edit diffs", async () => {
  const { summarizeRecentBranch } = await loadCue();
  const longDiff = "diff-line\n".repeat(120); // 1200 chars (< 1500)
  const longRead = Array.from({ length: 30 }, (_, i) => `read-line-${i}`).join("\n");
  const finalReply = "总结要点：".repeat(500); // 2500 chars (< 4000)

  const branch = [
    { type: "message", id: "u1", message: { role: "user", content: "检查并修改", timestamp: 1 } },
    { type: "message", id: "a1", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } }, { type: "toolCall", id: "c2", name: "replace", arguments: { remove_from: "a", remove_to: "b" } }], stopReason: "toolUse", timestamp: 2 } },
    { type: "message", id: "r1", message: { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: longRead }], isError: false, timestamp: 3 } },
    { type: "message", id: "r2", message: { role: "toolResult", toolCallId: "c2", toolName: "replace", content: [{ type: "text", text: longDiff }], isError: false, timestamp: 4 } },
    { type: "message", id: "a2", message: { role: "assistant", content: [{ type: "text", text: finalReply }], stopReason: "stop", timestamp: 5 } },
  ];

  const summary = summarizeRecentBranch(branch, 16);
  assert.ok(summary.transcript.includes("[…truncated, 30 lines /"), "long read explicitly marked truncated");
  assert.ok(summary.transcript.includes(longDiff.trim()), "edit diff preserved up to 1500 chars without truncation");
  assert.ok(summary.transcript.includes(finalReply), "final assistant reply preserved up to 4000 chars");
});
