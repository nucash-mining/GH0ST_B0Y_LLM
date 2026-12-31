import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PLANS, planAdds, planCovers, planIsHostSafe } from '../src/lib/billing';
import { LADDER } from '../src/lib/model-ladder';

test('plans run from the smallest models to the biggest and list each model once', () => {
  assert.deepEqual(PLANS.flatMap(p => planAdds(p)).map(m => m.id), LADDER.map(m => m.id));
  assert.equal(planAdds(PLANS[0])[0].id, LADDER[0].id);
  assert.equal(planAdds(PLANS[2]).at(-1)!.id, LADDER.at(-1)!.id);
});
test('a plan pays only for its models', () => {
  const covers = (m: string) => PLANS.map(p => planCovers(p.id, m));
  assert.deepEqual(covers('llama3.2:3b'), [true, true, true]);
  assert.deepEqual(covers('qwen2.5:7b'), [false, true, true]);
  assert.deepEqual(covers('qwen2.5:32b'), [false, false, true]);
  assert.deepEqual(covers('mistral:123b'), [false, false, true]);
  assert.equal(planCovers('unknown', 'llama3.2:3b'), false);
});
test('every plan can pay its hosts in full', () => assert.ok(PLANS.every(planIsHostSafe)));
