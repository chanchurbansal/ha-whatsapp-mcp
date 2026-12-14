import assert from 'node:assert/strict';
import test from 'node:test';
import { logFailure } from '../src/diagnostics.mjs';

test('logs preserve useful codes and references without identifiers or credentials', () => {
  let line;
  const error = new Error('123456789@c.us 9988776655@lid https://example.test/private Bearer private123456789value',
    { cause: Object.assign(new Error('access_token=private-token'), { code: 'EAI_AGAIN' }) });
  logFailure({ error: value => { line = value; } }, 'lookup', error,
    { requestId: 'ref', path: '/api/webhook/private' });
  const record = JSON.parse(line);
  assert.equal(record.route, 'webhook');
  assert.equal(record.request_id, 'ref');
  assert.equal(record.code, 'EAI_AGAIN');
  assert.equal(record.retryable, true);
  assert.ok(Date.parse(record.timestamp));
  assert.doesNotMatch(line, /private|123456789|9988776655|example\.test/);
});
