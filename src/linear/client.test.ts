import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { AppToken } from './auth';
import { Linear, LinearApiError } from './client';

function respond(status: number, body: unknown) {
  mock.method(AppToken.prototype, 'get', async () => 'token');
  mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(body), { status }));
}

test.afterEach(() => mock.restoreAll());

test('findIssue: ENTITY_NOT_FOUND a prázdné issue jsou null', async () => {
  respond(200, { data: null, errors: [{ message: 'Entity not found: Issue', extensions: { code: 'ENTITY_NOT_FOUND' } }] });
  assert.equal(await new Linear().findIssue('WEB-404'), null);

  respond(200, { data: { issue: null } });
  assert.equal(await new Linear().findIssue('WEB-404'), null);
});

test('findIssue: jiná chyba Linearu se vyhodí', async () => {
  respond(400, { errors: [{ message: 'Argument Validation Error', extensions: { code: 'INVALID_INPUT' } }] });
  await assert.rejects(new Linear().findIssue('web 7'), LinearApiError);
});
