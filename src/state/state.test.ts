import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { State, type IssueState } from './state';

const tempDir = () => mkdtempSync(join(tmpdir(), 'coding-agent-state-'));

const issue: IssueState = {
  identifier: 'TEAM-1',
  sessionId: 's1',
  phase: 'analysis',
  repo: '/repo',
  inFlight: true,
  lastCommentAt: '',
  activeMinutes: 0,
  runs: 0,
  failures: 0,
};

test('starý stavový soubor bez jobů a appActor se načte a doplní', () => {
  const dir = tempDir();
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ issues: {} }));
  const state = new State(dir);
  assert.deepEqual(state.job('x'), {});
  assert.ok(state.appActor().since);
  assert.ok(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).appActor.since);
});

test('appActor.since se při dalším startu nemění', () => {
  const dir = tempDir();
  const since = new State(dir).appActor().since;
  assert.equal(new State(dir).appActor().since, since);
});

test('ticket se uloží, upraví a zapomene i po znovunačtení', () => {
  const dir = tempDir();
  const state = new State(dir);
  state.setIssue('i1', issue);
  state.updateIssue('i1', { inFlight: false, runs: 1 });
  const reloaded = new State(dir);
  assert.equal(reloaded.issue('i1')?.inFlight, false);
  assert.equal(reloaded.issue('i1')?.runs, 1);
  assert.equal(reloaded.issue('i1')?.sessionId, 's1');
  reloaded.forgetIssue('i1');
  assert.equal(new State(dir).issue('i1'), null);
  assert.deepEqual(new State(dir).issues(), []);
});

test('úprava neznámého ticketu selže', () => {
  assert.throws(() => new State(tempDir()).updateIssue('nope', { runs: 1 }));
});

test('stav jobu a srovnání přiřazení přežijí restart', () => {
  const dir = tempDir();
  const state = new State(dir);
  state.setJob('weekly', { lastRunAt: '2026-10-01T08:00:00.000Z', lastCommit: 'abc' });
  state.markAssignmentsSynced(3);
  const reloaded = new State(dir);
  assert.equal(reloaded.job('weekly').lastCommit, 'abc');
  assert.equal(reloaded.appActor().assignmentRules, 3);
  assert.equal(reloaded.appActor().since, state.appActor().since);
});
