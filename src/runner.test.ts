import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runClaude } from './runner';
import { parkedCount, shutdown } from './shutdown';

function fakeClaude(script: string) {
  const dir = mkdtempSync(join(tmpdir(), 'coding-agent-runner-'));
  const bin = join(dir, 'claude');
  writeFileSync(bin, `#!/bin/sh\ncat > /dev/null\n${script.replaceAll('$DIR', dir)}\n`);
  chmodSync(bin, 0o755);
  return { bin, dir };
}

const options = (bin: string, cwd: string) => ({ bin, cwd, prompt: 'x', sessionId: '00000000-0000-0000-0000-000000000000', resume: false, timeoutMs: 60_000 });

test('dokončený běh vrátí výsledek', async () => {
  const { bin, dir } = fakeClaude(`echo '{"subtype":"success","result":"ok"}'`);
  const result = await runClaude(options(bin, dir));
  assert.equal(result.ok, true);
  assert.equal(result.text, 'ok');
});

test('zmínka o limitu v úspěšném výstupu není limit', async () => {
  const { bin, dir } = fakeClaude(`echo '{"subtype":"success","result":"zkontrolovat rate limit"}'`);
  const result = await runClaude(options(bin, dir));
  assert.equal(result.ok, true);
  assert.equal(result.rateLimited, false);
});

test('chybový běh s usage limitem je limit', async () => {
  const { bin, dir } = fakeClaude(`echo '{"subtype":"success","is_error":true,"result":"Claude AI usage limit reached"}'`);
  const result = await runClaude(options(bin, dir));
  assert.equal(result.rateLimited, true);
});

test('ukončení služby běh zabije a zaparkuje, další běh se nespustí', async () => {
  const { bin, dir } = fakeClaude(`trap 'kill $!; touch $DIR/killed; exit 143' TERM\nsleep 30 & wait`);
  let settled = false;
  void runClaude(options(bin, dir)).finally(() => (settled = true));
  await new Promise((resolve) => setTimeout(resolve, 300));
  shutdown();
  const deadline = Date.now() + 5000;
  while (parkedCount() < 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(parkedCount(), 1);
  assert.ok(existsSync(join(dir, 'killed')));

  void runClaude(options(bin, dir)).finally(() => (settled = true));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(parkedCount(), 2);
  assert.equal(settled, false);
});
