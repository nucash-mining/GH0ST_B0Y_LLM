// Several simulated hosts at different distances, against the running stack (e2e.sh with TEST=routing).
import { execSync } from 'node:child_process';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import * as seal from '../src/lib/wattx-seal.ts';
const API = 'http://127.0.0.1:3391';
const { askNetwork } = await import('../src/lib/chat-client.ts');
let fails = 0;
const ok = (n, c, i = '') => { if (!c) fails++; console.log(c ? 'PASS' : 'FAIL', n, typeof i === 'string' ? i : JSON.stringify(i)); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sql = q => execSync('docker exec -i gb-e2e-pg psql -U postgres -d e2e -qtA', { input: q }).toString().trim();
const call = async (path, t, b, signal) => {
  const r = await fetch(API + path, { method: b ? 'POST' : 'GET', signal, body: b && JSON.stringify(b), headers: { 'content-type': 'application/json', authorization: `Bearer ${t}` } });
  return { s: r.status, d: await r.json().catch(() => null) };
};
const login = async () => {
  const w = privateKeyToAccount(generatePrivateKey());
  const message = `Sign in to GH0ST_B0Y Oracle\nSite: ${API}\nAddress: ${w.address}\nTimestamp: ${Date.now()}`;
  return (await call('/api/session', '', { provider: 'wallet', walletAddress: w.address, message, signature: await w.signMessage({ message }) })).d.token;
};

async function makeHost(owner, name, models, pingMs) {
  const c = (await call('/api/nodes/contribute', owner, { name, resources: ['gpu'], allocation: { vram: 8, cpu: 4, ram: 8, storage: 20, bandwidth: 50 }, hoursPerDay: 24 })).d;
  const h = { name, id: c.node.id, token: c.agentToken, key: seal.newKeyPair(), mode: 'answer', got: [], stop: new AbortController(), busyMs: 0 };
  for (const m of models) sql(`insert into "NodeModelVerification"(id,"nodeId",model,status,score,"checkedAt") values (gen_random_uuid(),'${h.id}','${m}','verified',1,now() at time zone 'utc')`);
  return { h, models, pingMs };
}
async function start({ h, models, pingMs }) {
  const { name } = h;
  const beat = await call('/api/nodes/heartbeat', h.token, { models, msgPubKey: h.key.pub, gpuModel: 'Test', vramGb: 8, ramGb: 16, storageGb: 100, agentVersion: '1.7', chats: 1 });
  if (beat.s !== 200) throw new Error(JSON.stringify(beat));
  if (pingMs != null) for (let i = 0; i < 3; i++) {
    const { d } = await call('/api/nodes/live', h.token, { gpuUtil: 0 });
    await sleep(pingMs);
    await call('/api/nodes/live', h.token, { pong: d.ping });
  }
  h.answer = async job => {
    const req = await seal.openRequest(h.key.priv, job.clientPub, job.sealed, job.model);
    const sealedResult = await seal.sealJson(h.key.priv, job.clientPub, { v: 1, t: 'res', rid: req.rid, model: job.model, content: `${name}: ${req.messages.at(-1).content}` });
    return call(`/api/nodes/jobs/${job.id}`, h.token, { sealedResult, usage: { seconds: 1, outputTokens: 5 } });
  };
  h.next = () => call('/api/nodes/jobs?wait=20', h.token, null, h.stop.signal).then(r => r.d?.job ?? null);
  h.loop = (async () => {
    while (!h.stop.signal.aborted && h.mode !== 'silent') {
      const job = await h.next().catch(() => null);
      if (!job) continue;
      h.got.push({ job, at: Date.now() });
      if (h.mode === 'fail') await call(`/api/nodes/jobs/${job.id}`, h.token, { failed: true });
      else if (h.mode === 'vanish') return;
      else { await sleep(h.busyMs); await h.answer(job); }
    }
  })();
  return h;
}

const owner = await login(), user = await login();
globalThis.localStorage = { getItem: () => user };
const M = 'llama3.2:3b';
// All approved before the server first looks: it remembers the list for a while.
const made = [await makeHost(owner, 'Far', [M, 'qwen2.5:0.5b'], 900), await makeHost(owner, 'Near', [M], 5), await makeHost(owner, 'Gone', ['llama3.2:1b'], null)];
const [far, near, gone] = await Promise.all(made.map(start));
const all = [near, far, gone];
const ask = (text, model = M) => {
  const moves = [];
  return askNetwork({ messages: [{ role: 'user', content: text }], model, own: false, private: false, signal: AbortSignal.timeout(60_000), onHost: (h, from) => moves.push([h.name, from]) }).then(a => ({ ...a, moves }));
};
try {
  const hw = (await call('/api/hardware', user)).d.hosts, ping = n => hw.find(h => h.name === n).pingMs;
  ok('the oracle measures each ping', ping('Near') < 200 && ping('Far') >= 900 && ping('Gone') === null, { near: ping('Near'), far: ping('Far') });
  ok('a ping code works once', (await call('/api/nodes/live', near.token, { pong: 'x' })).d.ok === false);

  const picks = [];
  for (let i = 0; i < 6; i++) picks.push((await call(`/api/chat/host?model=${M}`, user)).d.name);
  ok('equal hardware: the closest host is picked', hw.filter(h => h.models.includes(M)).length === 2 && picks.every(p => p === 'Near'), picks);

  const t0 = Date.now(), a = await ask('hello');
  ok('it answers, encrypted end to end', a.content === 'Near: hello', a.content);
  ok('the host gets a message at once', near.got.at(-1).at - t0 < 700, `${near.got.at(-1).at - t0} ms after it was sent`);

  near.busyMs = far.busyMs = 1500;
  const one = ask('one'); await sleep(400);
  const two = ask('two');
  const pair = await Promise.all([one, two]);
  ok('two messages at once run on two computers', new Set(pair.map(p => p.host.name)).size === 2, pair.map(p => p.content));
  near.busyMs = far.busyMs = 0;

  near.mode = 'fail';
  const b = await ask('after a failure');
  ok('a host fails: the next one answers', b.content === 'Far: after a failure' && b.moves[1]?.[1] === 'Near', b.moves);
  near.mode = 'answer';

  gone.mode = 'vanish';
  const c = ask('after a dropout', 'llama3.2:1b');
  while (!gone.got.length) await sleep(100);
  sql(`update "Node" set "lastHeartbeat" = (now() at time zone 'utc') - interval '2 minutes' where id = '${gone.id}'`);
  const d = await c;
  ok('a host goes silent: another one takes over', d.content === 'Far: after a dropout' && d.moves[1]?.[1] === 'Gone', d.moves);
  ok('a late answer from the silent host is refused', (await gone.answer(gone.got[0].job)).s === 409);

  sql(`update "Node" set "lastHeartbeat" = now() at time zone 'utc' where id = '${gone.id}'`);
  const e = ask('lost on the way', 'llama3.2:1b');
  const first = await gone.next(), again = await gone.next();   // asking again with nothing running: the first reply never arrived
  ok('a job lost on the way is handed out again', first?.id === again?.id);
  await gone.answer(again);
  ok('and answered once', (await e).content === 'Gone: lost on the way');
} catch (err) { ok('no error', false, String(err.stack)); }
for (const h of all) h.stop.abort();
console.log('failed:', fails);
process.exit(fails ? 1 : 0);
