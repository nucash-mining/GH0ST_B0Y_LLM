import { test } from 'node:test';
import assert from 'node:assert/strict';
import { answerSeconds, bestHost, type Candidate } from '../src/lib/host-score';

const host = (o: Partial<Candidate>): Candidate => ({ id: 'a', rttMs: 50, tokensPerSec: 50, queue: 0, slots: 1, gpuBusyPct: 0, energyRatio: 1, ...o });
const pick = (...h: Candidate[]) => bestHost(h, () => 0)!.id;

test('same hardware: the shortest ping wins', () => assert.equal(pick(host({ id: 'far', rttMs: 900 }), host({ id: 'near', rttMs: 20, tokensPerSec: 50 })), 'near'));
test('a much faster host beats a closer one', () => assert.equal(pick(host({ id: 'near', rttMs: 10, tokensPerSec: 10 }), host({ id: 'fast', rttMs: 200, tokensPerSec: 60 })), 'fast'));
test('a queue counts, unless the host has a free place', () => {
  assert.equal(pick(host({ id: 'busy', queue: 1 }), host({ id: 'idle', tokensPerSec: 40 })), 'idle');
  assert.equal(answerSeconds(host({ queue: 1, slots: 2 })), answerSeconds(host({})));
});
test('equal speed: less energy wins, but a claim of no energy only helps so much', () => {
  assert.equal(pick(host({ id: 'hungry', energyRatio: 2 }), host({ id: 'lean', energyRatio: 0.5 })), 'lean');
  assert.equal(pick(host({ id: 'liar', energyRatio: 0, tokensPerSec: 20 }), host({ id: 'real' })), 'real');
});
test("the owner's own GPU use slows a host", () => assert.equal(pick(host({ id: 'gaming', gpuBusyPct: 90 }), host({ id: 'idle', tokensPerSec: 30 })), 'idle'));
test('equal hosts take turns; no host gives null', () => {
  const two = [host({ id: 'x' }), host({ id: 'y' })];
  assert.deepEqual([bestHost(two, () => 0)!.id, bestHost(two, () => 0.99)!.id], ['x', 'y']);
  assert.equal(bestHost([]), null);
});
