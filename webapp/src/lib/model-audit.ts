/**
 * model-audit.ts — check that a host really runs the model it claims.
 *
 * Hosts report their own model list, so a host could claim qwen2.5:7b while running a
 * smaller or different model. Comparing whole answers across machines doesn't work: GPU
 * and Ollama-version rounding flips a near-tie word early and the texts drift apart.
 * Next-word probes do work. The oracle's own copy of the model (the reference) writes an
 * answer; the host is given the question plus the reference answer cut at some point and
 * must produce the next word (greedy, fixed seed). A rounding flip then costs one probe,
 * not the rest of the text. Measured on qwen2.5:7b: the same model on another GPU and
 * Ollama version agreed on 91% of probes; qwen2.5-coder:7b 55%, llama3.2:3b 61%.
 *
 * Probes are ordinary chat jobs (a question plus a partial assistant answer) pinned to
 * the host. They are never billed or paid, and never written to the genesis chains.
 *
 * Status per node + model (NodeModelVerification):
 *   verified      passed its latest audit (valid for AUDIT_VALID_HOURS)
 *   retry         failed once — re-audited at once (an honest host can be unlucky once)
 *   failed        failed twice in a row
 *   unverifiable  the oracle has no reference copy of this model
 *
 * References: one or more Ollama servers the oracle trusts, each with the largest model (GB) it may
 * load for an audit, so a small machine is never asked to hold a model that would exhaust its
 * memory. A model no reference can hold is "unverifiable". Adding a bigger reference machine is
 * how the network opens bigger models: its models become verifiable, hosts are told to pull them,
 * and verified hosts start receiving their jobs.
 *
 * Environment:
 *   AUDIT_REFERENCE_OLLAMA  references, comma separated, each "url" or "url|maxGb"
 *                           (default http://127.0.0.1:11434 with AUDIT_REFERENCE_MAX_GB)
 *   AUDIT_REFERENCE_MAX_GB  size limit for references given without one (default 10)
 *   UNVERIFIED_MAX_GB       an unverifiable model may still serve if it is at most this big
 *                           (default 5, the 7B class), so nobody is paid big-model prices for a
 *                           model the network can't check
 *   AUDIT_PROBES            probes per audit (default 32)
 *   AUDIT_PASS              agreement needed to pass (default 0.78)
 *   AUDIT_EVERY_HOURS       re-audit interval (default 6)
 *   AUDIT_VALID_HOURS       how long a pass counts (default 24)
 *   AUDIT_ENFORCE           1 (default) = unverified models don't get network jobs,
 *                           don't power the network and don't earn the hourly pool
 *   AUDIT_MIN_AGENT         oldest agent that can be audited (default 1.2)
 */
import { prisma } from './prisma';
import { withIdentity } from './identity';
import { nodeAllocation } from './market';
import { allocationCanRun } from './model-ladder';
import { modelGb } from './energy-pricing';

const REF_MAX_GB = Number(process.env.AUDIT_REFERENCE_MAX_GB ?? 10);
type Reference = { url: string; maxGb: number };
const REFS: Reference[] = (process.env.AUDIT_REFERENCE_OLLAMA || 'http://127.0.0.1:11434')
  .split(',').map(x => x.trim()).filter(Boolean)
  .map(x => { const [url, gb] = x.split('|'); return { url: url.replace(/\/$/, ''), maxGb: gb ? Number(gb) : REF_MAX_GB }; });
const UNVERIFIED_MAX_GB = Number(process.env.UNVERIFIED_MAX_GB ?? 5);
const PROBES = Math.max(8, Number(process.env.AUDIT_PROBES ?? 32));
const PASS = Number(process.env.AUDIT_PASS ?? 0.78);
const EVERY_MS = Number(process.env.AUDIT_EVERY_HOURS ?? 6) * 3600_000;
const VALID_MS = Number(process.env.AUDIT_VALID_HOURS ?? 24) * 3600_000;
const EXPIRE_MS = 20 * 60_000;              // an audit nobody answered in 20 min is scored as-is
export const AUDIT_ENFORCE = process.env.AUDIT_ENFORCE !== '0';
const MIN_AGENT = process.env.AUDIT_MIN_AGENT ?? '1.2';
export const AUDIT_USER = 'network-audit';
const ONLINE_MS = 5 * 60_000;

// Varied, open-ended prompts: the answers branch early, which is what separates models.
const PROMPTS = [
  'Write the opening two sentences of a story about a lighthouse keeper who finds a brass key.',
  'Describe the smell of rain on hot asphalt in three sentences.',
  'Give a recipe idea that combines mango, cumin and rice. Be brief.',
  'Explain in two sentences why the sky is blue.',
  'Invent a name and a one-line motto for a bakery on Mars.',
  'What would a medieval blacksmith think of a smartphone? Answer in two sentences.',
  'Explain how a refrigerator keeps food cold, in simple terms.',
  'Write a short, friendly reminder to water the plants.',
  'Give three tips for learning to play the guitar.',
  'Describe a busy train station at dawn.',
  'Why do cats knead blankets? Answer briefly.',
  'Write a haiku about an old bicycle.',
  'Explain what a prime number is to a ten-year-old.',
  'Suggest a name for a small coffee shop next to a library, and say why.',
  'Describe the taste of a ripe peach to someone who has never had one.',
  'What are the main differences between a lake and a pond?',
  'Write the first line of a mystery novel set on a ferry.',
  'Give two reasons people enjoy hiking.',
  'Explain why bread goes stale.',
  'Describe a thunderstorm from the point of view of a dog.',
  'Write a one-paragraph product description for a wooden desk lamp.',
  'How does a compass work? Keep it short.',
  'Invent a holiday and describe how people celebrate it.',
  'Give advice to someone starting their first vegetable garden.',
];

type Probe = { jobId: string; expect: string };
type Msg = { role: 'user' | 'assistant'; content: string };

const firstWord = (s: string) => (s.match(/[\p{L}\p{N}']+/u)?.[0] ?? '').toLowerCase();

async function refChat(ref: string, model: string, messages: Msg[], options: Record<string, number>): Promise<string> {
  const res = await fetch(`${ref}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages: withIdentity(model, messages), stream: false, options }),
    signal: AbortSignal.timeout(180_000),
  });
  if (!res.ok) throw new Error(`reference ${res.status}`);
  const d = await res.json() as { message?: { content?: string } };
  return d.message?.content ?? '';
}

let tagsCache: { at: number; refs: Map<string, string> } | null = null;
/**
 * Models the oracle can audit → the reference that audits each. A reference only counts for models
 * it holds that are within its size limit; the first reference listed wins.
 */
export async function referenceModels(): Promise<Map<string, string>> {
  if (tagsCache && Date.now() - tagsCache.at < 5 * 60_000) return tagsCache.refs;
  const refs = new Map<string, string>();
  let failed = false;
  for (const r of REFS) {
    try {
      const res = await fetch(`${r.url}/api/tags`, { signal: AbortSignal.timeout(5000) });
      const d = await res.json() as { models?: { name: string; size?: number }[] };
      for (const m of d.models ?? []) {
        if ((m.size ?? 0) / 1e9 > r.maxGb || refs.has(m.name)) continue;
        refs.set(m.name, r.url);
        if (m.name.endsWith(':latest')) refs.set(m.name.slice(0, -7), r.url);
      }
    } catch { failed = true; }
  }
  // A reference that is briefly down keeps its models (else every host would lose them at once).
  if (failed && tagsCache) for (const [m, u] of tagsCache.refs) if (!refs.has(m)) refs.set(m, u);
  tagsCache = { at: Date.now(), refs };
  return refs;
}

/** Can the network verify this model? (AUDIT_ENFORCE off: everything counts.) */
export async function canVerify(model: string): Promise<boolean> {
  return !AUDIT_ENFORCE || (await referenceModels()).has(model);
}

/** Reference answers cut into next-word probes. */
async function buildProbes(ref: string, model: string): Promise<{ messages: Msg[]; options: Record<string, number>; expect: string }[]> {
  const out: { messages: Msg[]; options: Record<string, number>; expect: string }[] = [];
  const order = [...PROMPTS].sort(() => Math.random() - 0.5);
  for (const q of order) {
    if (out.length >= PROBES) break;
    const seed = 1 + Math.floor(Math.random() * 1_000_000);
    const base = { temperature: 0, top_k: 1, seed };
    const answer = await refChat(ref, model, [{ role: 'user', content: q }], { ...base, num_predict: 80 });
    const words = answer.split(' ');
    // Up to 8 cut points per answer, spread out, skipping the very start.
    for (let k = 3; k < words.length - 1 && out.length < PROBES; k += 3 + Math.floor(Math.random() * 5)) {
      const messages: Msg[] = [{ role: 'user', content: q }, { role: 'assistant', content: words.slice(0, k).join(' ') }];
      const options = { ...base, num_predict: 3 };
      const expect = firstWord(await refChat(ref, model, messages, options));
      if (expect) out.push({ messages, options, expect });
    }
  }
  return out;
}

/** Send one audit for this node + model. */
export async function startAudit(nodeId: string, model: string): Promise<string | null> {
  const ref = (await referenceModels()).get(model);
  if (!ref) return null;
  const probes = await buildProbes(ref, model);
  if (probes.length < 8) return null;
  const created: Probe[] = [];
  for (const p of probes) {
    const job = await prisma.inferenceJob.create({
      data: {
        userId: AUDIT_USER, model, messages: p.messages, options: p.options,
        audit: true, private: true, targetNodeId: nodeId,
      },
      select: { id: true },
    });
    created.push({ jobId: job.id, expect: p.expect });
  }
  const audit = await prisma.modelAudit.create({
    data: { nodeId, model, probes: created, total: created.length },
    select: { id: true },
  });
  console.log(`[audit] ${model} on ${nodeId}: ${created.length} probes sent`);
  return audit.id;
}

/** Score audits whose probes are all answered (or that timed out). */
export async function scoreAudits(): Promise<void> {
  const running = await prisma.modelAudit.findMany({ where: { status: 'running' } });
  for (const a of running) {
    const probes = a.probes as Probe[];
    const jobs = await prisma.inferenceJob.findMany({
      where: { id: { in: probes.map(p => p.jobId) } },
      select: { id: true, status: true, result: true },
    });
    const byId = new Map(jobs.map(j => [j.id, j]));
    const open = jobs.filter(j => j.status === 'pending' || j.status === 'processing').length;
    const expired = Date.now() - a.createdAt.getTime() > EXPIRE_MS;
    if (open > 0 && !expired) continue;

    const agreed = probes.filter(p => {
      const j = byId.get(p.jobId);
      return j?.status === 'completed' && firstWord(j.result ?? '') === p.expect;
    }).length;
    const score = agreed / probes.length;
    const passed = score >= PASS;
    await prisma.modelAudit.update({
      where: { id: a.id },
      data: { status: passed ? 'passed' : expired && open > 0 ? 'expired' : 'failed', agreed, score, finishedAt: new Date() },
    });
    // Unanswered probes: cancel them so the host doesn't run them later.
    if (open) await prisma.inferenceJob.updateMany({
      where: { id: { in: probes.map(p => p.jobId) }, status: 'pending' },
      data: { status: 'failed', completedAt: new Date() },
    });
    // Wipe probe content once scored (it carries no user data, but there's no reason to keep it).
    await prisma.inferenceJob.updateMany({ where: { id: { in: probes.map(p => p.jobId) } }, data: { messages: [], result: null } });

    const prev = await prisma.nodeModelVerification.findUnique({ where: { nodeId_model: { nodeId: a.nodeId, model: a.model } } });
    const failStreak = passed ? 0 : (prev?.failStreak ?? 0) + 1;
    const status = passed ? 'verified' : failStreak >= 2 ? 'failed' : 'retry';
    await prisma.nodeModelVerification.upsert({
      where: { nodeId_model: { nodeId: a.nodeId, model: a.model } },
      create: { nodeId: a.nodeId, model: a.model, status, score, checkedAt: new Date(), failStreak },
      update: { status, score, checkedAt: new Date(), failStreak },
    });
    verifiedCache = null;
    console.log(`[audit] ${a.model} on ${a.nodeId}: ${agreed}/${probes.length} = ${(score * 100).toFixed(0)}% → ${status}`);
  }
}

const versionAtLeast = (v: string | null | undefined, min: string) => {
  if (!v) return false;
  if (v.startsWith('app-')) return true;   // the desktop app has its own numbering, and every release can be audited
  const a = v.split('.').map(Number), b = min.split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
};

/** Start audits that are due. One at a time per node, so probes never pile up. */
export async function scheduleAudits(): Promise<void> {
  const refs = await referenceModels();
  const nodes = await prisma.node.findMany({
    where: { approved: true, lastHeartbeat: { gte: new Date(Date.now() - ONLINE_MS) } },
    select: { id: true, modelsLoaded: true, agentVersion: true, allocation: true, vramGb: true, ramGb: true, storageGb: true },
  });
  for (const n of nodes) {
    if (!versionAtLeast(n.agentVersion, MIN_AGENT)) continue;
    if (await prisma.modelAudit.count({ where: { nodeId: n.id, status: 'running' } })) continue;
    const alloc = nodeAllocation(n);
    for (const model of n.modelsLoaded) {
      if (!allocationCanRun(alloc, model)) continue;
      if (!refs.has(model)) {
        await prisma.nodeModelVerification.upsert({
          where: { nodeId_model: { nodeId: n.id, model } },
          create: { nodeId: n.id, model, status: 'unverifiable', score: 0, checkedAt: new Date() },
          update: {},
        });
        continue;
      }
      const v = await prisma.nodeModelVerification.findUnique({ where: { nodeId_model: { nodeId: n.id, model } } });
      const due = !v || v.status === 'unverifiable' || v.status === 'retry' || Date.now() - v.checkedAt.getTime() > EVERY_MS;
      if (!due) continue;
      await startAudit(n.id, model).catch(err => console.error(`[audit] start ${model} on ${n.id}:`, err));
      break;   // one audit per node per cycle
    }
  }
}

let lastCycle = 0;
let cycling: Promise<void> | null = null;
/** Cheap to call often (heartbeats do): runs at most once a minute. */
export function maybeAudit(): void {
  if (cycling || Date.now() - lastCycle < 60_000) return;
  lastCycle = Date.now();
  cycling = scoreAudits().then(scheduleAudits)
    .catch(err => console.error('[audit] cycle failed', err))
    .finally(() => { cycling = null; });
}

// ── What counts ───────────────────────────────────────────────────────────────

type VerRow = { nodeId: string; model: string; status: string; checkedAt: Date };
let verifiedCache: { at: number; rows: Map<string, VerRow> } | null = null;

async function verRows(): Promise<Map<string, VerRow>> {
  if (verifiedCache && Date.now() - verifiedCache.at < 30_000) return verifiedCache.rows;
  const rows = await prisma.nodeModelVerification.findMany({ select: { nodeId: true, model: true, status: true, checkedAt: true } });
  verifiedCache = { at: Date.now(), rows: new Map(rows.map(r => [`${r.nodeId}|${r.model}`, r])) };
  return verifiedCache.rows;
}

/** Passed an audit recently: counts for power, the hourly pool and routing. */
export async function isVerified(nodeId: string, model: string): Promise<boolean> {
  if (!AUDIT_ENFORCE) return true;
  const r = (await verRows()).get(`${nodeId}|${model}`);
  return !!r && r.status === 'verified' && Date.now() - r.checkedAt.getTime() < VALID_MS;
}

/**
 * May receive network jobs for this model. Verified models, and small models the oracle can't
 * check (no reference copy, at most UNVERIFIED_MAX_GB): those serve but never count toward power,
 * the hourly pool or plan availability pay. Unaudited, retrying and failed models get no jobs.
 */
export async function mayServe(nodeId: string, model: string): Promise<boolean> {
  if (!AUDIT_ENFORCE) return true;
  const r = (await verRows()).get(`${nodeId}|${model}`);
  if (!r) return false;
  // No reference can check it: small models may still serve (they can't be used to charge
  // big-model prices), bigger ones wait until a reference that can hold them is added.
  if (r.status === 'unverifiable') return modelGb(model) <= UNVERIFIED_MAX_GB;
  return r.status === 'verified' && Date.now() - r.checkedAt.getTime() < VALID_MS;
}

/** Latest results, for dashboards. */
export async function verificationsFor(nodeIds: string[]) {
  return prisma.nodeModelVerification.findMany({ where: { nodeId: { in: nodeIds } }, orderBy: { checkedAt: 'desc' } });
}
