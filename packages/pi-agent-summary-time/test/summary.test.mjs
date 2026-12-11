import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatAgentSummary, formatChinaTime } from '../extensions/summary.ts';

const data = { commands: 3, reads: 0, edits: 0, writes: 0, others: 0, failed: 0, durationMs: 36_000 };

test('appends the completion wall clock after duration in UTC+8', () => {
  assert.equal(formatAgentSummary(data, '2026-01-01T16:23:45.000Z'), '> *Ran 3 commands · 36s · 00:23:45 (UTC+8)*');
});

test('preserves tool summary categories, failures, duration and time on the same line', () => {
  assert.equal(formatAgentSummary({ ...data, commands: 1, reads: 2, failed: 1, durationMs: 61_000 }, '2026-06-01T05:04:03Z'), '> *Ran 1 command, read 2 files, 1 failed · 1m 1s · 13:04:03 (UTC+8)*');
});

test('invalid or missing entry timestamps do not produce a fake clock', () => {
  assert.equal(formatAgentSummary(data, undefined), '> *Ran 3 commands · 36s*');
  assert.equal(formatAgentSummary(data, 'not-a-date'), '> *Ran 3 commands · 36s*');
  assert.equal(formatAgentSummary({ ...data, commands: 0, durationMs: 0 }, undefined), '');
  assert.equal(formatAgentSummary({ ...data, commands: 0, durationMs: 3_200 }, '2026-01-01T00:00:00Z'), '> *3s · 08:00:00 (UTC+8)*');
  assert.equal(formatAgentSummary({ ...data, commands: 0, durationMs: 420 }, '2026-01-01T00:00:00Z'), '> *<1s · 08:00:00 (UTC+8)*');
});

test('format uses Asia/Shanghai rather than machine locale, including across UTC midnight', () => {
  assert.equal(formatChinaTime('2026-10-20T23:59:59Z'), '07:59:59 (UTC+8)');
  assert.equal(formatChinaTime('2026-01-01T00:00:00Z'), '08:00:00 (UTC+8)');
});


test('extension appends agent-summary for 0-tool and 1-tool completed turns, skips >=2-tool turns and aborted 0-tool turns', async () => {
  const { createRequire } = await import('node:module');
  const { spawnSync } = await import('node:child_process');
  const fs = await import('node:fs');
  const path = await import('node:path');
  let host = process.env.PI_HOST_DIR;
  if (!host) {
    const bin = spawnSync('sh', ['-c', 'command -v pi'], { encoding: 'utf8' }).stdout?.trim();
    if (bin) {
      for (let dir = path.dirname(fs.realpathSync(bin)); dir !== path.dirname(dir); dir = path.dirname(dir)) {
        try {
          if (JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name === '@earendil-works/pi-coding-agent') {
            host = dir;
            break;
          }
        } catch {}
      }
    }
  }
  const req = createRequire(path.join(host, 'package.json'));
  const { createJiti } = req('jiti');
  const alias = { '@earendil-works/pi-coding-agent': path.join(host, 'dist/index.js') };
  for (const name of ['pi-ai', 'pi-tui']) {
    const pkg = `@earendil-works/${name}`;
    const resolved = req.resolve.paths(pkg)?.map((base) => path.join(base, `${pkg}/dist/index.js`)).find((f) => fs.existsSync(f));
    if (resolved) alias[pkg] = resolved;
  }
  const jiti = createJiti(import.meta.url, { fsCache: false, alias });
  const { default: ext } = await jiti.import('../extensions/index.ts');

  const handlers = new Map();
  const appended = [];
  ext({
    registerEntryRenderer: () => {},
    on: (name, fn) => handlers.set(name, fn),
    appendEntry: (type, data) => appended.push({ type, data }),
  });

  // 1. 0-tool completed reply -> appended
  handlers.get('agent_start')();
  handlers.get('agent_end')({ messages: [{ role: 'assistant', stopReason: 'stop' }] });
  assert.equal(appended.length, 1);
  assert.equal(appended[0].type, 'agent-summary');
  assert.ok(appended[0].data.durationMs >= 1 && typeof appended[0].data.endedAt === 'number');

  // 2. 1-tool completed reply -> appended with count
  handlers.get('agent_start')();
  handlers.get('tool_execution_start')({ toolName: 'bash', args: { command: 'ls' } });
  handlers.get('tool_execution_end')({ isError: false });
  handlers.get('agent_end')({ messages: [{ role: 'assistant', stopReason: 'stop' }] });
  assert.equal(appended.length, 2);
  assert.equal(appended[1].data.commands, 1);

  // 3. >=2-tool turn -> deferred to pi-cc-extensions (no duplicate)
  handlers.get('agent_start')();
  handlers.get('tool_execution_start')({ toolName: 'read', args: { path: 'a.ts' } });
  handlers.get('tool_execution_end')({ isError: false });
  handlers.get('tool_execution_start')({ toolName: 'read', args: { path: 'b.ts' } });
  handlers.get('tool_execution_end')({ isError: false });
  handlers.get('agent_end')({ messages: [{ role: 'assistant', stopReason: 'stop' }] });
  assert.equal(appended.length, 2);

  // 4. Aborted 0-tool turn (e.g. Esc prompt restore) -> not appended
  handlers.get('agent_start')();
  handlers.get('agent_end')({ messages: [{ role: 'assistant', stopReason: 'aborted' }] });
  assert.equal(appended.length, 2);
});
