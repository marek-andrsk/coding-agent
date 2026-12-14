import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { recoverStructured } from './output';
import type { RunResult } from './runner';

const cwd = '/Users/test/repo';
const session = 'abc';

function setup(lines: object[]) {
  const projects = mkdtempSync(resolve(tmpdir(), 'coding-agent-so-'));
  const dir = resolve(projects, cwd.replace(/[/.]/g, '-'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, `${session}.jsonl`), lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  return projects;
}

const submit = (ts: string, input: object) => ({ type: 'assistant', timestamp: ts, message: { content: [{ type: 'tool_use', name: 'StructuredOutput', input }] } });

function run(text: string, structured: unknown = null): RunResult {
  const startedAt = new Date('2026-10-03T15:00:00.000Z');
  return { startedAt, endedAt: new Date('2026-10-03T15:13:00.000Z'), ok: true, rateLimited: false, error: null, text, structured, deniedTools: [] };
}

test('pozdní tah po StructuredOutput: výstup se obnoví a text připojí', () => {
  const projects = setup([
    submit('2026-10-03T13:33:00.000Z', { status: 'done', comment: 'starý plán' }),
    submit('2026-10-03T15:12:59.000Z', { status: 'done', comment: 'Implementováno.' }),
    { type: 'assistant', timestamp: '2026-10-03T15:13:03.000Z', message: { content: [{ type: 'text', text: 'Oprava je hotová.' }] } },
  ]);
  const result = run('Oprava je hotová.');
  recoverStructured(result, session, cwd, projects);
  assert.deepEqual(result.structured, { status: 'done', comment: 'Implementováno.\n\n**Dodatek po odevzdání:** Oprava je hotová.' });
});

test('platný výstup ani starší odevzdání se nemění', () => {
  const projects = setup([submit('2026-10-03T13:33:00.000Z', { status: 'done', comment: 'starý plán' })]);
  const valid = run('', { status: 'needs_human', comment: 'otázka' });
  recoverStructured(valid, session, cwd, projects);
  assert.deepEqual(valid.structured, { status: 'needs_human', comment: 'otázka' });

  const missing = run('jen text');
  recoverStructured(missing, session, cwd, projects);
  assert.equal(missing.structured, null);
});
