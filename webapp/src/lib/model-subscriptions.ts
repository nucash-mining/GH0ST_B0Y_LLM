/**
 * Per-model plans paid on the ModelSubscriptions contract (Polygon).
 *
 * A subscriber pays $5 per model per month in USDC, USDT, DAI, POL or ETH; the contract
 * computes the amount from Chainlink prices and records activeUntil(user, model). The oracle
 * mirrors a paid purchase into a monthly credit allowance usable on that model only.
 * Use beyond the allowance (or on other models) comes out of the normal credit balance.
 *
 * Hosts are paid in the coin subscribers paid with: after an epoch ends, the oracle splits each
 * coin's host pool by what hosts earned in that window (served work + availability, the same
 * numbers used everywhere else) and publishes a Merkle tree per coin. The reporter posts each
 * root on-chain; hosts claim themselves.
 */
import { createPublicClient, http, keccak256, encodeAbiParameters, decodeEventLog, parseAbi, getAddress } from 'viem';
import { polygon } from 'viem/chains';
import { promises as fs } from 'fs';
import path from 'path';
import { Prisma } from '@prisma/client';
import { prisma } from './prisma';
import { CREDITS_PER_USD } from './billing';
import { merkle } from './watt-subscriptions';

export const MODEL_SUBS_ADDRESS = (process.env.MODEL_SUBS_ADDRESS || process.env.NEXT_PUBLIC_MODEL_SUBS_ADDRESS || '') as `0x${string}` | '';
const RPC = process.env.MODEL_SUBS_RPC || 'https://polygon.drpc.org';
const ROOTS_DIR = process.env.MODEL_ROOTS_DIR || path.join(process.cwd(), '.model-roots');
const PERIOD_MS = 30 * 24 * 3600_000;

/** Credits per 30-day period of one model plan. Default: the plan's $5 at the normal credit rate. */
export const MODEL_PLAN_CREDITS = Number(process.env.MODEL_PLAN_CREDITS || 5 * CREDITS_PER_USD);

/** On-chain model ids → oracle model names. Must match the contract's setModel calls. */
export const MODEL_BY_ID: Record<number, string> = Object.fromEntries(
  (process.env.MODEL_SUBS_MODELS || '1=qwen2.5:7b,2=llama3.2:3b').split(',').map(s => s.trim()).filter(Boolean)
    .map(s => { const [id, ...n] = s.split('='); return [Number(id), n.join('=').trim()]; }),
);

export const MODEL_SUBS_ABI = parseAbi([
  'event Subscribed(address indexed user, uint32 indexed modelId, address indexed coin, uint8 periods, uint256 paid, uint256 usdValue, uint64 activeUntil, uint256 firstEpoch)',
  'function genesis() view returns (uint256)',
  'function EPOCH() view returns (uint256)',
  'function usdPrice() view returns (uint256)',
  'function modelActive(uint32) view returns (bool)',
  'function coins(address) view returns (address feed, uint32 maxAge, uint8 decimals, uint8 feedDecimals, bool active)',
  'function activeUntil(address, uint32) view returns (uint64)',
  'function pools(uint256, address) view returns (uint128 providerPool, uint128 treasuryAmt, uint128 rootTotal, uint128 claimed, bytes32 root, uint64 rootPostedAt, bool closed, bool settled)',
]);

export const polygonClient = createPublicClient({ chain: polygon, transport: http(RPC) });

export function modelSubsEnabled(): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(MODEL_SUBS_ADDRESS);
}

export type ModelPurchase = {
  user: string; modelId: number; coin: string; periods: number; paid: bigint; usdValue: bigint; activeUntil: bigint;
};

/** The Subscribed event a tx emitted on our contract, or null if it isn't one (or failed). */
export async function readModelPurchase(txHash: `0x${string}`): Promise<ModelPurchase | null> {
  if (!modelSubsEnabled()) return null;
  const receipt = await polygonClient.getTransactionReceipt({ hash: txHash });
  if (receipt.status !== 'success') return null;
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== MODEL_SUBS_ADDRESS.toLowerCase()) continue;
    try {
      const ev = decodeEventLog({ abi: MODEL_SUBS_ABI, data: log.data, topics: log.topics });
      if (ev.eventName !== 'Subscribed') continue;
      const a = ev.args;
      return { user: a.user, modelId: Number(a.modelId), coin: a.coin, periods: Number(a.periods), paid: a.paid, usdValue: a.usdValue, activeUntil: a.activeUntil };
    } catch { /* not our event */ }
  }
  return null;
}

/**
 * Add `periods` paid months of `model` to a user, once per payment reference (`ref` is unique in
 * Payment, so a purchase can be redeemed once). Months stack on any time already paid, whichever
 * way it was paid (Polygon or native GHOST). A plan still inside its current period keeps its
 * allowance; a new or lapsed plan starts a fresh period.
 */
export async function grantPlanPeriods(userId: string, model: string, periods: number, usd: number, method: string, ref: string) {
  const now = new Date();
  try {
    return await prisma.$transaction(async tx => {
      await tx.payment.create({
        data: { userId, amount: usd, currency: 'USD', method, tokensAdded: MODEL_PLAN_CREDITS, status: 'completed', txHash: ref },
      });
      const cur = await tx.modelPlan.findUnique({ where: { userId_model: { userId, model } } });
      const base = cur && cur.activeUntil > now ? cur.activeUntil.getTime() : now.getTime();
      const until = new Date(base + periods * PERIOD_MS);
      const fresh = { creditsRemaining: MODEL_PLAN_CREDITS, periodEnd: new Date(Math.min(now.getTime() + PERIOD_MS, until.getTime())), activeUntil: until };
      const plan = await tx.modelPlan.upsert({
        where: { userId_model: { userId, model } },
        create: { userId, model, ...fresh },
        update: cur && cur.periodEnd > now ? { activeUntil: until } : fresh,
      });
      return { granted: true as const, model, plan };
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return { granted: false as const, model };
    throw err;
  }
}

/** Mirror one on-chain purchase; the tx hash is its payment reference. */
export async function grantModelPlan(userId: string, p: ModelPurchase, txHash: string) {
  const model = MODEL_BY_ID[p.modelId];
  if (!model) throw new Error(`Unknown model id ${p.modelId}`);
  return grantPlanPeriods(userId, model, p.periods, Number(p.usdValue) / 1e8, `polygon:${p.coin.toLowerCase()}`, txHash.toLowerCase());
}

/** Start the next 30-day period (fresh allowance) if the last one ended and the plan is still paid. */
export async function refreshModelPlan(userId: string, model: string) {
  const plan = await prisma.modelPlan.findUnique({ where: { userId_model: { userId, model } } });
  if (!plan) return null;
  const now = Date.now();
  if (plan.periodEnd.getTime() > now || plan.activeUntil.getTime() <= now) return plan;
  let end = plan.periodEnd.getTime();
  while (end <= now) end += PERIOD_MS;
  const periodEnd = new Date(Math.min(end, plan.activeUntil.getTime()));
  // Conditional on the old periodEnd so two requests can't both refill.
  await prisma.modelPlan.updateMany({
    where: { id: plan.id, periodEnd: plan.periodEnd },
    data: { creditsRemaining: MODEL_PLAN_CREDITS, periodEnd },
  });
  return prisma.modelPlan.findUnique({ where: { id: plan.id } });
}

/** Allowance usable on `model` right now (0 if no live plan). */
export async function modelPlanCredits(userId: string, model: string): Promise<number> {
  const plan = await refreshModelPlan(userId, model);
  if (!plan) return 0;
  const now = Date.now();
  return plan.activeUntil.getTime() > now && plan.periodEnd.getTime() > now ? plan.creditsRemaining : 0;
}

// ── host payout trees (one per epoch and coin) ──────────────────────────────

export function modelLeafFor(epoch: bigint, coin: `0x${string}`, host: `0x${string}`, amount: bigint): `0x${string}` {
  const inner = keccak256(encodeAbiParameters(
    [{ type: 'uint256' }, { type: 'address' }, { type: 'address' }, { type: 'uint256' }], [epoch, coin, host, amount]));
  return keccak256(inner);
}

export type CoinEpochTree = {
  epoch: number; coin: string; windowStart: string; windowEnd: string;
  providerPool: string; total: string; root: `0x${string}`;
  claims: Record<string, { amount: string; proof: `0x${string}`[]; usd: number }>;
};

/**
 * Build (once) and return the payout tree for an ended epoch and one coin. The first build is
 * stored and served unchanged, so the posted root and the proofs hosts download always agree.
 */
export async function buildCoinEpochTree(epoch: number, coinIn: string): Promise<CoinEpochTree> {
  const coin = getAddress(coinIn);
  const file = path.join(ROOTS_DIR, `epoch-${epoch}-${coin.toLowerCase()}.json`);
  try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { /* build it */ }
  if (!modelSubsEnabled()) throw new Error('Model subscriptions not configured');
  const addr = MODEL_SUBS_ADDRESS as `0x${string}`;
  const [genesis, epochLen, pool] = await Promise.all([
    polygonClient.readContract({ address: addr, abi: MODEL_SUBS_ABI, functionName: 'genesis' }),
    polygonClient.readContract({ address: addr, abi: MODEL_SUBS_ABI, functionName: 'EPOCH' }),
    polygonClient.readContract({ address: addr, abi: MODEL_SUBS_ABI, functionName: 'pools', args: [BigInt(epoch), coin] }),
  ]);
  const start = Number(genesis + BigInt(epoch) * epochLen) * 1000;
  const end = start + Number(epochLen) * 1000;
  if (Date.now() < end + 6 * 3600_000) throw new Error('Epoch not finished settling yet');
  const providerPool = pool[0];

  const earned = await prisma.nodeEarning.groupBy({
    by: ['nodeId'], where: { createdAt: { gte: new Date(start), lt: new Date(end) } }, _sum: { usdValue: true },
  });
  const nodes = await prisma.node.findMany({ where: { id: { in: earned.map(e => e.nodeId) } }, select: { id: true, walletAddress: true } });
  const walletOf = new Map(nodes.map(n => [n.id, n.walletAddress]));
  const usdByWallet = new Map<string, number>();
  for (const e of earned) {
    const w = walletOf.get(e.nodeId);
    const usd = e._sum.usdValue ?? 0;
    if (!w || !/^0x[0-9a-fA-F]{40}$/.test(w) || usd <= 0) continue;
    const k = getAddress(w);
    usdByWallet.set(k, (usdByWallet.get(k) ?? 0) + usd);
  }
  const totalUsd = [...usdByWallet.values()].reduce((s, x) => s + x, 0);
  const SCALE = BigInt(1_000_000_000);
  const entries = [...usdByWallet.entries()]
    .map(([w, usd]) => ({ w: w as `0x${string}`, usd, amount: totalUsd > 0 ? providerPool * BigInt(Math.floor((usd / totalUsd) * 1e9)) / SCALE : BigInt(0) }))
    .filter(x => x.amount > BigInt(0))
    .sort((a, b) => a.w.localeCompare(b.w));
  const { root, proofs } = merkle(entries.map(x => modelLeafFor(BigInt(epoch), coin, x.w, x.amount)));
  const tree: CoinEpochTree = {
    epoch, coin, windowStart: new Date(start).toISOString(), windowEnd: new Date(end).toISOString(),
    providerPool: providerPool.toString(), total: entries.reduce((s, x) => s + x.amount, BigInt(0)).toString(), root,
    claims: Object.fromEntries(entries.map((x, i) => [x.w, { amount: x.amount.toString(), proof: proofs[i], usd: x.usd }])),
  };
  await fs.mkdir(ROOTS_DIR, { recursive: true });
  await fs.writeFile(file, JSON.stringify(tree, null, 2));
  return tree;
}
