/**
 * sealed-jobs.ts — routing, relaying and wiping of encrypted chat jobs.
 *
 * The oracle holds only ciphertext for a chat, and only until it is delivered. A finished job
 * keeps its model, token counts and hardware use, never its text.
 */
import { createHmac } from 'node:crypto';
import { prisma } from './prisma';
import { fallbacksFor, getLiveNodes } from './compute-mesh';
import { computersOf } from './operator';
import { nodeAllocation } from './market';
import { allocationCanRun, fitOn, fitsFor, LADDER_BY_ID } from './model-ladder';
import { bestHost } from './host-score';
import { hostSpeeds, pingOf } from './host-speed';
import { liveSample, type JobUsage } from './live-hardware';
import { slotsOf } from './host-slots';
import { billableOutputTokens } from './billing';
import { chargeUsage } from './charge';
import { listModels, runLocalChat } from './ollama';
import { shared } from './guard';
import { keyPairFrom, newKeyPair, openRequest, sealJson, SEAL_OVERHEAD, type JobOptions, type KeyPair, type SealedRequest } from './wattx-seal';

export const ORACLE_HOST = 'oracle';
export const MAX_SEALED_B64 = 400_000;
export const MAX_REPLY_B64 = 200_000;
const ONLINE_MS = 5 * 60_000;
const MAX_WAITING_PER_HOST = 4;   // on top of the chats it is answering
const KEEP_RESULT_MS = 10 * 60_000;
const PENDING_MS = 5 * 60_000;
const RUNNING_MS = 11 * 60_000;

const UNMEASURED = 0.5;             // an estimate from hardware is rosier than what a host delivers
const SILENT_MS = 90_000;

export type Host = { id: string; name: string; pubKey: string; model: string };
const oracleKey = (): KeyPair => shared('oracleKey', newKeyPair);

const WIPED = { messages: [], sealed: null, sealedResult: null, result: null, clientPub: null };

/**
 * Which host runs this message: of those that passed their model check and have a key, the one expected to
 * answer first by ping, queue and speed, leaning towards less energy (lib/host-score.ts). Every message is
 * placed anew, so one chat can use several computers. `avoid`: hosts that just failed this message.
 */
export async function pickHost(model: string, ownerEmail: string | null, avoid: string[] = []): Promise<Host | { error: string; status: number }> {
  if (ownerEmail !== null) return pickOwnHost(model, ownerEmail);
  const waiting = await prisma.inferenceJob.groupBy({
    by: ['targetNodeId'], where: { status: { in: ['pending', 'processing'] }, audit: false }, _count: true,
  });
  const queue = new Map(waiting.map(w => [w.targetNodeId, w._count]));
  const speeds = await hostSpeeds();
  let full = false;
  for (const m of [model, ...fallbacksFor(model)]) {
    const all = (await getLiveNodes(m)).filter(n => n.msgPubKey && !avoid.includes(n.id));
    const nodes = all.filter(n => (queue.get(n.id) ?? 0) < slotsOf(n.id) + MAX_WAITING_PER_HOST);
    if (all.length && !nodes.length) full = true;
    if (!nodes.length) continue;
    const best = bestHost(nodes.map(n => {
      const seen = speeds.get(`${n.id}|${m}`), q = queue.get(n.id) ?? 0, a = n.shares;
      const guess = LADDER_BY_ID[m] ? fitOn(LADDER_BY_ID[m], { vramGb: a.vram, ramGb: a.ram, threads: a.cpu })?.tokensPerSec : undefined;
      return {
        ...n, rttMs: pingOf(n.id), tokensPerSec: seen?.tokensPerSec ?? (guess ?? 20) * UNMEASURED, energyRatio: seen?.energyRatio ?? null,
        queue: q, slots: slotsOf(n.id), gpuBusyPct: q ? null : liveSample(n.id)?.gpuUtil ?? null,
      };
    }))!;
    return { id: best.id, name: best.name, pubKey: best.msgPubKey!, model: m };
  }
  // No host can take it: the oracle's own machine, on its own loopback Ollama.
  const local = await listModels();
  const m = [model, ...fallbacksFor(model)].find(x => local.includes(x));
  if (m && !full && !avoid.includes(ORACLE_HOST) && (queue.get(ORACLE_HOST) ?? 0) < 1 + MAX_WAITING_PER_HOST) return { id: ORACLE_HOST, name: 'oracle', pubKey: oracleKey().pub, model: m };
  return full ? { error: 'Every host is busy. Try again in a minute.', status: 503 } : { error: 'No host that can run this model is online.', status: 503 };
}

async function pickOwnHost(model: string, ownerEmail: string): Promise<Host | { error: string; status: number }> {
  const mine = await computersOf(ownerEmail);
  if (!mine.length) return { error: 'This account has no registered computer', status: 409 };
  const online = mine.filter(n => n.lastHeartbeat && Date.now() - n.lastHeartbeat.getTime() < ONLINE_MS);
  if (!online.length) return { error: 'Your computer is offline', status: 409 };
  const own = online.find(n => n.msgPubKey && n.modelsLoaded.includes(model)) ?? online.find(n => n.msgPubKey);
  if (!own) return { error: 'Update the host app on your computer to use encrypted chat', status: 409 };
  let m = model;
  if (!own.modelsLoaded.includes(m)) {
    const a = nodeAllocation(own);
    const best = fitsFor({ vramGb: a.vram, ramGb: a.ram, threads: a.cpu }).map(f => f.model.id).find(id => own.modelsLoaded.includes(id))
      ?? own.modelsLoaded.find(x => allocationCanRun(a, x));
    if (!best) return { error: 'Your computer has no model it can run', status: 409 };
    m = best;
  }
  return { id: own.id, name: own.name, pubKey: own.msgPubKey!, model: m };
}

/** The key a sealed request must be addressed to right now, or null if the host is gone. */
export async function hostKey(hostId: string): Promise<string | null> {
  if (hostId === ORACLE_HOST) return oracleKey().pub;
  const n = await prisma.node.findUnique({ where: { id: hostId }, select: { msgPubKey: true, lastHeartbeat: true } });
  return n?.lastHeartbeat && Date.now() - n.lastHeartbeat.getTime() < ONLINE_MS ? n.msgPubKey : null;
}

const b64Bytes = (s: string) => Math.floor(s.length * 3 / 4);
/** The oracle can't read a chat, so input is counted from the size of the ciphertext. */
export const inputTokensOf = (sealed: string) => Math.max(1, Math.ceil((b64Bytes(sealed) - SEAL_OVERHEAD) / 4));

/** Key the oracle seals with when the plaintext is its own (model checks) or came from an older client. */
export const relayKey = (jobId: string): KeyPair =>
  keyPairFrom(createHmac('sha256', process.env.NEXTAUTH_SECRET ?? '').update(`relay:${jobId}`).digest());
export async function sealFor(jobId: string, hostPub: string, req: Pick<SealedRequest, 'model' | 'messages' | 'memory' | 'options'>) {
  const k = relayKey(jobId);
  return { clientPub: k.pub, sealed: await sealJson(k.priv, hostPub, { v: 1, t: 'req', rid: jobId, ts: Date.now(), ...req }) };
}

type FinishJob = { id: string; userId: string; model: string; private: boolean; audit: boolean; sealed: string | null };
/** Charge for one finished chat. A host reports its counts; it can only lower the bill, never raise it. */
export async function finishSealed(job: FinishJob, nodeId: string | null, sealedResult: string, elapsedMs: number, counted: { prompt?: number; output?: number }, usage?: JobUsage) {
  const least = (limit: number, n?: number) => (n && n > 0 ? Math.min(limit, Math.ceil(n)) : limit);
  const inputTokens = least(inputTokensOf(job.sealed ?? ''), counted.prompt);
  const text = 'x'.repeat(Math.max(0, b64Bytes(sealedResult) - SEAL_OVERHEAD));
  const outputTokens = least(billableOutputTokens(text, elapsedMs), counted.output);
  const charge = job.audit ? null
    : await chargeUsage({ userId: job.userId, model: job.model, inputTokens, outputTokens, nodeId, private: job.private, jobId: job.id, via: 'queue', usage });
  return { tokensUsed: inputTokens + outputTokens, charge };
}

/** Runs one job on the oracle's own loopback Ollama, the same way a host does. */
export function runOnOracle(jobId: string): void {
  const chain = shared('oracleQueue', () => ({ tail: Promise.resolve() }));
  chain.tail = chain.tail.then(async () => {
    const claimed = await prisma.inferenceJob.updateMany({ where: { id: jobId, status: 'pending' }, data: { status: 'processing', claimedAt: new Date() } });
    if (!claimed.count) return;
    const job = await prisma.inferenceJob.findUniqueOrThrow({ where: { id: jobId } });
    try {
      const key = oracleKey();
      const started = Date.now();
      const req = await openRequest(key.priv, job.clientPub!, job.sealed!, job.model);
      const run = await runLocalChat(job.model, withMemory(req), cleanOptions(req.options));
      const sealedResult = await sealJson(key.priv, job.clientPub!, { v: 1, t: 'res', rid: req.rid, model: job.model, content: run.content });
      const { tokensUsed, charge } = await finishSealed(job, null, sealedResult, Date.now() - started, { prompt: run.promptTokens, output: run.outputTokens });
      await complete(jobId, sealedResult, tokensUsed, charge ? { credits: charge.credits, costUsd: charge.costUsd, inputTokens: charge.inputTokens, outputTokens: charge.outputTokens, paidBy: charge.paidBy } : null);
    } catch (err) {
      console.error('[chat] oracle job failed:', (err as Error).message);
      await prisma.inferenceJob.update({ where: { id: jobId }, data: { ...WIPED, status: 'failed', completedAt: new Date() } });
    }
  }).catch(err => console.error('[chat] oracle queue:', (err as Error).message));
}

export type Receipt = { credits: number; costUsd: number; inputTokens: number; outputTokens: number; paidBy: string } | null;
export async function complete(id: string, sealedResult: string, tokensUsed: number, receipt: Receipt, usage?: object): Promise<void> {
  await prisma.inferenceJob.update({
    where: { id },
    data: { status: 'completed', sealed: null, messages: [], sealedResult, tokensUsed, completedAt: new Date(), usage: { ...usage, ...(receipt ? { receipt } : {}) } },
  });
}

export const withMemory = (r: SealedRequest) => [
  ...(r.memory?.trim() ? [{ role: 'system' as const, content: `GH0ST.MD — the user's persistent instructions and memory:\n\n${r.memory.trim()}` }] : []),
  ...r.messages,
];
export function cleanOptions(o: JobOptions | undefined): JobOptions {
  const out: JobOptions = {};
  for (const k of ['temperature', 'seed', 'top_k', 'top_p', 'num_predict'] as const) {
    const v = o?.[k];
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  }
  out.num_predict = Math.max(1, Math.min(out.num_predict ?? 4096, 4096));
  return out;
}

/** No sign of life from the host that has this job: another one can take the message. */
export async function hostSilent(hostId: string | null): Promise<boolean> {
  if (!hostId || hostId === ORACLE_HOST || liveSample(hostId)) return false;
  const n = await prisma.node.findUnique({ where: { id: hostId }, select: { lastHeartbeat: true } });
  return !n?.lastHeartbeat || Date.now() - n.lastHeartbeat.getTime() > SILENT_MS;
}

/** A host that asks for work with nothing running never got the jobs marked as running there: hand them out again. */
export const returnLostJobs = (nodeId: string) => prisma.inferenceJob.updateMany({
  where: { nodeId, status: 'processing' }, data: { status: 'pending', nodeId: null, claimedAt: null },
});

export async function wipeJob(id: string, userId: string): Promise<boolean> {
  const where = { id, userId, audit: false };
  const cancelled = await prisma.inferenceJob.updateMany({ where: { ...where, status: 'pending' }, data: { ...WIPED, status: 'failed', completedAt: new Date() } });
  if (cancelled.count) return true;
  const running = await prisma.inferenceJob.findFirst({ where: { ...where, status: 'processing' }, select: { nodeId: true } });
  if (running && await hostSilent(running.nodeId)) {
    return (await prisma.inferenceJob.updateMany({ where: { ...where, status: 'processing' }, data: { ...WIPED, status: 'failed', completedAt: new Date() } })).count > 0;
  }
  return (await prisma.inferenceJob.updateMany({ where: { ...where, status: { in: ['completed', 'failed'] } }, data: WIPED })).count > 0;
}

/** Drops chat content nobody collected and gives up on stuck jobs. Runs at most every 30 s. */
export function sweepJobs(): void {
  const s = shared('sweep', () => ({ at: 0 }));
  const now = Date.now();
  if (now - s.at < 30_000) return;
  s.at = now;
  const ago = (ms: number) => new Date(now - ms);
  const failed = { ...WIPED, status: 'failed', completedAt: new Date(now) };
  void Promise.all([
    prisma.inferenceJob.updateMany({ where: { audit: false, status: 'pending', createdAt: { lt: ago(PENDING_MS) } }, data: failed }),
    // Model checks too: one left running would mark its host busy for good.
    prisma.inferenceJob.updateMany({ where: { status: { in: ['processing', 'finishing'] }, claimedAt: { lt: ago(RUNNING_MS) } }, data: failed }),
    prisma.$executeRaw`UPDATE "InferenceJob" SET "messages" = '[]'::jsonb, "sealed" = NULL, "sealedResult" = NULL, "result" = NULL, "clientPub" = NULL
      WHERE "audit" = false AND "status" IN ('completed', 'failed') AND ("completedAt" IS NULL OR "completedAt" < ${ago(KEEP_RESULT_MS)})
        AND ("sealedResult" IS NOT NULL OR "sealed" IS NOT NULL OR "result" IS NOT NULL OR "messages" <> '[]'::jsonb)`,
  ]).catch(err => console.error('[chat] sweep:', (err as Error).message));
}

