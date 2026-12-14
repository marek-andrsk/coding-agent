import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Comment, Issue } from './linear/client';
import { assignmentFor, agentStates, unreadComments, type Identity } from './workflow';

const identity: Identity = { agentId: 'agent', humanId: 'human', since: '2026-09-29T10:00:00.000Z' };

const dev = agentStates({
  triage: 'Triage …',
  planning: 'Plánování',
  needsHuman: 'Potřebuje člověka',
  todo: 'Pracuj …',
  implementing: 'Implementace',
  needsTesting: 'Kontrola člověkem',
  commitPush: 'Commit & push …',
  done: 'Done',
});

const human = { assigneeId: 'human', delegateId: null };
const agent = { assigneeId: 'human', delegateId: 'agent' };

test('ticket zůstává na člověku, v pracovních stavech je delegovaný na agenta', () => {
  for (const state of ['Plánování', 'Implementace', 'Commit & push …']) assert.deepEqual(assignmentFor(state, dev, identity), agent);
  for (const state of ['Triage …', 'Potřebuje člověka', 'Pracuj …', 'Kontrola člověkem', 'Done']) {
    assert.deepEqual(assignmentFor(state, dev, identity), human);
  }
});

test('bez pracovních stavů agent delegovaný není', () => {
  assert.deepEqual(assignmentFor('Plánování', [], identity), human);
});

const comment = (id: string, createdAt: string, authorId: string | null, body = 'text'): Comment => ({ id, body, createdAt, author: authorId ?? '?', authorId });
const issueWith = (comments: Comment[]) => ({ comments }) as Issue;

test('vlastní komentáře agenta se za odpověď nepočítají, lidské ano', () => {
  const issue = issueWith([
    comment('a', '2026-09-29T11:00:00.000Z', 'agent'),
    comment('m', '2026-09-29T11:05:00.000Z', 'human'),
    comment('b', '2026-09-29T11:10:00.000Z', 'agent'),
  ]);
  assert.deepEqual(unreadComments(issue, '2026-09-29T10:30:00.000Z', identity).map((c) => c.id), ['m']);
});

test('po zpracování už nic nepřečteného nezůstane, i když agent pak komentuje', () => {
  const issue = issueWith([comment('m', '2026-09-29T11:05:00.000Z', 'human'), comment('b', '2026-09-29T11:30:00.000Z', 'agent')]);
  assert.deepEqual(unreadComments(issue, '2026-09-29T11:05:00.000Z', identity), []);
});

test('komentáře před přechodem na app usera se ignorují', () => {
  const issue = issueWith([comment('old', '2026-09-29T09:00:00.000Z', 'human'), comment('new', '2026-09-29T10:01:00.000Z', 'human')]);
  assert.deepEqual(unreadComments(issue, '', identity).map((c) => c.id), ['new']);
});

test('komentář agenta se nepočítá ani bez textu, komentář bez autora ano', () => {
  const issue = issueWith([comment('a', '2026-09-29T11:00:00.000Z', 'agent', ''), comment('x', '2026-09-29T11:01:00.000Z', null)]);
  assert.deepEqual(unreadComments(issue, '2026-09-29T10:30:00.000Z', identity).map((c) => c.id), ['x']);
});
