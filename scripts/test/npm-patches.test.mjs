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
