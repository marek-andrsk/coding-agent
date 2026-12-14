import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentCheckout, followUps, trialOverdue, trialVerdict, type Trial } from './update';

test('jen změna kódu: bez instalace a daemon-reload', () => {
  assert.deepEqual(followUps(['src/dispatcher.ts', 'README.md', 'coding-agent.config.json']), { install: false, daemonReload: false });
});

test('změna závislostí: instalace', () => {
  assert.deepEqual(followUps(['pnpm-lock.yaml']), { install: true, daemonReload: false });
  assert.equal(followUps(['package.json']).install, true);
  assert.equal(followUps(['pnpm-workspace.yaml']).install, true);
});

test('unity: daemon-reload', () => {
  assert.deepEqual(followUps(['systemd/coding-agent.service']), { install: false, daemonReload: true });
});

const at = Date.parse('2026-10-02T10:00:00Z');
const trial: Trial = { from: 'aaa', to: 'bbb', commit: 'bbb', at: new Date(at).toISOString(), starts: 0 };

test('crash guard: bez zkušební verze nic', () => {
  assert.equal(trialVerdict(undefined, 'bbb', at), 'none');
});

test('crash guard: starty se počítají, po limitu návrat', () => {
  assert.equal(trialVerdict(trial, 'bbb', at + 10_000), 'start');
  assert.equal(trialVerdict({ ...trial, starts: 2 }, 'bbb', at + 30_000), 'start');
  assert.equal(trialVerdict({ ...trial, starts: 3 }, 'bbb', at + 40_000), 'rollback');
});

test('crash guard: lhůta běží od prvního startu, ne od nasazení', () => {
  assert.equal(trialOverdue(trial, at + 60 * 60_000), false);
  assert.equal(trialVerdict(trial, 'bbb', at + 60 * 60_000), 'start');
});

test('crash guard: výpadek kratší než 15 min nevrací, delší ano', () => {
  const started = { ...trial, starts: 1 };
  assert.equal(trialOverdue(started, at + 14 * 60_000), false);
  assert.equal(trialOverdue(started, at + 16 * 60_000), true);
  assert.equal(trialVerdict(started, 'bbb', at + 16 * 60_000), 'rollback');
});

test('crash guard: jiný HEAD znamená, že záznam neplatí', () => {
  assert.equal(trialVerdict({ ...trial, starts: 3 }, 'ccc', at + 40_000), 'stale');
  assert.equal(trialVerdict({ ...trial, starts: 3 }, null, at + 40_000), 'stale');
});

test('checkout agentů updater nepřevíjí', () => {
  const workdirs = ['/home/u/code/example', '/home/u/code/other'];
  assert.equal(agentCheckout('/home/u/code/example', workdirs), '/home/u/code/example');
  assert.equal(agentCheckout('/home/u/.coding-agent/app', workdirs), null);
});
