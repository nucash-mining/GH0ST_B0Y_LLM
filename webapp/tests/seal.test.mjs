/**
 * Encrypted chat across the three programs that speak it: this site (TypeScript), the host app (Go)
 * and the agent (Python). Also the 7-chain archive. Run: npm run test:seal
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import * as seal from '../src/lib/wattx-seal.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const TEXT = 'Grüße 👻 <script>alert(1)</script>\n"quoted" \u2028 end';

async function converse(cmd, args, opts) {
  const p = spawn(cmd, args, { ...opts, stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: p.stdout })[Symbol.asyncIterator]();
  const next = async tag => { for (;;) { const { value, done } = await lines.next(); if (done) throw new Error(`no ${tag}`); if (value.startsWith(`${tag} `)) return value.slice(tag.length + 1); } };
  const hostPub = await next('PUB');
  assert.ok(seal.isPubKey(hostPub));
  const me = seal.newKeyPair(), rid = crypto.randomUUID();
  const sealed = await seal.sealJson(me.priv, hostPub, { v: 1, t: 'req', rid, model: 'm:1', ts: Date.now(), messages: [{ role: 'user', content: TEXT }], memory: 'notes' });
  p.stdin.end(JSON.stringify({ id: 'x', model: 'm:1', sealed, clientPub: me.pub }) + '\n');
  const answer = await next('REPLY');
  assert.equal((await seal.openReply(me.priv, hostPub, answer, rid)).content, `echo: ${TEXT}`);
  await assert.rejects(seal.openReply(me.priv, hostPub, answer, crypto.randomUUID()), /does not belong/);
  await assert.rejects(seal.openReply(me.priv, hostPub, sealed, rid), /does not belong/);   // a request is not an answer
}

test('host app (Go) reads and answers', () => converse('sh', ['-c', 't=$(mktemp) && trap "rm -f $t" EXIT && go test -c -o "$t" . && "$t" -test.run "^TestInterop$"'],
  { cwd: `${root}/../host-app`, env: { ...process.env, SEAL_INTEROP: '1' } }));

// Several rounds: the Python side has to find the right one of two keys.
for (let i = 0; i < 4; i++) {
  test(`agent (Python) reads and answers, ${i}`, () => converse(process.env.PYTHON ?? 'python3', ['-c', `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("agent", "public/ghostboy-agent.py"); a = importlib.util.module_from_spec(spec); spec.loader.exec_module(a)
a.get_loaded_models = lambda: ["m:1"]
print("PUB " + a.MSG_PUB, flush=True)
job = json.loads(sys.stdin.readline())
messages, options, reply = a.read_job(job)
assert messages[0]["role"] == "system" and messages[0]["content"].endswith("notes")
print("REPLY " + reply("echo: " + messages[-1]["content"])["sealedResult"], flush=True)
def refused(**change):
    try: a.read_job({**job, **change}); raise SystemExit(f"accepted {change}")
    except a.Refused: pass
refused(model="other"); refused(clientPub="02" + "f" * 64); refused(clientPub=None); refused(sealed=job["sealed"][:-8] + "AAAAAAA="); refused(sealed="x")
plain = lambda m: refused(sealed=None, messages=m)
plain([{"role": "system", "content": "x"}]); plain([{"role": "user", "content": "x", "images": ["aGk="]}]); plain([{"role": "user", "content": {"a": 1}}]); plain([]); plain("x")
assert a.job_options({"num_ctx": 9, "num_gpu": 9, "num_predict": 10**9}) == {"num_predict": 4096}
`], { cwd: root }));
}

test('requests that carry anything but plain text are refused', () => {
  const ok = [{ role: 'user', content: 'x' }];
  assert.deepEqual(seal.cleanTurns(ok), ok);
  for (const bad of [null, 'x', [], [{ role: 'system', content: 'x' }], [{ role: 'user', content: 'x', images: ['aGk='] }], [{ role: 'tool', content: 'x' }],
    [{ role: 'user', content: ['x'] }], [null], Array(201).fill(ok[0]), [{ role: 'user', content: 'x'.repeat(160_001) }]]) assert.equal(seal.cleanTurns(bad), null);
});
