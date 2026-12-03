import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const devinScript = path.join(repo, "scripts/devin-enterprise-rest.mjs");
const runnerScript = path.join(repo, "scripts/run-npm-patches.mjs");

function mkTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("devin-enterprise-rest patches both unbundled 0.1.16 TS and minified 0.1.17 dist chunk idempotently", () => {
  const root = mkTempDir("devin-patch-ok-");
  try {
    // Shape A: 0.1.16 src/core/client.ts
    const pkg16 = path.join(root, "pkg16");
    fs.mkdirSync(path.join(pkg16, "src/core"), { recursive: true });
    fs.writeFileSync(path.join(pkg16, "package.json"), JSON.stringify({ name: "@buyong/pi-devin", version: "0.1.16" }));
    fs.writeFileSync(
      path.join(pkg16, "src/core/client.ts"),
      'if (candidate !== restBaseURL && candidate !== transport.baseURL) return yield* failWith("Unverified REST server. Specify it explicitly with --rest-server.");\n',
    );
    let res = spawnSync(process.execPath, [devinScript, pkg16], { encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^patched\t/);
    assert.ok(fs.readFileSync(path.join(pkg16, "src/core/client.ts"), "utf8").includes("https://api.devinenterprise.com"));
    // Idempotent second run
    res = spawnSync(process.execPath, [devinScript, pkg16], { encoding: "utf8" });
    assert.equal(res.status, 0);
    assert.match(res.stdout, /^unchanged\t/);

    // Shape B: 0.1.17 nested minified dist chunk
    const pkg17 = path.join(root, "pkg17");
    fs.mkdirSync(path.join(pkg17, "dist/chunks"), { recursive: true });
    fs.writeFileSync(path.join(pkg17, "package.json"), JSON.stringify({ name: "@buyong/pi-devin", version: "0.1.17" }));
    fs.writeFileSync(
      path.join(pkg17, "dist/chunks/chunk-ABC.js"),
      'let C=yield*Jo(N.apiUrl);if(C!==c&&C!==l.baseURL)return yield*ne("Unverified REST server. Specify it explicitly with --rest-server.");c=C',
    );
    res = spawnSync(process.execPath, [devinScript, pkg17], { encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^patched\t/);
    const patched17 = fs.readFileSync(path.join(pkg17, "dist/chunks/chunk-ABC.js"), "utf8");
    assert.ok(patched17.includes('C!==l.baseURL && C !== "https://api.devinenterprise.com"'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("devin-enterprise-rest fails closed with structured PATCH_MISMATCH diagnostics on unrecognized upstream layout", () => {
  const root = mkTempDir("devin-patch-mismatch-");
  try {
    fs.mkdirSync(path.join(root, "dist"), { recursive: true });
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@buyong/pi-devin", version: "0.2.0" }));
    fs.writeFileSync(
      path.join(root, "dist/index.js"),
      'const allowed = new Set([restBaseURL]); if (!allowed.has(candidate)) throw new Error("Unverified REST server. Specify it explicitly with --rest-server.");',
    );
    const res = spawnSync(process.execPath, [devinScript, root], { encoding: "utf8" });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /PATCH_MISMATCH\tdevin-enterprise-rest\tpkg=@buyong\/pi-devin@0\.2\.0\tfile=dist\/index\.js/);
    assert.match(res.stderr, /EXCERPT\t/);
    assert.match(res.stderr, /INVARIANT\tAllow https:\/\/api\.devinenterprise\.com/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("run-npm-patches falls back to local-patches on official failure and auto-retires obsolete local override once official succeeds", () => {
  const root = mkTempDir("run-npm-patches-");
  try {
    const agentDir = path.join(root, "agent");
    const stateRoot = path.join(root, "state");
    const devinDir = path.join(agentDir, "npm/node_modules/@buyong/pi-devin");
    const localPatch = path.join(stateRoot, "local-patches/devin-enterprise-rest.mjs");
    fs.mkdirSync(path.join(devinDir, "dist"), { recursive: true });
    fs.mkdirSync(path.dirname(localPatch), { recursive: true });
    fs.writeFileSync(path.join(devinDir, "package.json"), JSON.stringify({ name: "@buyong/pi-devin", version: "0.2.0" }));

    // Case 1: Official fails, local override succeeds
    fs.writeFileSync(
      path.join(devinDir, "dist/index.js"),
      'if (!allowed.has(x)) throw new Error("Unverified REST server. Specify it explicitly with --rest-server.");',
    );
    fs.writeFileSync(
      localPatch,
      `import fs from "node:fs";
import path from "node:path";
const f = path.join(process.argv[2], "dist/index.js");
fs.writeFileSync(f, fs.readFileSync(f, "utf8") + "\\n// https://api.devinenterprise.com\\n");
console.log("patched\\tlocal override applied");
`,
    );

    let res = spawnSync(process.execPath, [runnerScript, "--repo", repo, "--agent-dir", agentDir, "--state-root", stateRoot], { encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /local-patch\tdevin-enterprise-rest\tusing local override/);
    assert.ok(fs.existsSync(localPatch), "local override kept while official fails");

    // Case 2: Official now succeeds (file already allows enterprise origin) -> stage mode notes retirement, apply mode retires it
    res = spawnSync(process.execPath, [runnerScript, "--repo", repo, "--agent-dir", agentDir, "--state-root", stateRoot], { encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /note\tdevin-enterprise-rest\tofficial patch succeeded; local override will be retired on apply/);
    assert.ok(fs.existsSync(localPatch), "stage mode does not retire local override yet");

    res = spawnSync(
      process.execPath,
      [runnerScript, "--repo", repo, "--agent-dir", agentDir, "--state-root", stateRoot, "--retire-obsolete"],
      { encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /retired\tdevin-enterprise-rest\tofficial patch succeeded; archived obsolete local override/);
    assert.equal(fs.existsSync(localPatch), false, "obsolete local override moved out of active directory");
    const retiredFiles = fs.readdirSync(path.join(stateRoot, "local-patches/retired"));
    assert.equal(retiredFiles.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


const advisorGateScript = path.join(repo, "scripts/advisor-confidence-gate.mjs");

test("advisor-confidence-gate patches pi-omp-advisor idempotently and fails closed on mismatch", () => {
  const root = mkTempDir("advisor-gate-");
  try {
    const pkg = path.join(root, "pi-omp-advisor");
    fs.mkdirSync(path.join(pkg, "src/advisor"), { recursive: true });
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "pi-omp-advisor", version: "0.7.4" }));
    fs.writeFileSync(
      path.join(pkg, "src/advisor/watchdog-config.ts"),
      `export interface DiscoveredAdvisors {
  /** Top-level \`notebook: true|false\`: the optional advisor notebook (default off). */
  notebook: boolean | undefined;
}
export async function discoverAdvisorConfigs() {
  let notebook: boolean | undefined;
  let parsedAnyConfig = false;
  for (const item of []) {
    const doc = {} as any;
    if (typeof doc.notebook === "boolean") {
      notebook = doc.notebook;
    } else if (doc.notebook !== undefined) {
      console.error(\`[pi-omp-advisor] advisor config \${item.path}: ignoring invalid "notebook" (expected true or false)\`);
    }
  }
  return {
    notebook,
    configFound: parsedAnyConfig,
  };
}
`,
    );
    fs.writeFileSync(
      path.join(pkg, "src/advisor/orchestrator.ts"),
      `export class AdvisorOrchestrator {
  #notebookEnabled = false;
  async start(configs: any) {
    this.#notebookEnabled = configs.notebook === true;
  }
  #routeAdvice(noteRecord: any, severity: any) {
    if (this.#paused) {
      this.#host.preserveAdvice(noteRecord);
      return;
    }
  }
  setPreserveOnly(value: boolean): void {
    this.#preserveOnly = value;
  }
}
export interface DiscoveredAdvisorsLike {
  notebook?: boolean;
}
`,
    );
    fs.writeFileSync(
      path.join(pkg, "src/index.ts"),
      `const ADVISOR_COMMAND_COMPLETIONS = [
  { value: "help", label: "help", description: "Show commands, shortcuts, and delivery behavior" },
];
export default function () {
  let advisorPaused = false;
  function reportAdvisorProblem(message: string): void {
    const mode = (sessionContext?.mode ?? lastMode) as string | undefined;
    if (mode !== "tui" && mode !== "interactive") console.error(\`[pi-omp-advisor] \${message}\`);
  }
  function updateInboxWidget() {
        theme.fg("warning", theme.bold(\`Advisor inbox · \${items.length} queued\`)) +
          return \`  \${styledMarker} \${source}\${title}\${theme.fg("dim", notePreview(item, 120))}\`;
  }
  function releaseInboxAheadOfPrompt(): void {
    deliverQueuedAdvice([...inbox.items], "aheadOfPrompt");
  }
  function releaseInboxIntoActiveRun(): void {
    deliverQueuedAdvice([...inbox.items], "intoRun");
  }
  function onTree() {
    if (primary.running && !advisorPaused && ctx.signal?.aborted !== true) deliverQueuedAdvice(restored, "intoRun");
  }
  async function start(discovered: any) {
      lastDiscoveredConfigs = discovered;
      if (advisorPaused) await orchestrator.setPaused(true);
  }
  async function menu() {
      const inboxLabel = \`Inbox (\${inbox.items.length} queued)\`;
      const options = [
        inboxLabel,
        ...(inbox.items.length > 0 ? [] : []),
      ];
      if (choice === inboxLabel) {
        await showAdvisorInbox(ctx);
        continue;
      }
  }
  function cmd(first: string) {
    if (first === "off") {
      return;
    }
    ctx.ui.notify(\`pi-omp-advisor: \${state}\${subagentNote}\${hostErrorNote}\`, hostError || overview.some(s => isAdvisorFailureStatus(s.status)) ? "warning" : "info");
  }
}
`,
    );

    let res = spawnSync(process.execPath, [advisorGateScript, pkg], { encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^patched\t.*3 file\(s\)/);

    // Idempotent second run
    res = spawnSync(process.execPath, [advisorGateScript, pkg], { encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^unchanged\t/);

    // Fail-closed mismatch on altered upstream layout (no partial write)
    const badPkg = path.join(root, "bad-advisor");
    fs.mkdirSync(path.join(badPkg, "src/advisor"), { recursive: true });
    fs.writeFileSync(path.join(badPkg, "package.json"), JSON.stringify({ name: "pi-omp-advisor", version: "0.9.0" }));
    fs.writeFileSync(path.join(badPkg, "src/advisor/watchdog-config.ts"), "export const changed = true;\n");
    fs.writeFileSync(path.join(badPkg, "src/advisor/orchestrator.ts"), "export const changed = true;\n");
    fs.writeFileSync(path.join(badPkg, "src/index.ts"), "export const changed = true;\n");
    res = spawnSync(process.execPath, [advisorGateScript, badPkg], { encoding: "utf8" });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /PATCH_MISMATCH\tadvisor-confidence-gate\tpkg=pi-omp-advisor@0\.9\.0/);
    assert.match(res.stderr, /INVARIANT\t/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
