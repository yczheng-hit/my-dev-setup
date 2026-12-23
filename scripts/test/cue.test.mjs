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

  const deepseek = { provider: "openrouter", id: "deepseek/deepseek-v4.1-flash-1214", reasoning: true };
  const resolved = resolveCueModel("openrouter/deepseek/deepseek-v4.1-flash-1214:high", [deepseek]);
  assert.equal(resolved?.model, deepseek);
  assert.equal(resolved?.thinkingLevel, "high");
  assert.equal(resolveCueModel("openrouter/deepseek/deepseek-v4.1-flash-1214:high", []), undefined);
  assert.equal(formatModelWithEffort("openrouter/deepseek/deepseek-v4.1-flash-1214:high", "medium"), "openrouter/deepseek/deepseek-v4.1-flash-1214:medium");
  assert.equal(formatModelWithEffort("openrouter/deepseek/deepseek-v4.1-flash-1214:high", "off"), "openrouter/deepseek/deepseek-v4.1-flash-1214");

  assert.equal(formatCueStatusBar({ enabled: true, running: false, modelSelector: "openrouter/deepseek/deepseek-v4.1-flash-1214:high", thinkingLevel: "high" }), "cue: deepseek-v4.1-flash-1214:high ON");
  assert.equal(formatCueStatusBar({ enabled: true, running: true, modelSelector: "openrouter/deepseek/deepseek-v4.1-flash-1214:high", thinkingLevel: "high" }), "cue: deepseek-v4.1-flash-1214:high …");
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
  assert.equal(
    shouldRunCueForTurn({ lastUserText: "推送吧", lastAssistantText: "已推送 origin/main，工作区干净。", hadToolCallsInLastTurn: false, lastStopReason: "stop", minReplyChars: 40 }),
    false,
  );

  assert.equal(parseCueOutput("SILENT"), null);
  assert.equal(parseCueOutput("```\nSILENT\n```"), null);
  assert.deepEqual(
    parseCueOutput("│ ⚡ 第一行问题\n依据：配置文件缺少校验。\n影响：启动时可能静默回退。\n- → 处理方向：在 loadConfig 里加 schema 检查。"),
    [
      "⚡ 第一行问题",
      "依据：配置文件缺少校验。",
      "影响：启动时可能静默回退。",
      "→ 处理方向：在 loadConfig 里加 schema 检查。",
    ],
  );
  // Up to 6 non-empty content lines are preserved; lines beyond 6 are capped cleanly.
  assert.deepEqual(
    parseCueOutput("行1\n\n行2\n# 忽略标题\n---\n行3\n行4\n行5\n行6\n行7应被截断"),
    ["行1", "行2", "行3", "行4", "行5", "行6"],
  );

  const plainTheme = { fg: (_c, t) => t, bold: (t) => t };
  const rendered2 = renderCueLines(["⚡ 这里有个小提醒。", "→ 下一步可以顺手验证一下。"], 200, plainTheme);
  assert.ok(rendered2[0].startsWith("── cue ─"));
  assert.equal(rendered2[0].length, 200, "uses full terminal width");
  assert.equal(rendered2.at(-1).length, 200);
  assert.ok(rendered2.includes(""), "blank breathing line in 2-line card");
  assert.ok(rendered2.some((l) => l.includes("⚡ ")));
  assert.ok(rendered2.some((l) => l.includes("→ ")));

  // 5-line problem reminder + long wrapped lines must render completely without truncating later lines.
  const fiveLines = [
    "⚡ 发现一处明确边界问题：重连逻辑没有清理旧定时器，在网络频繁抖动时会叠出多个并行重试队列。",
    "依据：client.ts 的 reconnect() 直接 setTimeout，未记录或 clearTimeout 上一次句柄。",
    "影响：断网恢复后会同时发多份重复请求，可能放大服务端负载。",
    "💡 可以顺手把句柄存到类字段并在重连/关闭时统一清理。",
    "→ 要不要让主 Agent 补一个定时器清理单测？",
  ];
  const rendered5 = renderCueLines(fiveLines, 50, plainTheme);
  const unwrapped5 = rendered5.join("");
  assert.ok(rendered5.length > fiveLines.length + 2, "narrow width soft-wraps long lines without dropping content");
  assert.ok(unwrapped5.includes("发现一处明确边界问题"), "line 1 rendered");
  assert.ok(unwrapped5.includes("client.ts"), "line 2 rendered");
  assert.ok(unwrapped5.includes("放大服务端负载"), "line 3 rendered");
  assert.ok(unwrapped5.includes("💡 可以顺手把句柄存到类字段"), "line 4 rendered");
  assert.ok(unwrapped5.includes("→ 要不要让主 Agent 补一个定时器清理单测"), "line 5 rendered after wrapped lines");
  for (const line of [...rendered2, ...rendered5]) {
    assert.ok(!line.includes("│"), `no vertical border in rendered line: ${line}`);
  }
});

test("cue auto-disables when default model is missing, fires on agent_settled, and guards stale in-flight results", async () => {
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

    // 2. Available default deepseek-v4.1-flash-1214 -> fires on agent_settled and renders widget
    const defaultModel = { provider: "openrouter", id: "deepseek/deepseek-v4.1-flash-1214", reasoning: true };
    let resolveDeferred;
    const calls = [];
    const liveCtx = {
      cwd: root,
      hasUI: true,
      isIdle: () => idle,
      hasPendingMessages: () => false,
      modelRegistry: {
        getAvailable: () => [defaultModel],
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
    assert.equal(statuses.at(-1)?.text, "cue: deepseek-v4.1-flash-1214:medium ON");
    const savedCfg = JSON.parse(fs.readFileSync(path.join(root, "cue/config.json"), "utf8"));
    assert.equal(savedCfg.model, "openrouter/deepseek/deepseek-v4.1-flash-1214:medium");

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

    // 7. Manual `/cue now` allows light reminders AND candidly reports when there is nothing to add (never forcing fabricated flaws)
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
    assert.equal(calls.length, callsBeforeShortAuto + 1, "/cue now triggers even on routine/short turn");
    const manualCall = calls.at(-1);
    assert.ok(
      manualCall.context.systemPrompt.includes("目前没有发现值得补充的点") &&
        !manualCall.context.systemPrompt.includes("70–80%"),
      "/cue now prompt allows candid no-op and drops 70-80% silence rule",
    );
    const manualUserText = manualCall.context.messages[0].content[0].text;
    assert.ok(
      manualUserText.includes("不要硬编") && manualUserText.includes("看看后续风险"),
      "/cue now passes non-forcing check directive and optional focus",
    );
    // 7a. When model returns a multi-line (4-line) reminder, all 4 lines are preserved and rendered.
    resolveDeferred({
      stopReason: "stop",
      content: [
        {
          type: "text",
          text: [
            "⚡ 同步完成，但本地仓库还有未提交的改动。",
            "依据：刚才只跑了部署同步，尚未确认是否要纳入本次提交。",
            "影响：后续如果切分支或拉取更新，容易产生冲突。",
            "→ 如已确认满意，可以顺手提交归档。",
          ].join("\n"),
        },
      ],
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(appendedEntries.length, 1, "/cue now renders the returned multi-line cue card");
    assert.equal(appendedEntries[0].data.lines.length, 4, "all 4 content lines preserved without 2-line truncation");

    // 7b. When model returns SILENT on `/cue now`, candidly show "目前没有发现值得补充的点。" instead of silent drop.
    appendedEntries.length = 0;
    await commands.get("cue").handler("now", shortCtx);
    await new Promise((r) => setImmediate(r));
    resolveDeferred({ stopReason: "stop", content: [{ type: "text", text: "SILENT" }] });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(appendedEntries.length, 1, "/cue now shows candid no-supplement card on SILENT");
    assert.deepEqual(appendedEntries[0].data.lines, ["目前没有发现值得补充的点。"]);

    // 8. Hot-switch: external edit to cue/config.json refreshes status bar via fs.watch AND switches model on next turn
    const altModel = { provider: "openrouter", id: "moonshotai/kimi-k3.1-pro", reasoning: true };
    const hotStatuses = [];
    const hotCtx = {
      ...liveCtx,
      modelRegistry: {
        ...liveCtx.modelRegistry,
        getAvailable: () => [defaultModel, altModel],
      },
      ui: { ...liveCtx.ui, setStatus: (id, text) => hotStatuses.push({ id, text }) },
    };
    handlers.get("session_start")({}, hotCtx);
    fs.mkdirSync(path.join(root, "cue"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "cue", "config.json"),
      JSON.stringify({ enabled: true, model: "openrouter/moonshotai/kimi-k3.1-pro:low" }, null, 2),
      "utf8",
    );
    // Re-attach watcher when dir exists and modify config externally to trigger fs.watch + debounce
    handlers.get("session_start")({}, hotCtx);
    hotStatuses.length = 0;
    const cfgPath = path.join(root, "cue", "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ enabled: true, model: "openrouter/deepseek/deepseek-v4.1-flash-1214:high" }, null, 2),
      "utf8",
    );
    // Wait past 120ms debounce for fs.watch live status bar refresh
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(
      hotStatuses.at(-1)?.text,
      "cue: deepseek-v4.1-flash-1214:high ON",
      "fs.watch hot-reloads status bar immediately when config.json changes",
    );

    // Fallback mtime check inside scheduleCue picks up immediate edits even before debounce fires
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ enabled: true, model: "openrouter/moonshotai/kimi-k3.1-pro:low" }, null, 2),
      "utf8",
    );
    const futureTime = new Date(Date.now() + 2000);
    fs.utimesSync(cfgPath, futureTime, futureTime);
    const callsBeforeHotTurn = calls.length;
    handlers.get("agent_settled")({ aborted: false }, hotCtx);
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.length, callsBeforeHotTurn + 1);
    assert.equal(calls.at(-1).model, altModel, "scheduleCue mtime fallback hot-switches model immediately");
    assert.equal(calls.at(-1).options.reasoning, "low", "scheduleCue mtime fallback hot-switches thinking level");
    resolveDeferred({ stopReason: "stop", content: [{ type: "text", text: "SILENT" }] });
    await new Promise((r) => setTimeout(r, 10));

    // Session-local `/cue off` is respected even if config.json changes externally
    await commands.get("cue").handler("off", hotCtx);
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ enabled: true, model: "openrouter/deepseek/deepseek-v4.1-flash-1214:high" }, null, 2),
      "utf8",
    );
    const futureTime2 = new Date(Date.now() + 4000);
    fs.utimesSync(cfgPath, futureTime2, futureTime2);
    const callsWhileOff = calls.length;
    handlers.get("agent_settled")({ aborted: false }, hotCtx);
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.length, callsWhileOff, "external config change must not override session-local /cue off");
    // Pi dispatches session_start on resume, not a separate session_switch event.
    handlers.get("session_start")({ reason: "resume" }, hotCtx);
    handlers.get("agent_settled")({ aborted: false }, hotCtx);
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.length, callsWhileOff + 1, "resume restores the configured Cue state");

    handlers.get("session_shutdown")({}, hotCtx);
  } finally {
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test("summarizeRecentBranch allows only conversation text and fixed tool states before clipping", async () => {
  const { summarizeRecentBranch, buildCueUserMessage } = await loadCue();
  const finalReply = "总结要点：".repeat(500);
  const branch = [
    { type: "compaction", summary: "PRIVATE_SUMMARY" },
    { type: "message", message: { role: "custom", content: "PRIVATE_CUSTOM" } },
    { type: "message", message: { role: "bashExecution", command: "PRIVATE_COMMAND", output: "PRIVATE_OUTPUT" } },
    { type: "message", message: { role: "user", content: `检查 /Users/PRIVATE_USER/src 联系 a@example.org ${"内容".repeat(800)}` } },
    { type: "message", message: { role: "assistant", content: [
      { type: "thinking", thinking: "PRIVATE_THOUGHT" },
      { type: "toolCall", id: "PRIVATE_ID", name: "PRIVATE_NAME", arguments: { path: "PRIVATE_PATH", token: "PRIVATE_TOKEN" } },
    ] } },
    { type: "message", message: { role: "toolResult", toolName: "replace", content: [{ type: "text", text: "diff --git PRIVATE_DIFF" }], isError: false } },
    { type: "message", message: { role: "toolResult", toolName: "PRIVATE_TOOL", content: "PRIVATE_ERROR", details: "PRIVATE_DETAILS", isError: true } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: finalReply }], stopReason: "stop" } },
  ];
  const summary = summarizeRecentBranch(branch, 16);
  assert.doesNotMatch(JSON.stringify(summary), /PRIVATE_|example\.org/);
  assert.match(summary.transcript, /检查 ~\/src 联系 \[email\].*truncated/);
  assert.match(summary.transcript, /\[TOOL CALL\]\s+\[TOOL OK\]\s+\[TOOL ERROR\]/);
  assert.ok(summary.transcript.includes(finalReply));
  assert.equal(summary.hadToolCallsInLastTurn, true);
  const manual = buildCueUserMessage(summary.transcript, { force: true, focus: "检查 13812345678 和 https://example.org/private" });
  assert.match(manual, /检查 \[number\] 和 \[URL\]/);
  for (const unsafe of [
    "-----BEGIN OPENSSH PRIVATE KEY-----", "Authorization: Bearer SENTINEL", "Cookie: id=SENTINEL",
    ' {"api_key":"SENTINEL"}', "密码：SENTINEL", "DATABASE_URL=postgres://user:SENTINEL@host/db",
    "ghp_SENTINEL123456", "sk-proj-SENTINEL123456", "diff --git SENTINEL", "```diff\n+SENTINEL",
  ]) {
    assert.equal(buildCueUserMessage("safe", { force: true, focus: unsafe }), null);
    assert.equal(buildCueUserMessage(unsafe), null);
    const content = `${"字".repeat(1497)}\n${unsafe}`;
    assert.equal(summarizeRecentBranch([{ type: "message", message: { role: "user", content } }], 16), null);
  }
});

test("agent_settled and /cue now send only sanitized summaries and skip risky requests without echo", async (t) => {
  const { default: cueExtension } = await loadCue();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cue-privacy-test-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  const handlers = new Map();
  const calls = [], notices = [], entries = [];
  let command;
  cueExtension({
    on: (name, handler) => handlers.set(name, handler),
    registerCommand: (_name, def) => { command = def.handler; },
    appendEntry: (_name, data) => entries.push(data),
  });
  const user = { role: "user", content: "请检查 foo@example.org 的部署进度" };
  const assistant = { role: "assistant", content: [{ type: "text", text: "已检查 192.168.10.21" }], stopReason: "stop" };
  const branch = [
    user,
    { role: "assistant", content: [{ type: "toolCall", name: "PRIVATE_NAME", arguments: { value: "PRIVATE_ARG" } }] },
    { role: "toolResult", toolName: "edit", content: "diff --git PRIVATE_DIFF", isError: false },
    { role: "toolResult", toolName: "read", content: "PRIVATE_OUTPUT", isError: true },
    assistant,
  ].map((message, index) => ({ type: "message", id: String(index), message }));
  const ctx = {
    cwd: root, hasUI: true, isIdle: () => true, hasPendingMessages: () => false,
    modelRegistry: {
      getAvailable: () => [{ provider: "test", id: "cue" }],
      streamSimple: (model, context, options) => {
        calls.push({ model, context, options });
        return { result: async () => ({ stopReason: "stop", content: "SILENT" }) };
      },
    },
    sessionManager: { getBranch: () => branch },
    ui: { notify: (text) => notices.push(text), setWidget() {} },
  };
  t.after(() => {
    handlers.get("session_shutdown")({}, ctx);
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const project = path.join(root, ".pi/cue/config.json");
  fs.mkdirSync(path.dirname(project), { recursive: true });
  fs.writeFileSync(project, JSON.stringify({ model: "test/cue:low" }));
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const auto = async () => { handlers.get("agent_settled")({}, ctx); await settle(); };
  const manual = async (args) => { await command(args, ctx); await settle(); };
  handlers.get("session_start")({}, ctx);
  await auto();
  assert.equal(entries.length, 0);
  await manual("now 重点检查 13912345678");
  assert.equal(calls.length, 2);
  for (const { model, context, options } of calls) {
    assert.equal(model.provider, "test");
    assert.equal(options.reasoning, "low");
    assert.doesNotMatch(JSON.stringify(context), /PRIVATE_|example\.org|192\.168|13912345678/);
    const text = context.messages[0].content[0].text;
    assert.match(text, /请检查 \[email\] 的部署进度/);
    assert.match(text, /已检查 \[IP\]/);
    assert.match(text, /\[TOOL ERROR\]/);
  }
  assert.match(calls[1].context.messages[0].content[0].text, /重点检查 \[number\]/);
  assert.equal(entries.length, 1);
  notices.length = 0;
  user.content = "Authorization: Bearer PRIVATE_USER";
  await auto();
  assert.equal(notices.length, 0);
  await manual("now");
  user.content = "请检查部署";
  assistant.content[0].text = "-----BEGIN PRIVATE KEY-----\nPRIVATE_ANSWER";
  await auto();
  await manual("now");
  assistant.content[0].text = "已完成";
  await manual("now API_KEY=PRIVATE_FOCUS");
  assert.equal(calls.length, 2);
  assert.equal(entries.length, 1);
  assert.equal(notices.length, 3);
  for (const notice of notices) assert.match(notice, /敏感.*未发送/);
  await manual("status");
  assert.doesNotMatch(JSON.stringify([notices, entries]), /PRIVATE_/);
  await manual("off");
  await manual("now");
  await auto();
  assert.equal(calls.length, 3, "one-shot request does not re-enable automatic cues");
  fs.writeFileSync(project, JSON.stringify({ model: "test/cue:low", enabled: false }));
  handlers.get("session_start")({}, ctx);
  await auto();
  await manual("now");
  assert.equal(calls.length, 3);
  assert.match(notices.at(-1), /项目已禁用/);
  await manual("on");
  await manual("status");
  assert.match(notices.at(-1), /OFF/);
  fs.writeFileSync(project, "{");
  await manual("now");
  assert.equal(calls.length, 3, "an unreadable project override must not fall back to another provider");
});

test("Cue standalone fallback matches the managed prompts, and Basic Memory is not treated as a credential", async () => {
  const { loadCueSystemPrompt, buildCueUserMessage } = await loadCue();
  const empty = path.join(repo, "scripts/test/no-cue-config");
  assert.equal(loadCueSystemPrompt(empty, empty), loadCueSystemPrompt(empty, path.join(repo, "pi")));
  assert.match(buildCueUserMessage("Basic Memory 的记忆配置"), /Basic Memory/);
});


test("shouldRunCueForTurn skips routine push/restart completion confirmations", async () => {
  const { shouldRunCueForTurn } = await loadCue();
  assert.equal(
    shouldRunCueForTurn({
      lastUserText: "推送吧",
      lastAssistantText: "已提交并推送到远程，本地与 origin/main 已同步。",
      hadToolCallsInLastTurn: false,
      lastStopReason: "stop",
      minReplyChars: 40,
    }),
    false,
  );
  assert.equal(
    shouldRunCueForTurn({
      lastUserText: "你把所有本地终端重启吧",
      lastAssistantText: "已重启全部 8 个本地 Pi 终端（均为 1.11.0），当前终端已安排后台自重启。",
      hadToolCallsInLastTurn: false,
      lastStopReason: "stop",
      minReplyChars: 40,
    }),
    false,
  );
});
