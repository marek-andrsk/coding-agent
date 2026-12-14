import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Config } from './config';
import { Dispatcher } from './dispatcher';
import type { Issue, Linear } from './linear/client';
import type { IssueState, State } from './state/state';
import type { Workflow } from './workflow';

const config = { states: {}, limits: { analysis: 1, development: 1 }, jobs: [], projects: [], claude: { bin: 'claude' } } as unknown as Config;
const flow = { team: { key: 'TEST' } } as unknown as Workflow;

function tempStateDir(t: { after(fn: () => void): void }) {
  const stateDir = mkdtempSync(join(tmpdir(), 'coding-agent-test-'));
  process.env.CODING_AGENT_STATE_DIR = stateDir;
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
}

test('pauza uprostřed ticku: updater čeká na tick a nic nového se nespustí', async (t) => {
  tempStateDir(t);
  let respond: (issues: Issue[]) => void = () => undefined;
  const issues = new Promise<Issue[]>((resolve) => (respond = resolve));
  const linear = { issuesInStates: () => issues } as unknown as Linear;
  const state = { issues: () => [] } as unknown as State;
  const dispatcher = new Dispatcher(config, linear, state, flow);

  const ticking = dispatcher.tick();
  dispatcher.pause();
  assert.equal(dispatcher.busy, true);
  respond([]);
  await ticking;
  assert.equal(dispatcher.busy, false);
});

test('zapomene jen zavřený nebo smazaný ticket; nesledovaný stav a výpadek Linearu session drží', async (t) => {
  tempStateDir(t);
  const tracked = (identifier: string) => ({ identifier, activeMinutes: 0 }) as IssueState;
  const entries: [string, IssueState][] = [
    ['done', tracked('T-1')],
    ['gone', tracked('T-2')],
    ['parked', tracked('T-3')],
    ['flaky', tracked('T-4')],
    ['polled', tracked('T-5')],
  ];
  const lookups: Record<string, () => Promise<Issue | null>> = {
    done: async () => ({ stateType: 'completed' }) as Issue,
    gone: async () => null,
    parked: async () => ({ stateType: 'started', state: 'Backlog' }) as Issue,
    flaky: async () => {
      throw new Error('Linear: 503');
    },
  };
  const forgotten: string[] = [];
  const linear = {
    issuesInStates: async () => [{ id: 'polled' }] as Issue[],
    findIssue: (id: string) => lookups[id](),
  } as unknown as Linear;
  const state = { issues: () => entries, forgetIssue: (id: string) => forgotten.push(id), issue: () => null } as unknown as State;

  await new Dispatcher(config, linear, state, flow).tick();
  assert.deepEqual(forgotten.sort(), ['done', 'gone']);
});

test('ruční spuštění neznámého jobu selže', async (t) => {
  tempStateDir(t);
  const dispatcher = new Dispatcher(config, {} as Linear, {} as State, flow);
  await assert.rejects(dispatcher.runJobNow('missing'), /missing/);
});
