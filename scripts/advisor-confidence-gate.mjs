#!/usr/bin/env node
// Patch pi-omp-advisor to support:
//   1. 3-tier top-level `deliveryMode` in WATCHDOG.yml (and runtime `/advisor mode`):
//        - `notify` (纯提醒): all advisories stay in the user-visible Advisor Inbox; never auto-injected.
//        - `safe`   (保守插入): nit & concern stay in Inbox; only critical `blocker` auto-injects.
//        - `auto`   (普通插入): high-confidence `concern` + `blocker` auto-inject; `nit` stays in Inbox.
//      Manual delivery via Ctrl+Shift+A or idle empty-Enter always remains available in all modes.
//   2. Multi-line wrapped Advisor Inbox widget above the editor (replaces 120-char single-line truncation).
//   3. Visible TUI warning toast when an explicit `model:` does not match any available model
//      (advisor stays OFF without falling back to the primary model).
//
// Fail-closed: if any anchor fails to match an updated pi-omp-advisor layout, prints
// PATCH_MISMATCH / EXCERPT / INVARIANT and exits 1 without leaving partial edits.
import fs from "node:fs";
import path from "node:path";

const pkgDir = process.argv[2];
if (!pkgDir) {
  console.error("usage: advisor-confidence-gate.mjs <pi-omp-advisor-dir>");
  process.exit(2);
}
if (!fs.existsSync(pkgDir)) {
  console.log("skip\tno pi-omp-advisor target");
  process.exit(0);
}

const MARKER = "deliveryMode";

function readVersion(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).version ?? "unknown";
  } catch {
    return "unknown";
  }
}

function applyFileReplacements(filePath, relPath, replacements, version) {
  if (!fs.existsSync(filePath)) {
    console.error(`PATCH_MISMATCH\tadvisor-confidence-gate\tpkg=pi-omp-advisor@${version}\tfile=${relPath}\toffset=-1`);
    console.error(`EXCERPT\tMissing expected file: ${relPath}`);
    console.error("INVARIANT\tSupport 3-tier deliveryMode (notify|safe|auto), wrapped Inbox widget, and TUI missing-model warning.");
    process.exit(1);
  }
  const original = fs.readFileSync(filePath, "utf8");
  if (original.includes(MARKER) && replacements.every((r) => original.includes(r.doneCheck))) {
    return { changed: false, content: original };
  }
  let next = original;
  for (const rep of replacements) {
    if (next.includes(rep.doneCheck)) continue;
    if (!next.includes(rep.find)) {
      const hintIdx = rep.hint ? next.indexOf(rep.hint) : -1;
      const excerpt =
        hintIdx >= 0
          ? next.slice(Math.max(0, hintIdx - 120), Math.min(next.length, hintIdx + 180)).replace(/\s+/g, " ")
          : `Anchor not found: ${rep.find.slice(0, 120)}`;
      console.error(`PATCH_MISMATCH\tadvisor-confidence-gate\tpkg=pi-omp-advisor@${version}\tfile=${relPath}\toffset=${hintIdx}`);
      console.error(`EXCERPT\t${excerpt}`);
      console.error(`INVARIANT\t${rep.invariant}`);
      process.exit(1);
    }
    next = next.replace(rep.find, rep.replace);
  }
  return { changed: next !== original, content: next };
}

const version = readVersion(pkgDir);

const plans = [
  {
    rel: "src/advisor/watchdog-config.ts",
    replacements: [
      {
        hint: "notebook: boolean | undefined;",
        find: "  /** Top-level `notebook: true|false`: the optional advisor notebook (default off). */\n  notebook: boolean | undefined;",
        replace:
          "  /** Top-level `notebook: true|false`: the optional advisor notebook (default off). */\n  notebook: boolean | undefined;\n  /** 3-tier delivery mode (`notify` | `safe` | `auto`). */\n  deliveryMode?: \"notify\" | \"safe\" | \"auto\";",
        doneCheck: "deliveryMode?: \"notify\" | \"safe\" | \"auto\";",
        invariant: "Expose deliveryMode on DiscoveredAdvisors.",
      },
      {
        hint: "let notebook: boolean | undefined;",
        find: "  let notebook: boolean | undefined;",
        replace: "  let notebook: boolean | undefined;\n  let deliveryMode: \"notify\" | \"safe\" | \"auto\" | undefined;",
        doneCheck: "let deliveryMode: \"notify\" | \"safe\" | \"auto\" | undefined;",
        invariant: "Track parsed deliveryMode during WATCHDOG.yml discovery.",
      },
      {
        hint: 'if (typeof doc.notebook === "boolean")',
        find:
          '    if (typeof doc.notebook === "boolean") {\n      notebook = doc.notebook;\n    } else if (doc.notebook !== undefined) {\n      console.error(`[pi-omp-advisor] advisor config ${item.path}: ignoring invalid "notebook" (expected true or false)`);\n    }',
        replace:
          '    if (typeof doc.notebook === "boolean") {\n      notebook = doc.notebook;\n    } else if (doc.notebook !== undefined) {\n      console.error(`[pi-omp-advisor] advisor config ${item.path}: ignoring invalid "notebook" (expected true or false)`);\n    }\n    const rawDeliveryMode = (doc as Record<string, unknown>).deliveryMode;\n    if (rawDeliveryMode === "notify" || rawDeliveryMode === "safe" || rawDeliveryMode === "auto") {\n      deliveryMode = rawDeliveryMode;\n    } else if (rawDeliveryMode !== undefined) {\n      console.error(`[pi-omp-advisor] advisor config ${item.path}: ignoring invalid "deliveryMode" (expected notify, safe, or auto)`);\n    }',
        doneCheck: 'rawDeliveryMode === "notify" || rawDeliveryMode === "safe" || rawDeliveryMode === "auto"',
        invariant: "Parse top-level deliveryMode from WATCHDOG.yml.",
      },
      {
        hint: "configFound: parsedAnyConfig,",
        find: "    notebook,\n    configFound: parsedAnyConfig,",
        replace: "    notebook,\n    deliveryMode,\n    configFound: parsedAnyConfig,",
        doneCheck: "    deliveryMode,\n    configFound: parsedAnyConfig,",
        invariant: "Return deliveryMode from discoverAdvisorConfigs.",
      },
    ],
  },
  {
    rel: "src/advisor/orchestrator.ts",
    replacements: [
      {
        hint: "#notebookEnabled = false;",
        find: "  #notebookEnabled = false;",
        replace: "  #notebookEnabled = false;\n  #deliveryMode: \"notify\" | \"safe\" | \"auto\" = \"safe\";",
        doneCheck: "#deliveryMode: \"notify\" | \"safe\" | \"auto\" = \"safe\";",
        invariant: "Store deliveryMode on AdvisorOrchestrator.",
      },
      {
        hint: "this.#notebookEnabled = configs.notebook === true;",
        find: "    this.#notebookEnabled = configs.notebook === true;",
        replace:
          "    this.#notebookEnabled = configs.notebook === true;\n    this.#deliveryMode = configs.deliveryMode ?? \"safe\";",
        doneCheck: "this.#deliveryMode = configs.deliveryMode ?? \"safe\";",
        invariant: "Initialize #deliveryMode in AdvisorOrchestrator.start().",
      },
      {
        hint: "setPreserveOnly(value: boolean): void",
        find: "  setPreserveOnly(value: boolean): void {\n    this.#preserveOnly = value;\n  }",
        replace:
          "  setPreserveOnly(value: boolean): void {\n    this.#preserveOnly = value;\n  }\n\n  setDeliveryMode(mode: \"notify\" | \"safe\" | \"auto\"): void {\n    this.#deliveryMode = mode;\n  }",
        doneCheck: "setDeliveryMode(mode: \"notify\" | \"safe\" | \"auto\"): void",
        invariant: "Allow switching deliveryMode live on AdvisorOrchestrator.",
      },
      {
        hint: "if (this.#paused) {",
        find: "    if (this.#paused) {\n      this.#host.preserveAdvice(noteRecord);\n      return;\n    }",
        replace:
          "    const sevRank = (s: AdvisorSeverity | undefined) => (s === \"blocker\" ? 2 : s === \"concern\" ? 1 : 0);\n" +
          "    const modeMinRank = this.#deliveryMode === \"notify\" ? 3 : this.#deliveryMode === \"safe\" ? 2 : 1;\n" +
          "    if (this.#paused || sevRank(severity) < modeMinRank) {\n      this.#host.preserveAdvice(noteRecord);\n      return;\n    }",
        doneCheck: "const modeMinRank = this.#deliveryMode === \"notify\" ? 3 : this.#deliveryMode === \"safe\" ? 2 : 1;",
        invariant: "Route notes below deliveryMode threshold to Advisor Inbox (preserve).",
      },
      {
        hint: "export interface DiscoveredAdvisorsLike",
        find: "  notebook?: boolean;",
        replace: "  notebook?: boolean;\n  deliveryMode?: \"notify\" | \"safe\" | \"auto\";",
        doneCheck: "  deliveryMode?: \"notify\" | \"safe\" | \"auto\";",
        invariant: "Declare deliveryMode on DiscoveredAdvisorsLike.",
      },
    ],
  },
  {
    rel: "src/index.ts",
    replacements: [
      {
        hint: "ADVISOR_COMMAND_COMPLETIONS",
        find: '  { value: "help", label: "help", description: "Show commands, shortcuts, and delivery behavior" },',
        replace:
          '  { value: "mode", label: "mode [notify|safe|auto]", description: "查看或切换投递模式：notify(纯提醒) / safe(保守插入) / auto(普通插入)" },\n' +
          '  { value: "notify", label: "notify", description: "纯提醒：全部仅停留在收件箱给用户看，绝不自动插入主工作流" },\n' +
          '  { value: "safe", label: "safe", description: "保守插入：仅致命 blocker 自动介入，其余留在收件箱" },\n' +
          '  { value: "auto", label: "auto", description: "普通插入：高把握 concern + blocker 自动介入，nit 留在收件箱" },\n' +
          '  { value: "help", label: "help", description: "Show commands, shortcuts, and delivery behavior" },',
        doneCheck: 'value: "mode", label: "mode [notify|safe|auto]"',
        invariant: "Expose 3-tier deliveryMode commands in /advisor autocomplete.",
      },
      {
        hint: "let advisorPaused = false;",
        find: "  let advisorPaused = false;",
        replace:
          "  let advisorPaused = false;\n" +
          "  type AdvisorDeliveryMode = \"notify\" | \"safe\" | \"auto\";\n" +
          "  let deliveryMode: AdvisorDeliveryMode = \"safe\";\n" +
          "  let deliveryModeOverride: AdvisorDeliveryMode | undefined;\n" +
          "  const severityRank = (s: string | undefined) => (s === \"blocker\" ? 2 : s === \"concern\" ? 1 : 0);\n" +
          "  const deliveryModeMinRank = (m: AdvisorDeliveryMode) => (m === \"notify\" ? 3 : m === \"safe\" ? 2 : 1);",
        doneCheck: "type AdvisorDeliveryMode = \"notify\" | \"safe\" | \"auto\";",
        invariant: "Track active 3-tier deliveryMode in pi-omp-advisor extension state.",
      },
      {
        hint: "function reportAdvisorProblem(",
        find:
          '  function reportAdvisorProblem(message: string): void {\n    const mode = (sessionContext?.mode ?? lastMode) as string | undefined;\n    if (mode !== "tui" && mode !== "interactive") console.error(`[pi-omp-advisor] ${message}`);\n  }',
        replace:
          '  function reportAdvisorProblem(message: string): void {\n    const mode = (sessionContext?.mode ?? lastMode) as string | undefined;\n    if (mode !== "tui" && mode !== "interactive") console.error(`[pi-omp-advisor] ${message}`);\n    else if (sessionContext?.hasUI && message.includes("no model matched")) sessionContext.ui.notify(message, "warning");\n  }',
        doneCheck: 'message.includes("no model matched")',
        invariant: "Surface a visible TUI warning when a pinned advisor model is unavailable.",
      },
      {
        hint: "notePreview(item, 120)",
        find: '          return `  ${styledMarker} ${source}${title}${theme.fg("dim", notePreview(item, 120))}`;',
        replace:
          '          const headerLine = `  ${styledMarker} ${source}${item.shortTitle ? theme.bold(item.shortTitle) : theme.fg("dim", item.severity ?? "nit")}`;\n' +
          '          const bodyLines = item.note.trim().split("\\n").map(line => `    ${theme.fg("customMessageText", line)}`);\n' +
          '          return [headerLine, ...bodyLines].join("\\n");',
        doneCheck: 'const bodyLines = item.note.trim().split("\\n").map',
        invariant: "Render full wrapped multi-line advisory text in the Advisor inbox widget above the editor.",
      },
      {
        hint: "Advisor inbox ·",
        find: '        theme.fg("warning", theme.bold(`Advisor inbox · ${items.length} queued`)) +',
        replace:
          '        theme.fg("warning", theme.bold(`Advisor inbox · ${items.length} queued`)) +\n' +
          '          theme.fg("dim", ` · mode: ${deliveryMode}`) +',
        doneCheck: '· mode: ${deliveryMode}',
        invariant: "Show active deliveryMode in the Advisor inbox widget header.",
      },
      {
        hint: 'deliverQueuedAdvice(restored, "intoRun")',
        find: '    if (primary.running && !advisorPaused && ctx.signal?.aborted !== true) deliverQueuedAdvice(restored, "intoRun");',
        replace:
          '    if (primary.running && !advisorPaused && ctx.signal?.aborted !== true) {\n' +
          '      const minRank = deliveryModeMinRank(deliveryMode);\n' +
          '      const eligibleRestored = restored.filter(item => severityRank(item.severity) >= minRank);\n' +
          '      if (eligibleRestored.length > 0) deliverQueuedAdvice(eligibleRestored, "intoRun");\n' +
          '    }',
        doneCheck: 'const eligibleRestored = restored.filter',
        invariant: "Filter restored inbox notes after /tree branch switch by deliveryMode.",
      },
      {
        hint: 'const inboxLabel = `Inbox',
        find: '      const inboxLabel = `Inbox (${inbox.items.length} queued)`;',
        replace:
          '      const inboxLabel = `Inbox (${inbox.items.length} queued)`;\n' +
          '      const modeLabel = `Delivery mode: ${deliveryMode} (notify / safe / auto)…`;',
        doneCheck: 'const modeLabel = `Delivery mode: ${deliveryMode}',
        invariant: "Expose deliveryMode picker label in /advisor interactive menu.",
      },
      {
        hint: "inboxLabel,",
        find: "        inboxLabel,\n        ...(inbox.items.length > 0",
        replace: "        inboxLabel,\n        modeLabel,\n        ...(inbox.items.length > 0",
        doneCheck: "        modeLabel,\n        ...(inbox.items.length > 0",
        invariant: "Include deliveryMode picker in /advisor menu options.",
      },
      {
        hint: "if (choice === inboxLabel)",
        find: "      if (choice === inboxLabel) {\n        await showAdvisorInbox(ctx);\n        continue;\n      }",
        replace:
          "      if (choice === inboxLabel) {\n        await showAdvisorInbox(ctx);\n        continue;\n      }\n" +
          "      if (choice === modeLabel) {\n" +
          '        const picked = await ctx.ui.select("Advisor 投递模式", [\n' +
          '          "notify — 纯提醒（全部留在上方收件箱，绝不自动插入主工作流）",\n' +
          '          "safe — 保守插入（仅致命 blocker 自动介入，nit/concern 留在收件箱）",\n' +
          '          "auto — 普通插入（高把握 concern + blocker 自动介入，nit 留在收件箱）",\n' +
          '          "Back",\n' +
          "        ]);\n" +
          '        if (picked && picked !== "Back") {\n' +
          '          const chosen = picked.split(" ")[0] as AdvisorDeliveryMode;\n' +
          '          await handleCommand(`mode ${chosen}`, ctx);\n' +
          "        }\n" +
          "        continue;\n" +
          "      }",
        doneCheck: "if (choice === modeLabel)",
        invariant: "Handle interactive deliveryMode selection in /advisor menu.",
      },
      {
        hint: "pi-omp-advisor: ${state}",
        find: '    ctx.ui.notify(`pi-omp-advisor: ${state}${subagentNote}${hostErrorNote}`, hostError || overview.some(s => isAdvisorFailureStatus(s.status)) ? "warning" : "info");',
        replace:
          '    ctx.ui.notify(`pi-omp-advisor: ${state} · mode: ${deliveryMode}${subagentNote}${hostErrorNote}`, hostError || overview.some(s => isAdvisorFailureStatus(s.status)) ? "warning" : "info");',
        doneCheck: '${state} · mode: ${deliveryMode}',
        invariant: "Report current deliveryMode in /advisor status.",
      },
      {
        hint: "function releaseInboxAheadOfPrompt()",
        find: '    deliverQueuedAdvice([...inbox.items], "aheadOfPrompt");',
        replace:
          '    const minRank = deliveryModeMinRank(deliveryMode);\n    const eligible = inbox.items.filter(item => severityRank(item.severity) >= minRank);\n    if (eligible.length > 0) deliverQueuedAdvice(eligible, "aheadOfPrompt");',
        doneCheck: 'if (eligible.length > 0) deliverQueuedAdvice(eligible, "aheadOfPrompt");',
        invariant: "Only auto-release inbox items meeting deliveryMode threshold ahead of a user prompt.",
      },
      {
        hint: "function releaseInboxIntoActiveRun(",
        find: '    deliverQueuedAdvice([...inbox.items], "intoRun");',
        replace:
          '    const minRank = deliveryModeMinRank(deliveryMode);\n    const eligible = inbox.items.filter(item => severityRank(item.severity) >= minRank);\n    if (eligible.length > 0) deliverQueuedAdvice(eligible, "intoRun");',
        doneCheck: 'if (eligible.length > 0) deliverQueuedAdvice(eligible, "intoRun");',
        invariant: "Only auto-release inbox items meeting deliveryMode threshold into an active run.",
      },
      {
        hint: "lastDiscoveredConfigs = discovered;",
        find: "      lastDiscoveredConfigs = discovered;",
        replace:
          '      lastDiscoveredConfigs = discovered;\n      deliveryMode = deliveryModeOverride ?? discovered.deliveryMode ?? "safe";',
        doneCheck: 'deliveryMode = deliveryModeOverride ?? discovered.deliveryMode ?? "safe";',
        invariant: "Sync deliveryMode from discovered WATCHDOG.yml config on orchestrator start.",
      },
      {
        hint: "if (advisorPaused) await orchestrator.setPaused(true);",
        find: "      if (advisorPaused) await orchestrator.setPaused(true);",
        replace:
          "      orchestrator.setDeliveryMode(deliveryMode);\n      if (advisorPaused) await orchestrator.setPaused(true);",
        doneCheck: "orchestrator.setDeliveryMode(deliveryMode);",
        invariant: "Apply effective deliveryMode on AdvisorOrchestrator after start.",
      },
      {
        hint: 'if (first === "off") {',
        find: '    if (first === "off") {',
        replace:
          '    if (first === "mode" || first === "notify" || first === "safe" || first === "auto") {\n' +
          '      const target = first === "mode" ? second : first;\n' +
          '      const labels: Record<AdvisorDeliveryMode, string> = {\n' +
          '        notify: "纯提醒（全部留在上方收件箱，绝不自动插入主工作流）",\n' +
          '        safe: "保守插入（仅致命 blocker 自动介入，nit/concern 留在收件箱）",\n' +
          '        auto: "普通插入（高把握 concern + blocker 自动介入，nit 留在收件箱）",\n' +
          '      };\n' +
          '      if (!target) {\n' +
          '        ctx.ui.notify(`Advisor 当前模式：${deliveryMode} — ${labels[deliveryMode]}。切换：${advisorCommandName()} mode <notify|safe|auto>`, "info");\n' +
          '        return;\n' +
          '      }\n' +
          '      if (target !== "notify" && target !== "safe" && target !== "auto") {\n' +
          '        ctx.ui.notify(`用法：${advisorCommandName()} mode <notify|safe|auto>`, "warning");\n' +
          '        return;\n' +
          '      }\n' +
          '      deliveryModeOverride = target;\n' +
          '      deliveryMode = target;\n' +
          '      orchestrator?.setDeliveryMode(target);\n' +
          '      updateInboxWidget(ctx);\n' +
          '      ctx.ui.notify(`Advisor 已切换为 ${target} — ${labels[target]}`, "info");\n' +
          '      return;\n' +
          '    }\n' +
          '    if (first === "off") {',
        doneCheck: 'first === "mode" || first === "notify" || first === "safe" || first === "auto"',
        invariant: "Support runtime /advisor mode <notify|safe|auto> and shorthand commands.",
      },
    ],
  },
];

// Validate all files in memory first so we never leave partial edits on mismatch.
const staged = plans.map((plan) => {
  const full = path.join(pkgDir, plan.rel);
  return { full, ...applyFileReplacements(full, plan.rel, plan.replacements, version) };
});

let changedCount = 0;
for (const item of staged) {
  if (item.changed) {
    fs.writeFileSync(item.full, item.content);
    changedCount++;
  }
}

if (changedCount > 0) {
  console.log(`patched\t3-tier deliveryMode + wrapped Inbox + missing-model notice in ${changedCount} file(s)`);
} else {
  console.log("unchanged\talready patched");
}
