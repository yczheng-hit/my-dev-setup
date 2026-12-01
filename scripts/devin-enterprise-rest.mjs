#!/usr/bin/env node
// Allow Devin Enterprise's official REST origin (https://api.devinenterprise.com) in
// @buyong/pi-devin (supports both unbundled src/core/client.ts <=0.1.16 and bundled dist/*.js >=0.1.17).
// Upstream only trusts https://api.devin.ai and https://server.codeium.com, which makes every
// pre-request GetUserStatus check fail on TEAMS_TIER_DEVIN_ENTERPRISE accounts with:
//   "Unverified REST server. Specify it explicitly with --rest-server."
import fs from "node:fs";
import path from "node:path";

const targetPath = process.argv[2];
if (!targetPath) {
  console.error("usage: devin-enterprise-rest.mjs <@buyong/pi-devin-dir-or-file>");
  process.exit(2);
}
if (!fs.existsSync(targetPath)) {
  console.log("skip\tno @buyong/pi-devin target");
  process.exit(0);
}

const ENTERPRISE_REST_ORIGIN = "https://api.devinenterprise.com";
// Matches both unminified `if (candidate !== restBaseURL && candidate !== transport.baseURL) return yield* failWith("Unverified REST server.`
// and minified `if(C!==c&&C!==l.baseURL)return yield*ne("Unverified REST server.`
const CHECK_RE =
  /(if\s*\(\s*([A-Za-z_$][\w$]*)\s*!==\s*[A-Za-z_$][\w$]*\s*&&\s*\2\s*!==\s*[A-Za-z_$][\w$]*\.baseURL)(\s*\)\s*return\s+yield\*\s*[A-Za-z_$][\w$]*\(\s*["']Unverified REST server\.)/;

function collectCandidates(entry) {
  const stat = fs.statSync(entry);
  if (stat.isFile()) return [entry];
  const files = [];
  const walk = (dir) => {
    for (const dirent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (dirent.name === "node_modules" || dirent.name === ".git") continue;
      const full = path.join(dir, dirent.name);
      if (dirent.isDirectory()) {
        walk(full);
      } else if (dirent.isFile() && /\.(?:[cm]?js|ts)$/.test(dirent.name)) {
        files.push(full);
      }
    }
  };
  walk(entry);
  return files;
}

const candidates = collectCandidates(targetPath);
let patched = 0;
let alreadyPatched = 0;
const mismatches = [];

for (const file of candidates) {
  const source = fs.readFileSync(file, "utf8");
  const needleIdx = source.indexOf("Unverified REST server.");
  if (needleIdx < 0) continue;
  if (source.includes(ENTERPRISE_REST_ORIGIN)) {
    alreadyPatched++;
    continue;
  }
  if (!CHECK_RE.test(source)) {
    const excerpt = source
      .slice(Math.max(0, needleIdx - 180), Math.min(source.length, needleIdx + 120))
      .replace(/\s+/g, " ");
    mismatches.push({
      file: path.relative(targetPath, file) || path.basename(file),
      offset: needleIdx,
      excerpt,
    });
    continue;
  }
  const rewritten = source.replace(CHECK_RE, `$1 && $2 !== "${ENTERPRISE_REST_ORIGIN}"$3`);
  fs.writeFileSync(file, rewritten);
  patched++;
}

if (mismatches.length > 0) {
  let version = "unknown";
  try {
    const pkgFile = fs.statSync(targetPath).isDirectory()
      ? path.join(targetPath, "package.json")
      : path.join(path.dirname(targetPath), "package.json");
    if (fs.existsSync(pkgFile)) version = JSON.parse(fs.readFileSync(pkgFile, "utf8")).version ?? version;
  } catch {}
  for (const m of mismatches) {
    console.error(`PATCH_MISMATCH\tdevin-enterprise-rest\tpkg=@buyong/pi-devin@${version}\tfile=${m.file}\toffset=${m.offset}`);
    console.error(`EXCERPT\t${m.excerpt}`);
  }
  console.error(`INVARIANT\tAllow ${ENTERPRISE_REST_ORIGIN} alongside restBaseURL and transport.baseURL.`);
  process.exit(1);
}

if (patched > 0) {
  console.log(`patched\tallowed ${ENTERPRISE_REST_ORIGIN} in ${patched} file(s)`);
} else if (alreadyPatched > 0) {
  console.log("unchanged\talready allows api.devinenterprise.com");
} else {
  console.log("unchanged\tno Unverified REST server restriction found");
}
