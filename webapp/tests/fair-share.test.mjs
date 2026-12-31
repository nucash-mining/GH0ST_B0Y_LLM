import test from 'node:test';
import assert from 'node:assert/strict';
import { shareSeconds, windowUse, WINDOW_MS, USABLE } from '../src/lib/fair-share.ts';
const cap = n => n * WINDOW_MS / 1000 * USABLE;
test('shares never add up to more than the hosts online can answer', () => {
  for (const slots of [1, 3, 20]) for (const paid of [0, 1, 7]) for (const free of [0, 1, 50]) {
    const sum = paid * shareSeconds({ slots, paid, free, isPaid: true }) + free * shareSeconds({ slots, paid, free, isPaid: false });
    assert.ok(sum <= cap(slots) + 1e-6);
    if (paid + free) assert.ok(Math.abs(sum - cap(slots)) < 1e-6);
  }
});
test('more hosts raise the limit, more users lower it, free users cannot crowd out plans', () => {
  const s = (slots, paid, free) => shareSeconds({ slots, paid, free, isPaid: true });
  assert.ok(s(2, 1, 0) > s(1, 1, 0) && s(1, 2, 0) < s(1, 1, 0));
  assert.equal(s(1, 1, 1), s(1, 1, 5000));
});
test('window: old use expires and the reset time is right', () => {
  const now = 1e12, spans = [{ end: now - WINDOW_MS - 1, seconds: 999 }, { end: now - 3600e3, seconds: 60 }, { end: now - 60e3, seconds: 60 }];
  assert.deepEqual(windowUse(spans, 200, now), { used: 120, resetAt: null });
  assert.deepEqual(windowUse(spans, 100, now), { used: 120, resetAt: now - 3600e3 + WINDOW_MS });
  assert.equal(windowUse([], 0.001, now).resetAt, null);
});
