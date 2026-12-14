import assert from 'node:assert/strict';
import { test } from 'node:test';
import { activeSegments, segmentsMinutes } from './transcript';

const minute = 60_000;
const at = (m: number) => new Date(m * minute);

test('mezera nad limit rozdělí úseky a nepočítá se', () => {
  const segments = activeSegments([at(0), at(1), at(3), at(60), at(62)], 5 * minute);
  assert.equal(segments.length, 2);
  assert.equal(segmentsMinutes(segments), 5);
});

test('jediná zpráva dá minimálně minutu', () => {
  assert.equal(segmentsMinutes(activeSegments([at(0)], 5 * minute)), 1);
});
