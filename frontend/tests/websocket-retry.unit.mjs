import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createReconnectCounter } from '../src/utilization/websocketRetry.js';

test('a connection that opens and is closed before any status counts toward the limit (#584)', () => {
  const counter = createReconnectCounter();
  const results = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    counter.opened();
    results.push(counter.closed(3));
  }
  assert.deepEqual(results, [false, false, true]);
});

test('a connection that never opens also counts toward the limit', () => {
  const counter = createReconnectCounter();
  assert.equal(counter.closed(2), false);
  assert.equal(counter.closed(2), true);
});

test('the first status after opening resets the count and returns the count before the reset', () => {
  const counter = createReconnectCounter();
  counter.closed(7);
  counter.closed(7);
  counter.opened();
  assert.equal(counter.received(), 2);
  // 同じ接続での2回目以降の受信は回数に関わらない。
  assert.equal(counter.received(), null);
  assert.equal(counter.closed(1), true);
});

test('a status received without an opened connection does not reset the count', () => {
  const counter = createReconnectCounter();
  counter.closed(3);
  assert.equal(counter.received(), null);
  assert.equal(counter.closed(2), true);
});

test('reset starts counting again and forgets an opened connection', () => {
  const counter = createReconnectCounter();
  counter.closed(5);
  counter.opened();
  counter.reset();
  assert.equal(counter.received(), null);
  assert.equal(counter.closed(1), true);
});
