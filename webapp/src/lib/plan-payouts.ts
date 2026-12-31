/**
 * Host payouts for model plans (ModelSubscriptions on Polygon): each subscription pays the hosts
 * that served THAT subscriber.
 *
 * The contract books every paid month to a 30-day epoch, per coin, and keeps at least 70% (80%
 * now) of it as that epoch's host pool. After the epoch, the oracle splits the pool like this:
 *
 *  1. Plan-months. Every purchase that booked money to the epoch is one plan-month (month i of a
 *     purchase goes to epoch firstEpoch + i, the first month also gets the rounding remainder,
 *     exactly as the contract books it). Each plan-month's slice of the pool is its booked amount
 *     ÷ everything booked to the epoch × the pool, so money rolled in from earlier epochs is
 *     shared the same way.
 *  2. Usage. A plan-month's slice is split between the hosts that served that subscriber on that
 *     model, in proportion to the work they did: generated tokens, plus prompt tokens weighted by
 *     what reading a prompt token costs in energy relative to generating one (lib/energy-pricing.ts).
 *     Tokens are counted by the oracle from the text it routed, never reported by hosts. The usage
 *     window runs from the start of the epoch (or the payment, if later) to USAGE_GRACE_DAYS after
 *     the epoch ends, so a plan bought late in an epoch still has its use counted.
 *  3. Availability. If the subscriber used nothing in that window, the slice goes to the hosts that
 *     kept that model online and servable (audited) during it, by hours online.
 *  4. Anything left (no usage, no host online, a host with no payout wallet, rounding dust) stays
 *     unassigned; anyone can call rollUnassigned() and it joins a later epoch's host pool.
 *
 * Self-dealing doesn't pay: money from a subscriber only reaches hosts that served that
 * subscriber, so a host that subscribes and floods itself with requests gets back at most the
 * host share of its own payment.
 *
 * Native GHOST payments enter the contract through the oracle's wGHOST subscribe() (one per
 * invoice, recorded as GhostInvoice.payInTx), so those purchases are attributed to the invoice's
 * user and model, starting when the GHOST payment confirmed.
 */
import { getAddress } from 'viem';
import { prisma } from './prisma';
import { workUnits } from './energy-pricing';
import { promises as fs } from 'fs';
import path from 'path';
import { merkle } from './watt-subscriptions';
import { MODEL_SUBS_ADDRESS, MODEL_SUBS_ABI, modelSubsEnabled, polygonClient, modelLeafFor } from './model-subscriptions';
import { planModelName } from './plan-models';
import { operatorOf } from './operator';

const MAX_GAP_S = 150;
const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
export const USAGE_GRACE_DAYS = Math.max(0, Number(process.env.PLAN_USAGE_GRACE_DAYS ?? 7));
const FROM_BLOCK = BigInt(process.env.MODEL_SUBS_FROM_BLOCK ?? '99553519');   // ModelSubscriptions deploy block
const LOG_CHUNK = BigInt(process.env.MODEL_SUBS_LOG_CHUNK ?? '100');   // free Polygon RPCs (drpc) refuse eth_getLogs over 100 blocks
const ZERO = BigInt(0);

// ── per-model availability, recorded on each heartbeat ──────────────────────

export async function recordModelUptime(nodeId: string, previousHeartbeat: Date | null, now: Date, models: string[]) {
  if (!previousHeartbeat || !models.length) return;
  const dt = Math.min(MAX_GAP_S, (now.getTime() - previousHeartbeat.getTime()) / 1000);
  if (!(dt > 0)) return;
  const hourStart = new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS);
  for (const model of new Set(models)) {
    await prisma.nodeModelUptime.upsert({
      where: { nodeId_model_hourStart: { nodeId, model, hourStart } },
      create: { nodeId, model, hourStart, seconds: dt },
      update: { seconds: { increment: dt } },
    });
  }
}

// ── purchase index (Subscribed events) ──────────────────────────────────────

const SUBSCRIBED = MODEL_SUBS_ABI.find(x => x.type === 'event' && x.name === 'Subscribed')!;

/** Index Subscribed events up to the latest finalized block. Returns the block time indexed up to. */
export async function syncPurchases(): Promise<{ added: number; throughBlock: bigint; throughTime: number }> {
  if (!modelSubsEnabled()) throw new Error('Model subscriptions not configured');
  const address = MODEL_SUBS_ADDRESS as `0x${string}`;
  const key = `modelsubs:indexed:${address.toLowerCase()}`;
  const cur = await prisma.oracleState.findUnique({ where: { key } });
  let from = cur ? BigInt(cur.value) + BigInt(1) : FROM_BLOCK;
  const head = await polygonClient.getBlock({ blockTag: 'finalized' });
  let added = 0;
  const times = new Map<bigint, number>();
  const timeOf = async (n: bigint) => {
    if (!times.has(n)) times.set(n, Number((await polygonClient.getBlock({ blockNumber: n })).timestamp));
    return times.get(n)!;
  };
  while (from <= head.number) {
    const to = from + LOG_CHUNK - BigInt(1) < head.number ? from + LOG_CHUNK - BigInt(1) : head.number;
    const logs = await polygonClient.getLogs({ address, event: SUBSCRIBED, fromBlock: from, toBlock: to } as Parameters<typeof polygonClient.getLogs>[0]);
    const rows = [];
    for (const l of logs as unknown as { transactionHash: `0x${string}`; logIndex: number; blockNumber: bigint; args: Record<string, unknown> }[]) {
      const a = l.args as { user: string; modelId: number; coin: string; periods: number; paid: bigint; usdValue: bigint; firstEpoch: bigint };
      rows.push({
        id: `${l.transactionHash.toLowerCase()}:${l.logIndex}`, txHash: l.transactionHash.toLowerCase(), blockNumber: Number(l.blockNumber),
        paidAt: new Date((await timeOf(l.blockNumber)) * 1000), user: a.user.toLowerCase(), modelId: Number(a.modelId),
        coin: a.coin.toLowerCase(), periods: Number(a.periods), paid: a.paid.toString(), usdValue: a.usdValue.toString(), firstEpoch: Number(a.firstEpoch),
      });
    }
    await prisma.$transaction([
      ...(rows.length ? [prisma.planPurchase.createMany({ data: rows, skipDuplicates: true })] : []),
      prisma.oracleState.upsert({ where: { key }, create: { key, value: to.toString() }, update: { value: to.toString() } }),
    ]);
    added += rows.length;
    from = to + BigInt(1);
  }
  return { added, throughBlock: head.number, throughTime: Number(head.timestamp) * 1000 };
}

// ── attribution ─────────────────────────────────────────────────────────────

export type PlanMonth = {
  purchase: string;            // txHash:logIndex
  model: string | null;
  booked: string;              // this month's booked amount (coin units, before the host share)
  share: string;               // its slice of the host pool
  basis: 'usage' | 'model-usage' | 'availability' | 'unassigned';
  window: [string, string];
  hosts: Record<string, string>;  // payout wallet → amount
  unassigned: string;
};

export type HostTotal = { amount: bigint; units: number; jobs: number; hours: number; nodeIds: Set<string> };

export type CoinEpochSplit = {
  epoch: number; coin: string; windowStart: number; windowEnd: number; usageEnd: number;
  providerPool: bigint; planMonths: PlanMonth[]; hosts: Map<string, HostTotal>;
  // per node (for the host app): plan-months served and amounts, before wallet grouping
  byNode: Map<string, { amount: bigint; units: number; jobs: number; hours: number; plans: number }>;
  assigned: bigint;
};

type Weights = Map<string, { w: number; units: number; jobs: number; hours: number }>;

async function usageWeights(userId: string, model: string, start: Date, end: Date): Promise<Weights> {
  const g = await prisma.nodeEarning.groupBy({
    by: ['nodeId'],
    where: { kind: 'work', userId, model, createdAt: { gte: start, lt: end } },
    _sum: { tokens: true, inputTokens: true, outputTokens: true }, _count: true,
  });
  const out: Weights = new Map();
  for (const r of g) {
    const inp = r._sum.inputTokens ?? 0, outp = r._sum.outputTokens ?? 0, all = r._sum.tokens ?? 0;
    const units = workUnits(model, inp, outp) + Math.max(0, all - inp - outp);   // rows from before the split was recorded
    if (units > 0) out.set(r.nodeId, { w: units, units, jobs: r._count, hours: 0 });
  }
  return out;
}

/**
 * Work each node did on `model` for every plan holder, for plan-months whose own subscriber sent
 * nothing. Only plan holders count, and never on their own computers, so a host can't raise its
 * part with free accounts or by serving itself.
 */
async function modelUsageWeights(model: string, start: Date, end: Date): Promise<Weights> {
  const holders = (await prisma.modelPlan.findMany({ where: { model }, select: { userId: true } })).map(p => p.userId);
  if (!holders.length) return new Map();
  const g = await prisma.nodeEarning.groupBy({
    by: ['nodeId', 'userId'],
    where: { kind: 'work', userId: { in: holders }, model, createdAt: { gte: start, lt: end } },
    _sum: { inputTokens: true, outputTokens: true }, _count: true,
  });
  const [nodes, users] = await Promise.all([
    prisma.node.findMany({ where: { id: { in: g.map(r => r.nodeId) } }, select: { id: true, operatorEmail: true, walletAddress: true } }),
    prisma.user.findMany({ where: { id: { in: g.map(r => r.userId) } }, select: { id: true, email: true, walletAddress: true } }),
  ]);
  const nodeOf = new Map(nodes.map(n => [n.id, n])), userOf = new Map(users.map(u => [u.id, u]));
  const out: Weights = new Map();
  for (const r of g) {
    const n = nodeOf.get(r.nodeId), u = userOf.get(r.userId);
    if (!n || !u || n.operatorEmail === operatorOf(u)
      || (u.walletAddress && n.walletAddress?.toLowerCase() === u.walletAddress.toLowerCase())) continue;
    const units = workUnits(model, r._sum.inputTokens ?? 0, r._sum.outputTokens ?? 0);
    if (!(units > 0)) continue;
    const x = out.get(r.nodeId) ?? { w: 0, units: 0, jobs: 0, hours: 0 };
    out.set(r.nodeId, { w: x.w + units, units: x.units + units, jobs: x.jobs + r._count, hours: 0 });
  }
  return out;
}

async function availabilityWeights(model: string, start: Date, end: Date): Promise<Weights> {
  const g = await prisma.nodeModelUptime.groupBy({
    by: ['nodeId'],
    where: { model, hourStart: { gte: new Date(Math.floor(start.getTime() / HOUR_MS) * HOUR_MS), lt: end } },
    _sum: { seconds: true },
  });
  const out: Weights = new Map();
  for (const r of g) {
    const s = r._sum.seconds ?? 0;
    if (s > 0) out.set(r.nodeId, { w: s, units: 0, jobs: 0, hours: s / 3600 });
  }
  return out;
}

/** Who a purchase belongs to: a GHOST invoice paid in through wGHOST, else the payer's account. */
async function ownerOf(p: { txHash: string; user: string; modelId: number; paidAt: Date }) {
  const inv = await prisma.ghostInvoice.findFirst({ where: { payInTx: p.txHash }, select: { userId: true, model: true, paidAt: true } });
  if (inv) return { userId: inv.userId, model: inv.model, paidAt: inv.paidAt ?? p.paidAt };
  const u = await prisma.user.findFirst({ where: { walletAddress: { equals: p.user, mode: 'insensitive' } }, select: { id: true } });
  return { userId: u?.id ?? null, model: await planModelName(p.modelId), paidAt: p.paidAt };
}

/**
 * Split one epoch's host pool for one coin. `asOf` (default: the usage cut-off) limits the usage
 * counted, for live estimates of the running epoch.
 */
export async function splitCoinEpoch(epoch: number, coinIn: string, opts: { asOf?: number } = {}): Promise<CoinEpochSplit> {
  if (!modelSubsEnabled()) throw new Error('Model subscriptions not configured');
  const coin = getAddress(coinIn);
  const addr = MODEL_SUBS_ADDRESS as `0x${string}`;
  const [genesis, epochLen, pool] = await Promise.all([
    polygonClient.readContract({ address: addr, abi: MODEL_SUBS_ABI, functionName: 'genesis' }),
    polygonClient.readContract({ address: addr, abi: MODEL_SUBS_ABI, functionName: 'EPOCH' }),
    polygonClient.readContract({ address: addr, abi: MODEL_SUBS_ABI, functionName: 'pools', args: [BigInt(epoch), coin] }),
  ]);
  const windowStart = Number(genesis + BigInt(epoch) * epochLen) * 1000;
  const windowEnd = windowStart + Number(epochLen) * 1000;
  const usageEnd = Math.min(windowEnd + USAGE_GRACE_DAYS * DAY_MS, opts.asOf ?? Infinity);
  const providerPool = pool[0];

  const candidates = await prisma.planPurchase.findMany({
    where: { coin: coin.toLowerCase(), firstEpoch: { lte: epoch, gte: epoch - 12 } },
    orderBy: [{ blockNumber: 'asc' }, { id: 'asc' }],
  });
  const months = candidates.filter(p => epoch < p.firstEpoch + p.periods).map(p => {
    const paid = BigInt(p.paid), periods = BigInt(p.periods);
    const per = paid / periods;
    const booked = epoch === p.firstEpoch ? per + (paid - per * periods) : per;
    return { p, booked };
  });
  const totalBooked = months.reduce((s, m) => s + m.booked, ZERO);

  const nodeWallet = new Map<string, string | null>();
  const walletOf = async (nodeId: string) => {
    if (!nodeWallet.has(nodeId)) {
      const n = await prisma.node.findUnique({ where: { id: nodeId }, select: { walletAddress: true } });
      nodeWallet.set(nodeId, n?.walletAddress && /^0x[0-9a-fA-F]{40}$/.test(n.walletAddress) ? getAddress(n.walletAddress) : null);
    }
    return nodeWallet.get(nodeId)!;
  };

  const planMonths: PlanMonth[] = [];
  const hosts = new Map<string, HostTotal>();
  const byNode = new Map<string, { amount: bigint; units: number; jobs: number; hours: number; plans: number }>();
  let assigned = ZERO;

  for (const { p, booked } of months) {
    const share = totalBooked > ZERO ? providerPool * booked / totalBooked : ZERO;
    const owner = await ownerOf(p);
    const start = new Date(Math.max(windowStart, owner.paidAt.getTime()));
    const end = new Date(usageEnd);
    let basis: PlanMonth['basis'] = 'unassigned';
    let weights: Weights = new Map();
    if (owner.model && end > start) {
      if (owner.userId) weights = await usageWeights(owner.userId, owner.model, start, end);
      if (weights.size) basis = 'usage';
      else {
        weights = await modelUsageWeights(owner.model, start, end);
        basis = 'model-usage';
        if (!weights.size) {
          weights = await availabilityWeights(owner.model, start, end);
          basis = 'availability';
        }
      }
    }
    const totalW = [...weights.values()].reduce((s, x) => s + x.w, 0);
    const hostAmounts: Record<string, string> = {};
    let given = ZERO;
    if (totalW > 0 && share > ZERO) {
      // Integer split in parts-per-billion of the weight, so the sum never exceeds the share.
      const SCALE = BigInt(1_000_000_000);
      for (const [nodeId, x] of [...weights.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        const amt = share * BigInt(Math.floor((x.w / totalW) * 1e9)) / SCALE;
        const n = byNode.get(nodeId) ?? { amount: ZERO, units: 0, jobs: 0, hours: 0, plans: 0 };
        n.units += x.units; n.jobs += x.jobs; n.hours += x.hours; n.plans += 1;
        const wallet = await walletOf(nodeId);
        if (wallet && amt > ZERO) {
          n.amount += amt;
          const h = hosts.get(wallet) ?? { amount: ZERO, units: 0, jobs: 0, hours: 0, nodeIds: new Set<string>() };
          h.amount += amt; h.units += x.units; h.jobs += x.jobs; h.hours += x.hours; h.nodeIds.add(nodeId);
          hosts.set(wallet, h);
          hostAmounts[wallet] = ((BigInt(hostAmounts[wallet] ?? '0')) + amt).toString();
          given += amt;
        }
        byNode.set(nodeId, n);
      }
    }
    assigned += given;
    planMonths.push({
      purchase: p.id, model: owner.model, booked: booked.toString(), share: share.toString(), basis: given > ZERO ? basis : 'unassigned',
      window: [start.toISOString(), end.toISOString()], hosts: hostAmounts, unassigned: (share - given).toString(),
    });
  }
  return { epoch, coin, windowStart, windowEnd, usageEnd, providerPool, planMonths, hosts, byNode, assigned };
}

// ── payout trees (one per ended epoch and coin) ─────────────────────────────


const ROOTS_DIR = process.env.MODEL_ROOTS_DIR || path.join(process.cwd(), '.model-roots');

export type CoinEpochTree = {
  epoch: number; coin: string; windowStart: string; windowEnd: string; usageEnd: string;
  providerPool: string; total: string; unassigned: string; root: `0x${string}`;
  rule: string;
  claims: Record<string, { amount: string; proof: `0x${string}`[]; units: number; jobs: number; hours: number }>;
  planMonths: PlanMonth[];
};

export const PAYOUT_RULE = 'plan-month share = pool × booked ÷ all booked; split by energy-weighted tokens served to that subscriber on that model '
  + `from max(epoch start, payment) to epoch end + ${USAGE_GRACE_DAYS} days; no usage → by tokens each host served all plan holders of that model, own computers left out; none of those → by hours the model was online; rest unassigned`;

export function treeFile(epoch: number, coin: string) {
  return path.join(ROOTS_DIR, `epoch-${epoch}-${coin.toLowerCase()}.json`);
}

export async function readStoredTree(epoch: number, coin: string): Promise<CoinEpochTree | null> {
  try { return JSON.parse(await fs.readFile(treeFile(epoch, coin), 'utf8')); } catch { return null; }
}

/**
 * Build (once) and return the payout tree for an ended epoch and one coin. The first build is
 * stored and served unchanged, so the posted root and the proofs hosts download always agree.
 * It can be built once the usage window has closed (epoch end + USAGE_GRACE_DAYS) and must be
 * posted before the contract's 30-day root grace runs out.
 */
export async function buildCoinEpochTree(epoch: number, coinIn: string): Promise<CoinEpochTree> {
  const coin = getAddress(coinIn);
  const stored = await readStoredTree(epoch, coin);
  if (stored) return stored;
  if (!modelSubsEnabled()) throw new Error('Model subscriptions not configured');
  const addr = MODEL_SUBS_ADDRESS as `0x${string}`;
  const [genesis, epochLen] = await Promise.all([
    polygonClient.readContract({ address: addr, abi: MODEL_SUBS_ABI, functionName: 'genesis' }),
    polygonClient.readContract({ address: addr, abi: MODEL_SUBS_ABI, functionName: 'EPOCH' }),
  ]);
  const end = Number(genesis + BigInt(epoch + 1) * epochLen) * 1000;
  if (Date.now() < end + USAGE_GRACE_DAYS * DAY_MS + HOUR_MS) {
    throw new Error(`Usage window still open until ${new Date(end + USAGE_GRACE_DAYS * DAY_MS + HOUR_MS).toISOString()}`);
  }
  const synced = await syncPurchases();
  if (synced.throughTime < end) throw new Error('Purchase index has not reached the end of the epoch yet');
  const split = await splitCoinEpoch(epoch, coin);
  const entries = [...split.hosts.entries()]
    .filter(([, h]) => h.amount > ZERO)
    .sort((a, b) => a[0].localeCompare(b[0]));
  const { root, proofs } = merkle(entries.map(([w, h]) => modelLeafFor(BigInt(epoch), coin, w as `0x${string}`, h.amount)));
  const total = entries.reduce((s, [, h]) => s + h.amount, ZERO);
  const tree: CoinEpochTree = {
    epoch, coin, windowStart: new Date(split.windowStart).toISOString(), windowEnd: new Date(split.windowEnd).toISOString(),
    usageEnd: new Date(split.usageEnd).toISOString(), providerPool: split.providerPool.toString(), total: total.toString(),
    unassigned: (split.providerPool - total).toString(), root, rule: PAYOUT_RULE,
    claims: Object.fromEntries(entries.map(([w, h], i) => [w, {
      amount: h.amount.toString(), proof: proofs[i], units: Math.round(h.units), jobs: h.jobs, hours: Math.round(h.hours * 10) / 10,
    }])),
    planMonths: split.planMonths,
  };
  await fs.mkdir(ROOTS_DIR, { recursive: true });
  await fs.writeFile(treeFile(epoch, coin), JSON.stringify(tree, null, 2));
  return tree;
}

// ── what a host is owed (for the host app and the claim page) ───────────────

export type WalletClaim = {
  epoch: number; coin: string; amount: string; proof: `0x${string}`[];
  status: 'unposted' | 'challenge' | 'claimable' | 'claimed' | 'expired';
  claimableFrom: string | null;
};

const CHALLENGE_MS = 2 * DAY_MS;
const CLAIM_WINDOW_MS = 180 * DAY_MS;

/** Every stored tree's claim for `wallet`, with its on-chain status. */
export async function claimsForWallet(walletIn: string): Promise<WalletClaim[]> {
  const wallet = getAddress(walletIn);
  let files: string[] = [];
  try { files = await fs.readdir(ROOTS_DIR); } catch { return []; }
  const out: WalletClaim[] = [];
  const addr = MODEL_SUBS_ADDRESS as `0x${string}`;
  for (const f of files) {
    const m = f.match(/^epoch-(\d+)-(0x[0-9a-f]{40})\.json$/);
    if (!m) continue;
    const tree = await readStoredTree(Number(m[1]), m[2]);
    const c = tree?.claims[wallet];
    if (!tree || !c) continue;
    const coin = getAddress(tree.coin);
    const [pool, claimed] = await Promise.all([
      polygonClient.readContract({ address: addr, abi: MODEL_SUBS_ABI, functionName: 'pools', args: [BigInt(tree.epoch), coin] }),
      polygonClient.readContract({ address: addr, abi: MODEL_SUBS_ABI, functionName: 'hasClaimed', args: [BigInt(tree.epoch), coin, wallet] }),
    ]);
    const posted = pool[4] === tree.root ? Number(pool[5]) * 1000 : 0;
    const now = Date.now();
    const status: WalletClaim['status'] = claimed ? 'claimed'
      : !posted ? 'unposted'
      : now < posted + CHALLENGE_MS ? 'challenge'
      : now > posted + CHALLENGE_MS + CLAIM_WINDOW_MS || pool[7] ? 'expired' : 'claimable';
    out.push({ epoch: tree.epoch, coin, amount: c.amount, proof: c.proof, status, claimableFrom: posted ? new Date(posted + CHALLENGE_MS).toISOString() : null });
  }
  return out.sort((a, b) => b.epoch - a.epoch || a.coin.localeCompare(b.coin));
}

export type NodeEstimate = { epoch: number; coin: string; amount: string; plans: number; units: number; jobs: number; hours: number; usageEnd: string; final: boolean };

const estimateCache = new Map<string, { at: number; split: CoinEpochSplit }>();
const ESTIMATE_TTL_MS = 10 * 60_000;

/**
 * Running estimate of what one node earns from plans in epochs whose usage window is still
 * open, per coin. Recomputed at most every 10 minutes per epoch and coin.
 */
export async function nodeEstimates(nodeId: string, coins: string[]): Promise<NodeEstimate[]> {
  if (!modelSubsEnabled()) return [];
  const addr = MODEL_SUBS_ADDRESS as `0x${string}`;
  const [cur, genesis, epochLen] = await Promise.all([
    polygonClient.readContract({ address: addr, abi: MODEL_SUBS_ABI, functionName: 'currentEpoch' }),
    polygonClient.readContract({ address: addr, abi: MODEL_SUBS_ABI, functionName: 'genesis' }),
    polygonClient.readContract({ address: addr, abi: MODEL_SUBS_ABI, functionName: 'EPOCH' }),
  ]);
  const epochs = [Number(cur)];
  const prevEnd = Number(genesis + cur * epochLen) * 1000;
  if (cur > BigInt(0) && Date.now() < prevEnd + USAGE_GRACE_DAYS * DAY_MS) epochs.unshift(Number(cur) - 1);
  const stale = [...estimateCache.values()].every(v => Date.now() - v.at > ESTIMATE_TTL_MS);
  if (stale) await syncPurchases().catch(err => console.error('[plan-payouts] sync', err));
  const out: NodeEstimate[] = [];
  for (const e of epochs) {
    for (const coin of coins) {
      const k = `${e}:${coin.toLowerCase()}`;
      let hit = estimateCache.get(k);
      if (!hit || Date.now() - hit.at > ESTIMATE_TTL_MS) {
        hit = { at: Date.now(), split: await splitCoinEpoch(e, coin, { asOf: Date.now() }) };
        estimateCache.set(k, hit);
      }
      const n = hit.split.byNode.get(nodeId);
      if (!n) continue;
      out.push({
        epoch: e, coin: getAddress(coin), amount: n.amount.toString(), plans: n.plans, units: Math.round(n.units), jobs: n.jobs,
        hours: Math.round(n.hours * 10) / 10, usageEnd: new Date(hit.split.usageEnd).toISOString(), final: false,
      });
    }
  }
  return out;
}
