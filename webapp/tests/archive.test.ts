import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chainKey, openExchange, ownerTag, sealExchange } from '../src/lib/chain-archive';
import { ARCHIVE_CHAINS } from '../src/lib/archive-chains';
import { toHex } from '../src/lib/wattx-seal';

const root = crypto.getRandomValues(new Uint8Array(32)), other = crypto.getRandomValues(new Uint8Array(32));
const e = { v: 1 as const, chat: 'c1', model: 'qwen2.5:7b', ts: new Date().toISOString(), turns: [{ role: 'user' as const, content: 'hi 👻' }, { role: 'assistant' as const, content: 'boo' }] };

test('an exchange comes back from its 7 parts, for its owner only', async () => {
  const { ref, parts } = await sealExchange(root, e);
  assert.equal(parts.length, 7);
  assert.deepEqual(await openExchange(root, ref, parts), e);
  await assert.rejects(openExchange(other, ref, parts));
  await assert.rejects(openExchange(root, '0'.repeat(32), parts));
  await assert.rejects(openExchange(root, ref, [parts[1], parts[0], ...parts.slice(2)]));
  assert.notEqual(ownerTag(root), ownerTag(other));
});
test('every chain has its own key', () => {
  const keys = ARCHIVE_CHAINS.map(c => chainKey(root, c, 'a'.repeat(32)));
  assert.equal(new Set(keys.map(toHex)).size, 7);
  assert.ok(keys.every(k => k.length === 32));
});
