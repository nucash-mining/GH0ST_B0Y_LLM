import { nodeAllocation } from './market';
import { LADDER, LADDER_BY_ID, allocationCanRun, modelVramGb } from './model-ladder';
/** compute-mesh.ts — which online hosts can run a model, and the smaller models to fall back to. */

import { mayServe } from './model-audit';
import { prisma } from './prisma';

// ── Model VRAM requirements (GB) ──────────────────────────────────────────────

const MODEL_VRAM: Record<string, number> = {
  'llama3.2:1b':   2,
  'llama3.2:3b':   3,
  'llama3.2':      3,   // untagged llama3.2 = the 3B model
  'llama3.2:8b':   5,
  'llama3.1:8b':   5,
  'mistral':       6,
  'mistral:7b':    6,
  'llama3.1:13b':  10,
  'llama3.1:30b':  20,
  'llama3.1:70b':  40,
  'llama3.3:70b':  40,
  'deepseek-r1':   8,
  'deepseek-r1:7b': 5,
  'deepseek-r1:32b': 20,
  'deepseek-r1:70b': 40,
  'qwen2.5:7b':    5,
  'qwen2.5:14b':   10,
  'qwen2.5:32b':   20,
  'qwen2.5:72b':   42,
  'phi3':          4,
  'phi3:mini':     2,
  'gemma2:9b':     6,
  'gemma2:27b':    18,
  'codellama':     6,
  'codellama:13b': 10,
  'codellama:34b': 22,
};

// Quantized fallbacks: if preferred model won't fit, try these in order
const QUANT_FALLBACK: Record<string, string[]> = {
  'llama3.1:70b':  ['llama3.1:30b', 'llama3.1:13b', 'llama3.1:8b', 'llama3.2:3b'],
  'llama3.3:70b':  ['llama3.1:30b', 'llama3.1:13b', 'llama3.1:8b', 'llama3.2:3b'],
  'deepseek-r1:70b': ['deepseek-r1:32b', 'deepseek-r1:7b', 'llama3.2'],
  'qwen2.5:72b':   ['qwen2.5:32b', 'qwen2.5:14b', 'qwen2.5:7b', 'llama3.2'],
  'llama3.1:30b':  ['llama3.1:13b', 'llama3.1:8b', 'llama3.2:3b'],
  'codellama:34b': ['codellama:13b', 'codellama', 'llama3.2'],
};

const HEARTBEAT_TIMEOUT_MS = 5 * 60 * 1000;

export function vramRequired(model: string): number {
  if (LADDER_BY_ID[model]) return LADDER_BY_ID[model].vramGb;
  const exact = MODEL_VRAM[model];
  if (exact) return exact;
  return modelVramGb(model);
}

/**
 * Smaller models to try when the requested one can't be served: the explicit
 * fallbacks below, then every lower rung of the model ladder, best first.
 */
export function fallbacksFor(model: string): string[] {
  const explicit = QUANT_FALLBACK[model] ?? [];
  const req = LADDER_BY_ID[model];
  const lower = LADDER.filter(m => (req ? m.quality < req.quality : m.vramGb < vramRequired(model)))
    .sort((a, b) => b.quality - a.quality)
    .map(m => m.id);
  return [...new Set([...explicit, ...lower])].filter(m => m !== model);
}

// ── Node query helpers ────────────────────────────────────────────────────────

export type LiveNode = {
  id: string;
  name: string;
  msgPubKey: string | null;
  modelsLoaded: string[];
  tokensServed: number;
  vramGb: number | null;
  benchmarkScore: number | null;
  chainRegistered: boolean;
  shares: ReturnType<typeof nodeAllocation>;
};

export async function getLiveNodes(model?: string): Promise<LiveNode[]> {
  const cutoff = new Date(Date.now() - HEARTBEAT_TIMEOUT_MS);

  const rows = await prisma.node.findMany({
    where: {
      approved: true,
      status: 'active',
      lastHeartbeat: { gte: cutoff },
      ...(model ? { modelsLoaded: { has: model } } : {}),
    },
    orderBy: [
      { benchmarkScore: 'desc' }, // fastest first
      { tokensServed: 'asc' },    // then least loaded
    ],
    select: {
      id: true,
      name: true,
      msgPubKey: true,
      modelsLoaded: true,
      tokensServed: true,
      vramGb: true,
      ramGb: true,
      storageGb: true,
      allocation: true,
      benchmarkScore: true,
      chainRegistered: true,
    },
  });

  // Only nodes whose operator SHARES enough to run it smoothly — on GPU, or CPU-only for
  // small models (allocation, capped at detected hardware).
  const fit = rows.filter(n => !model || allocationCanRun(nodeAllocation(n), model));
  // Network jobs only go to models the node passed an audit for (lib/model-audit.ts).
  const allowed = model ? await Promise.all(fit.map(n => mayServe(n.id, model))) : fit.map(() => true);
  return fit
    .filter((_, i) => allowed[i])
    .map(n => { const { ramGb: _r, storageGb: _s, allocation: _a, ...rest } = n; return { ...rest, shares: nodeAllocation(n) }; });
}

// ── Earnings recording ────────────────────────────────────────────────────────

export async function recordNodeUsage(
  nodeId: string,
  userId: string,
  tokens: number,
): Promise<void> {
  const usdValue = tokens / Number(process.env.TOKENS_PER_USD ?? 100_000);

  await prisma.$transaction([
    prisma.node.update({
      where: { id: nodeId },
      data: { tokensServed: { increment: tokens } },
    }),
    prisma.nodeEarning.create({
      data: { nodeId, userId, tokens, usdValue },
    }),
  ]);
}
