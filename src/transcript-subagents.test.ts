import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { interruptedSubagents } from './transcript';

test('interruptedSubagents najde subagenta zabitého v okně běhu', () => {
  const projects = mkdtempSync(resolve(tmpdir(), 'coding-agent-tr-'));
  const cwd = '/Users/test/repo';
  const dir = resolve(projects, cwd.replace(/[/.]/g, '-'));
  const session = 'abc';
  mkdirSync(resolve(dir, session, 'subagents'), { recursive: true });
  writeFileSync(resolve(dir, `${session}.jsonl`), '{"type":"user","timestamp":"2026-09-28T13:36:00.000Z"}\n');
  const line = (ts: string, text: string) => JSON.stringify({ type: 'user', timestamp: ts, message: { content: [{ type: 'text', text }] } }) + '\n';
  // První "description" v transkriptu patří definici nástroje, jméno úkolu je v meta souboru.
  writeFileSync(
    resolve(dir, session, 'subagents', 'agent-1.jsonl'),
    line('2026-09-28T13:36:47.000Z', 'start') +
      JSON.stringify({ type: 'attachment', timestamp: '2026-09-28T13:36:48.000Z', tools: [{ name: 'Bash', description: 'Run tests' }] }) +
      '\n' +
      line('2026-09-28T13:51:21.000Z', '[Request interrupted by user]'),
  );
  writeFileSync(resolve(dir, session, 'subagents', 'agent-1.meta.json'), JSON.stringify({ agentType: 'general-purpose', description: 'Implement backend', requestShape: 'background' }));
  writeFileSync(resolve(dir, session, 'subagents', 'agent-2.jsonl'), line('2026-09-28T13:36:47.000Z', 'start') + line('2026-09-28T13:41:08.000Z', 'The report has been sent.'));
  writeFileSync(resolve(dir, session, 'subagents', 'agent-old.jsonl'), line('2026-09-27T10:00:00.000Z', 'start') + line('2026-09-27T10:05:00.000Z', '[Request interrupted by user]'));
  const found = interruptedSubagents(session, cwd, new Date('2026-09-28T13:35:00.000Z'), projects);
  assert.deepEqual(found, ['Implement backend']);
});
