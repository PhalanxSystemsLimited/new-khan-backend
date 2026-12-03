// Which database failures become which answer (src/utils/dbErrors.js, used by the error handler):
// connection failures -> 503 RETRY "try again"; no answer in time -> 503 NO_ANSWER "check first"; anything else
// is left to the normal handling.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isConnectionError, isNoAnswerError } from '../src/utils/dbErrors.js';

test('no answer in time (pg query_timeout) is its own case, not a plain connection failure', () => {
  const e = new Error('Query read timeout');
  assert.equal(isNoAnswerError(e), true);
  assert.equal(isConnectionError(e), false);
  // Wrapped by another error (pg-pool / a caller) it is still found.
  assert.equal(isNoAnswerError(new Error('outer', { cause: e })), true);
});

test('connection failures stay "try again"', () => {
  for (const m of [
    'Connection terminated due to connection timeout',
    'Connection terminated unexpectedly',
    'timeout exceeded when trying to connect',
    '(EMAXCONNSESSION) max clients reached in session mode',
  ]) {
    assert.equal(isConnectionError(new Error(m)), true, m);
    assert.equal(isNoAnswerError(new Error(m)), false, m);
  }
  assert.equal(isConnectionError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })), true);
  assert.equal(isConnectionError(Object.assign(new Error('x'), { code: '08006' })), true);
});

test('ordinary errors are neither', () => {
  for (const e of [new Error('boom'), Object.assign(new Error('duplicate key'), { code: '23505' }), Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }), null, 'text']) {
    assert.equal(isNoAnswerError(e), false);
    assert.equal(isConnectionError(e), false);
  }
});
