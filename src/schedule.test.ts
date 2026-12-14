import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Slots, poolOf } from './schedule';

test('pool podle fáze běhu', () => {
  assert.equal(poolOf('triage', undefined), 'analysis');
  assert.equal(poolOf('job', undefined), 'analysis');
  assert.equal(poolOf('todo', 'analysis'), 'development');
  assert.equal(poolOf('todo', 'report'), 'analysis');
  assert.equal(poolOf('commit', 'implementation'), 'development');
  assert.equal(poolOf('reply', 'analysis'), 'analysis');
  assert.equal(poolOf('reply', 'report'), 'analysis');
  assert.equal(poolOf('reply', 'implementation'), 'development');
  assert.equal(poolOf('resume', 'commit'), 'development');
  assert.equal(poolOf('resume', 'report'), 'analysis');
  assert.equal(poolOf('commit', undefined), 'development');
});

test('analýzy běží souběžně ve stejném repu až do limitu', () => {
  const slots = new Slots({ analysis: 3, development: 3 });
  slots.take('dev', 'development', '/a');
  for (const key of ['x', 'y', 'z']) {
    assert.ok(slots.canStart('analysis', '/a'));
    slots.take(key, 'analysis', '/a');
  }
  assert.equal(slots.canStart('analysis', '/b'), false);
  slots.release('y');
  assert.ok(slots.canStart('analysis', '/a'));
});

test('vývoj jeden na repo, víc repo souběžně až do limitu', () => {
  const slots = new Slots({ analysis: 3, development: 2 });
  slots.take('a1', 'development', '/a');
  assert.equal(slots.canStart('development', '/a'), false);
  assert.ok(slots.canStart('development', '/b'));
  slots.take('b1', 'development', '/b');
  assert.equal(slots.canStart('development', '/c'), false);
  assert.equal(slots.full(), false);
  slots.release('a1');
  assert.ok(slots.canStart('development', '/a'));
});

test('full až při vyčerpání obou poolů', () => {
  const slots = new Slots({ analysis: 1, development: 1 });
  slots.take('a', 'analysis', '/a');
  assert.equal(slots.full(), false);
  slots.take('d', 'development', '/a');
  assert.ok(slots.full());
});
