import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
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

async function loadModules() {
  if (!host) throw new Error("Set PI_HOST_DIR or install pi on PATH");
  const req = createRequire(path.join(host, "package.json"));
  const { createJiti } = req("jiti");
  const alias = { "@earendil-works/pi-coding-agent": path.join(host, "dist/index.js") };
  for (const name of ["pi-ai", "pi-tui", "pi-agent-core"]) {
    const pkg = `@earendil-works/${name}`;
    const resolved = req.resolve.paths(pkg)?.map((base) => path.join(base, `${pkg}/dist/index.js`)).find((file) => fs.existsSync(file));
    if (resolved) alias[pkg] = resolved;
  }
  const jiti = createJiti(import.meta.url, { fsCache: false, alias });
  const extMod = await jiti.import(path.join(repo, "pi/extensions/markdown-br.ts"));
  const tui = await import(alias["@earendil-works/pi-tui"]);
  const coding = await import(alias["@earendil-works/pi-coding-agent"]);
  return { extMod, tui, coding };
}

test("markdown-br renders <br>/<br/>/<br /> inside Markdown tables as real line breaks while preserving inline codespans", async () => {
  const { extMod, tui, coding } = await loadModules();
  const { initTheme, getMarkdownTheme } = coding;
  if (typeof initTheme === "function") initTheme("dark", false);

  const handlers = new Map();
  extMod.default({ on: (name, fn) => handlers.set(name, fn) });

  try {
    const mdText = [
      "| 列一 | 说明 |",
      "| --- | --- |",
      "| 方案A | 第一行<br>第二行 <br/> 第三行 |",
      "| 字面标签 | 反引号里保持 `<br>` 原样 |",
    ].join("\n");

    const md = new tui.Markdown(mdText, 0, 0, getMarkdownTheme());
    const rendered = md.render(80).map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
    const joined = rendered.join("\n");

    assert.ok(joined.includes("第一行") && joined.includes("第二行") && joined.includes("第三行"));
    // Literal <br> in row 1 must be converted to line breaks (separate rows inside the table)
    const row1Line = rendered.find((l) => l.includes("第一行"));
    assert.ok(row1Line && !row1Line.includes("<br>"), `row 1 must not show literal <br>: ${row1Line}`);
    assert.ok(!row1Line.includes("第二行"), `第二行 should wrap onto its own line: ${row1Line}`);
    const row2Line = rendered.find((l) => l.includes("第二行"));
    assert.ok(row2Line && !row2Line.includes("<br/>"), `row 2 must not show literal <br/>: ${row2Line}`);
    // Inline codespan `<br>` in row 2 MUST stay literal
    const codeRow = rendered.find((l) => l.includes("反引号里保持"));
    assert.ok(codeRow && codeRow.includes("<br>"), `inline codespan <br> must remain literal: ${codeRow}`);
  } finally {
    handlers.get("session_shutdown")?.({}, { mode: "tui", hasUI: false });
  }
});
