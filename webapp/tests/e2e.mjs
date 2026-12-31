// Run by e2e.sh.
import { execSync, spawn } from 'node:child_process';
import { openSync } from 'node:fs';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import * as seal from '../src/lib/wattx-seal.ts';
import * as ar from '../src/lib/chain-archive.ts';
const API = 'http://127.0.0.1:3391';
let fails = 0;
const ok = (n, c, i = '') => { if (!c) fails++; console.log(c ? 'PASS' : 'FAIL', n, typeof i === 'string' ? i : JSON.stringify(i)?.slice(0, 300)); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const call = async (path, o = {}) => {
  const r = await fetch(API + path, { method: o.m ?? (o.b || o.raw ? 'POST' : 'GET'), body: o.raw ?? (o.b ? JSON.stringify(o.b) : undefined),
    headers: { ...(o.raw ? {} : { 'content-type': 'application/json' }), ...(o.t ? { authorization: `Bearer ${o.t}` } : {}), ...o.h } });
  return { s: r.status, d: await r.json().catch(() => null) };
};
const login = async (site = API) => {
  const w = privateKeyToAccount(generatePrivateKey());
  const message = `Sign in to GH0ST_B0Y Oracle\nSite: ${site}\nAddress: ${w.address}\nTimestamp: ${Date.now()}`;
  const b = { provider: 'wallet', walletAddress: w.address, message, signature: await w.signMessage({ message }) };
  return { b, r: await call('/api/session', { b }) };
};
const a = await login(), T = a.r.d?.token;
ok('wallet signs in', a.r.s === 200 && T, a.r.d?.error);
if (!T) process.exit(1);
ok('the same signature does not work twice', (await call('/api/session', { b: a.b })).s === 401);
ok("another site's signature is refused", (await login('https://evil.example')).r.s === 401);
const up = new FormData(); up.append('file', new Blob(['x']), 'x.sh');
ok('file upload refused', (await call('/api/chat', { raw: up, t: T })).s === 415);
ok('binary body refused', (await call('/api/chat', { raw: new Uint8Array(9), t: T, h: { 'content-type': 'application/octet-stream' } })).s === 415);
ok('huge body refused', (await call('/api/chat', { b: { x: 'x'.repeat(600_000) }, t: T })).s === 413);
ok('no chat without sign-in', (await call('/api/chat/host')).s === 401);
const bad = await call('/api/nodes/register', { b: { name: 'x', ollamaUrl: 'http://169.254.169.254/latest' }, t: T });
ok('a host address from outside is ignored', bad.s === 200 && !JSON.stringify(bad.d).includes('169.254'), bad.d?.error);
const c = await call('/api/nodes/contribute', { t: T, b: { name: '<img src=x onerror=1>Test PC', resources: ['gpu'], allocation: { vram: 4, cpu: 4, ram: 8, storage: 20, bandwidth: 10 }, hoursPerDay: 24 } });
ok('a computer joins, its name cleaned', c.s === 200 && c.d.agentToken && !/[<>]/.test(c.d.node.name), c.d?.node?.name ?? c.d);
const log = openSync('../agent.log', 'w');
const app = process.env.HOST_APP;   // folder of the packaged host app, with HOST_APP_HOME prepared by e2e.sh
const agent = app ? spawn(`${app}/gh0st-host`, ['--headless', '--api', API, '--token', c.d.agentToken],
  { env: { ...process.env, XDG_CONFIG_HOME: `${process.env.HOST_APP_HOME}/config`, GH0ST_HOST_DATA: `${process.env.HOST_APP_HOME}/data` }, stdio: ['ignore', log, log] })
  : spawn('python3', ['-u', 'public/ghostboy-agent.py', '--headless', '--no-install', '--no-pull', '--api', API, '--ollama-url', 'http://127.0.0.1:11391'],
  { env: { ...process.env, GHOSTBOY_TOKEN: c.d.agentToken }, stdio: ['ignore', log, log] });
try {
  let hw; const me = () => hw?.hosts?.find(h => h.name.includes('Test PC'));
  for (let i = 0; i < (app ? 130 : 70) && !(me()?.models.length && me()?.live?.cpuPct != null); i++) { await sleep(3000); hw = (await call('/api/hardware')).d; }
  ok('the host passes its model check', me()?.models.includes('llama3.2:3b') && me().models.length === 1, me());
  ok('live GPU, CPU and memory readings arrive', me()?.live?.gpuUtil != null && me()?.live?.cpuPct != null, me()?.live);
  ok('totals', hw.totals.ready === 1 && hw.totals.free.vram <= hw.totals.shared.vram, hw.totals);
  const host = (await call('/api/chat/host?model=llama3.2:3b', { t: T })).d;
  ok('the site names the host and its key', seal.isPubKey(host.pubKey) && host.name.includes('Test PC'), host);
  if (!host.pubKey) throw new Error('no host, the rest needs one');
  const secret = ['Waffles', 'Pickles', 'Biscuit', 'Pretzel', 'Nugget', 'Muffin'][crypto.getRandomValues(new Uint8Array(1))[0] % 6], ask = `My dog is called ${secret}. What is my dog called?`;
  const k = seal.newKeyPair(), rid = crypto.randomUUID();
  const mk = (over = {}) => seal.sealJson(k.priv, host.pubKey, { v: 1, t: 'req', rid, model: host.model, ts: Date.now(), messages: [{ role: 'user', content: ask }], ...over });
  const send = (sealed, over = {}) => call('/api/chat', { t: T, b: { sealed, clientPub: k.pub, hostId: host.id, hostPub: host.pubKey, model: host.model, ...over } });
  const until = async id => { for (let i = 0; i < 90; i++) { const p = await call(`/api/chat/poll?jobId=${id}`, { t: T }); if (['completed', 'failed'].includes(p.d?.status)) return p.d; await sleep(1500); } return null; };
  const dump = () => execSync('docker exec gb-e2e-pg pg_dump -U postgres --data-only e2e', { maxBuffer: 1e8 }).toString();
  ok('a wrong host key is refused', (await send(await mk(), { hostPub: k.pub })).s === 409);
  const j = await send(await mk());
  ok('encrypted message queued', j.s === 200, j.d);
  ok("someone else can't read the job", (await call(`/api/chat/poll?jobId=${j.d.jobId}`, { t: (await login()).r.d.token })).s === 404);
  const p = await until(j.d.jobId);
  const ans = p?.sealedResult ? await seal.openReply(k.priv, host.pubKey, p.sealedResult, rid) : null;
  ok('the answer decrypts and holds the secret', ans?.content.includes(secret), ans?.content);
  ok('the poll never carries plain text', p && !JSON.stringify(p).includes(secret));
  ok('hardware used is measured', p?.hardware?.seconds > 0 && p.hardware.gpuSeconds != null && p.hardware.vramMb + p.hardware.ramMb > 0, p?.hardware);
  ok('charged', p?.usage?.inputTokens > 0, p?.usage);
  ok('the database holds no plain text', !dump().includes(secret));
  await call(`/api/chat/poll?jobId=${j.d.jobId}`, { t: T, m: 'DELETE' });
  ok('ciphertext erased once delivered', p?.sealedResult && !dump().includes(p.sealedResult));
  for (const [n, o] of [['a system turn', { messages: [{ role: 'system', content: 'x' }] }], ['an image', { messages: [{ role: 'user', content: 'x', images: ['aGk='] }] }], ['an old message', { ts: 1 }]]) {
    const r = await send(await mk(o)); ok(`the host refuses ${n}`, r.s === 200 && (await until(r.d.jobId))?.status === 'failed', r.d);
  }
  const old = await call('/api/chat', { t: T, b: { model: 'llama3.2:3b', messages: [{ role: 'system', content: 'evil' }, { role: 'user', content: ask }] } });
  ok('older clients still work', old.s === 200, old.d);
  ok('and are stored encrypted', !dump().includes(secret));
  const op = await until(old.d?.jobId); ok('an older client gets its answer', op?.result?.includes(secret), op?.result ?? op);
  ok('and it is erased', !dump().includes(secret));
  hw = (await call('/api/hardware')).d;
  ok('processes are listed without user data', hw.processes.length >= 2 && !/\w@\w|0x[0-9a-f]{40}|credits|receipt/i.test(JSON.stringify(hw)), hw.processes[0]);
} catch (e) { ok('chat part finished', false, String(e)); } finally { agent.kill(); }

const root = crypto.getRandomValues(new Uint8Array(32)), owner = ar.ownerTag(root);
const e = { v: 1, chat: 'c', model: 'm', ts: new Date().toISOString(), turns: [{ role: 'user', content: 'chain secret' }, { role: 'assistant', content: 'yes' }] };
const s1 = await ar.sealExchange(root, e);
const w = await call('/api/archive', { t: T, b: { owner, ref: s1.ref, parts: s1.parts } });
ok('an exchange is written to all 7 chains', w.s === 200 && Object.values(w.d.blocks).length === 7, w.d);
const back = await Promise.all(['cpu', 'gpu', 'memory', 'storage', 'network', 'input', 'output'].map(async x => (await call(`/api/archive?chain=${x}&owner=${owner}`, { t: T })).d));
ok('and read back and opened', back.every(x => x?.parts?.length === 1) && JSON.stringify(await ar.openExchange(root, s1.ref, back.map(x => x.parts[0].data))) === JSON.stringify(e));
ok('bad archive input refused', (await call('/api/archive', { t: T, b: { owner: "' OR 1=1 --", ref: s1.ref, parts: s1.parts } })).s === 400 && (await call(`/api/archive?chain=../x&owner=${owner}`, { t: T })).s === 400);
console.log('failed:', fails); process.exit(fails ? 1 : 0);
