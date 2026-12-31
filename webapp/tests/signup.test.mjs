import test from 'node:test';
import assert from 'node:assert/strict';
import { connectionOf, connectionKey, signupsLeft, STARTING_CREDITS, DAY_MS } from '../src/lib/signup-rules.ts';
test('one IPv6 customer counts as one connection, however the address is written', () => {
  const a = connectionOf('2001:db8:1:ab01::1');
  assert.equal(a, '2001:0db8:0001:ab00/56');
  assert.equal(connectionOf('2001:0DB8:0001:abff:9:8:7:6'), a);
  assert.notEqual(connectionOf('2001:db8:1:ac01::1'), a);
  assert.equal(connectionOf('2001:db8::1'), '2001:0db8:0000:0000/56');
  assert.equal(connectionOf('::ffff:203.0.113.7'), '203.0.113.7');
  assert.notEqual(connectionOf('203.0.113.8'), connectionOf('203.0.113.7'));
});
test('the stored key does not show the address', () => {
  assert.match(connectionKey('203.0.113.7', 's'), /^signup:[0-9a-f]{32}$/);
  assert.notEqual(connectionKey('203.0.113.7', 's'), connectionKey('203.0.113.7', 't'));
});
test('the limit opens again when the oldest signup is a day old', () => {
  const now = 1e12, h = 3600e3;
  assert.equal(signupsLeft([now - 2 * h, now - h], now, 3).retryAt, null);
  assert.equal(signupsLeft([now - h, now - 3 * h, now - 2 * h], now, 3).retryAt, now - 3 * h + DAY_MS);
  assert.deepEqual(signupsLeft([now - DAY_MS, now - h], now, 2), { recent: [now - h], retryAt: null });
  assert.ok(signupsLeft([], now, 0).retryAt > now);
  assert.equal(STARTING_CREDITS, 1000);
});
