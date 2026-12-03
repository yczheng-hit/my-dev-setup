#!/usr/bin/env node
// Unified runner for post-install third-party npm patches.
// Always tries the repository's official patch first:
//   - If official succeeds and a machine-local override exists in <stateRoot>/local-patches/<name>.mjs:
//       * With --retire-obsolete (live apply): archives the obsolete local override into retired/.
//       * Without --retire-obsolete (temp staging): notes that it will be retired on apply.
//   - If official fails:
//       * Falls back to <stateRoot>/local-patches/<name>.mjs when present.
//       * Otherwise fails closed (exit 1) with structured diagnostics and recovery instructions.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const NPM_PATCHES = [
  {
    name: "supi-lazy-imports",
    script: "scripts/supi-lazy-imports.mjs",
    targetRel: "npm/node_modules/@mrclrchtr/supi-review/node_modules/@mrclrchtr/supi-code-intelligence/src/headless.ts",
  },
  {
    name: "devin-enterprise-rest",
    script: "scripts/devin-enterprise-rest.mjs",
    targetRel: "npm/node_modules/@buyong/pi-devin",
  },
  {
    name: "advisor-confidence-gate",
    script: "scripts/advisor-confidence-gate.mjs",
    targetRel: "npm/node_modules/pi-omp-advisor",
  },
];

function parseArgs(argv) {
  const opts = { retireObsolete: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--retire-obsolete") opts.retireObsolete = true;
    else if (a === "--repo" && argv[i + 1]) opts.repo = path.resolve(argv[++i]);
    else if (a === "--agent-dir" && argv[i + 1]) opts.agentDir = path.resolve(argv[++i]);
    else if (a === "--state-root" && argv[i + 1]) opts.stateRoot = path.resolve(argv[++i]);
    else throw new Error(`Unknown/missing argument: ${a}`);
  }
  if (!opts.repo || !opts.agentDir) {
    throw new Error("usage: run-npm-patches.mjs --repo <dir> --agent-dir <dir> [--state-root <dir>] [--retire-obsolete]");
  }
  opts.stateRoot ??= path.join(opts.agentDir, "state/my-dev-setup");
  return opts;
}

export function runNpmPatches(options, patches = NPM_PATCHES) {
  const { repo, agentDir, stateRoot, retireObsolete = false } = options;
  const localDir = path.join(stateRoot, "local-patches");
  const results = [];

  for (const patch of patches) {
    const target = path.join(agentDir, patch.targetRel);
    if (!fs.existsSync(target)) {
      results.push({ name: patch.name, status: "skipped", detail: "target not installed" });
      continue;
    }
    const officialScript = path.join(repo, patch.script);
    const localScript = path.join(localDir, `${patch.name}.mjs`);
    const hasLocal = fs.existsSync(localScript);

    const official = spawnSync(process.execPath, [officialScript, target], { encoding: "utf8" });
    if (official.status === 0) {
      const detail = (official.stdout || "").trim() || "ok";
      console.log(`${patch.name}\t${detail}`);
      let retiredTo = null;
      if (hasLocal) {
        if (retireObsolete) {
          const retiredDir = path.join(localDir, "retired");
          fs.mkdirSync(retiredDir, { recursive: true, mode: 0o700 });
          retiredTo = path.join(retiredDir, `${patch.name}-${Date.now()}.mjs`);
          fs.renameSync(localScript, retiredTo);
          console.log(`retired\t${patch.name}\tofficial patch succeeded; archived obsolete local override to ${retiredTo}`);
        } else {
          console.log(`note\t${patch.name}\tofficial patch succeeded; local override will be retired on apply`);
        }
      }
      results.push({ name: patch.name, status: "official", detail, retiredTo });
      continue;
    }

    if (hasLocal) {
      const local = spawnSync(process.execPath, [localScript, target], { encoding: "utf8" });
      if (local.status === 0) {
        const detail = (local.stdout || "").trim() || "ok";
        console.log(`local-patch\t${patch.name}\tusing local override (official failed): ${detail}`);
        results.push({ name: patch.name, status: "local", detail });
        continue;
      }
      if (official.stderr) process.stderr.write(official.stderr);
      if (local.stderr) process.stderr.write(local.stderr);
      console.error(`PATCH_FAILED\t${patch.name}\tboth official and local override failed`);
      console.error(`LOCAL_OVERRIDE_HINT\tUpdate ${officialScript} (or ${localScript}) to handle the new upstream layout, then re-run ./bootstrap.sh.`);
      const err = new Error(`Patch failed (official and local override): ${patch.name}`);
      err.exitCode = 1;
      throw err;
    }

    if (official.stderr) process.stderr.write(official.stderr);
    console.error(`LOCAL_OVERRIDE_HINT\tFix ${officialScript} (if pushing to repo) or place a machine-local override at ${localScript}, then re-run ./bootstrap.sh.`);
    const err = new Error(`Patch failed: ${patch.name}`);
    err.exitCode = 1;
    throw err;
  }

  return results;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    runNpmPatches(parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(error.message);
    process.exitCode = error.exitCode ?? 1;
  }
}
