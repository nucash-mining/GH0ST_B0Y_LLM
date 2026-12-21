/**
 * WATT subscriptions — the on-chain side of GH0ST_B0Y plans.
 *
 * Users subscribe on the WattSubscriptions contract (Altcoinchain) by paying WATT.
 * The contract is the source of truth for "is this wallet subscribed until when";
 * the oracle only mirrors a paid period into its credit allowance so chat routing
 * works exactly like a card/ETH subscription.
 *
 * Host pay: at least 70% of every payment sits in the contract's per-epoch host
 * pool. After an epoch ends, `buildEpochTree` splits that pool across host
 * wallets in proportion to what their nodes earned in the epoch (served work +
 * availability, the same contribution-based numbers the oracle already
 * records), and publishes the Merkle tree. The reporter posts the root on-chain;
 * hosts claim their WATT themselves.
 */
import { createPublicClient, http, keccak256, encodeAbiParameters, decodeEventLog, parseAbi, getAddress, defineChain } from 'viem';
import { promises as fs } from 'fs';
import path from 'path';
import { prisma } from './prisma';
import type { Plan } from './billing';

export const WATT_SUBS_ADDRESS = (process.env.WATT_SUBS_ADDRESS || '') as `0x${string}` | '';
export const WATT_SUBS_CHAIN_ID = Number(process.env.WATT_SUBS_CHAIN_ID ?? 2330);
const RPC = process.env.WATT_SUBS_RPC || 'https://rpc.wattxchange.app';
const ROOTS_DIR = process.env.WATT_ROOTS_DIR || path.join(process.cwd(), '.watt-roots');

/** On-chain plan ids → the oracle's plans. */
export const PLAN_ID_BY_CHAIN: Record<number, Plan['id']> = { 1: 'wraith', 2: 'phantom', 3: 'specter' };

export const WATT_SUBS_ABI = parseAbi([
  'event Subscribed(address indexed user, uint8 indexed planId, uint8 periods, uint256 paid, uint64 activeUntil, uint256 firstEpoch)',
  'function genesis() view returns (uint256)',
  'function EPOCH() view returns (uint256)',
  'function currentEpoch() view returns (uint256)',
  'function epochs(uint256) view returns (uint128 providerPool, uint128 burnAmt, uint128 treasuryAmt, uint128 rootTotal, uint128 claimed, bytes32 root, uint64 rootPostedAt, bool closed, bool settled)',
  'function activeUntil(address) view returns (uint64)',
]);

const altcoinchain = defineChain({
  id: WATT_SUBS_CHAIN_ID, name: 'Altcoinchain', nativeCurrency: { name: 'ALT', symbol: 'ALT', decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});
export const altClient = createPublicClient({ chain: altcoinchain, transport: http(RPC) });

export function wattSubsEnabled(): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(WATT_SUBS_ADDRESS);
}

export type WattSubscription = { user: string; planId: number; periods: number; paid: bigint; activeUntil: bigint };

/** Find the Subscribed event a tx emitted on our contract. Null if the tx isn't one. */
export async function readSubscribedEvent(txHash: `0x${string}`): Promise<WattSubscription | null> {
  if (!wattSubsEnabled()) return null;
  const receipt = await altClient.getTransactionReceipt({ hash: txHash });
  if (receipt.status !== 'success') return null;
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== WATT_SUBS_ADDRESS.toLowerCase()) continue;
    try {
      const ev = decodeEventLog({ abi: WATT_SUBS_ABI, data: log.data, topics: log.topics });
      if (ev.eventName !== 'Subscribed') continue;
      const a = ev.args as { user: string; planId: number; periods: number; paid: bigint; activeUntil: bigint };
      return { user: a.user, planId: Number(a.planId), periods: Number(a.periods), paid: a.paid, activeUntil: a.activeUntil };
    } catch { /* not our event */ }
  }
  return null;
}

// ── host payout trees ───────────────────────────────────────────────────────

export type EpochTree = {
  epoch: number;
  windowStart: string;
  windowEnd: string;
  providerPool: string;      // WATT wei in the contract's pool for this epoch
  total: string;             // sum of all claims (≤ providerPool)
  root: `0x${string}`;
  claims: Record<string, { amount: string; proof: `0x${string}`[]; usd: number }>;
};

export function leafFor(epoch: bigint, host: `0x${string}`, amount: bigint): `0x${string}` {
  const inner = keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'address' }, { type: 'uint256' }], [epoch, host, amount]));
  return keccak256(inner);
}

function hashPair(a: `0x${string}`, b: `0x${string}`): `0x${string}` {
  const [x, y] = BigInt(a) < BigInt(b) ? [a, b] : [b, a];
  return keccak256(`0x${x.slice(2)}${y.slice(2)}`);
}

/** Sorted-pair Merkle tree (matches WattSubscriptions._verify). Odd nodes are promoted. */
export function merkle(leaves: `0x${string}`[]): { root: `0x${string}`; proofs: `0x${string}`[][] } {
  if (!leaves.length) return { root: `0x${'0'.repeat(64)}`, proofs: [] };
  const proofs: `0x${string}`[][] = leaves.map(() => []);
  let level = leaves.map((h, i) => ({ h, idx: [i] }));
  while (level.length > 1) {
    const next: { h: `0x${string}`; idx: number[] }[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const l = level[i], r = level[i + 1];
      if (!r) { next.push(l); continue; }
      l.idx.forEach(k => proofs[k].push(r.h));
      r.idx.forEach(k => proofs[k].push(l.h));
      next.push({ h: hashPair(l.h, r.h), idx: [...l.idx, ...r.idx] });
    }
    level = next;
  }
  return { root: level[0].h, proofs };
}

async function readStored(epoch: number): Promise<EpochTree | null> {
  try { return JSON.parse(await fs.readFile(path.join(ROOTS_DIR, `epoch-${epoch}.json`), 'utf8')); } catch { return null; }
}

/**
 * Build (once) and return the payout tree for an ended epoch. The first build is
 * written to disk and served unchanged afterwards, so the root the reporter posts
 * and the proofs hosts download always agree.
 */
export async function buildEpochTree(epoch: number): Promise<EpochTree> {
  const stored = await readStored(epoch);
  if (stored) return stored;
  if (!wattSubsEnabled()) throw new Error('WATT subscriptions not configured');

  const [genesis, epochLen, ep] = await Promise.all([
    altClient.readContract({ address: WATT_SUBS_ADDRESS as `0x${string}`, abi: WATT_SUBS_ABI, functionName: 'genesis' }),
    altClient.readContract({ address: WATT_SUBS_ADDRESS as `0x${string}`, abi: WATT_SUBS_ABI, functionName: 'EPOCH' }),
    altClient.readContract({ address: WATT_SUBS_ADDRESS as `0x${string}`, abi: WATT_SUBS_ABI, functionName: 'epochs', args: [BigInt(epoch)] }),
  ]);
  const start = Number(genesis + BigInt(epoch) * epochLen) * 1000;
  const end = start + Number(epochLen) * 1000;
  // Availability pay settles a little after its hour, so wait a few hours past the end.
  if (Date.now() < end + 6 * 3600_000) throw new Error('Epoch not finished settling yet');
  const pool = ep[0];

  const earned = await prisma.nodeEarning.groupBy({
    by: ['nodeId'], where: { createdAt: { gte: new Date(start), lt: new Date(end) } }, _sum: { usdValue: true },
  });
  const nodes = await prisma.node.findMany({ where: { id: { in: earned.map(e => e.nodeId) } }, select: { id: true, walletAddress: true } });
  const walletOf = new Map(nodes.map(n => [n.id, n.walletAddress]));
  const usdByWallet = new Map<string, number>();
  for (const e of earned) {
    const w = walletOf.get(e.nodeId);
    const usd = e._sum.usdValue ?? 0;
    if (!w || !/^0x[0-9a-fA-F]{40}$/.test(w) || usd <= 0) continue;   // a node with no payout wallet can't be paid on-chain
    const k = getAddress(w);
    usdByWallet.set(k, (usdByWallet.get(k) ?? 0) + usd);
  }
  const totalUsd = [...usdByWallet.values()].reduce((s, x) => s + x, 0);
  const SCALE = BigInt(1_000_000_000);
  const entries = [...usdByWallet.entries()]
    .map(([w, usd]) => ({ w: w as `0x${string}`, usd, amount: totalUsd > 0 ? pool * BigInt(Math.floor((usd / totalUsd) * 1e9)) / SCALE : BigInt(0) }))
    .filter(x => x.amount > BigInt(0))
    .sort((a, b) => a.w.localeCompare(b.w));
  const leaves = entries.map(x => leafFor(BigInt(epoch), x.w, x.amount));
  const { root, proofs } = merkle(leaves);
  const total = entries.reduce((s, x) => s + x.amount, BigInt(0));

  const tree: EpochTree = {
    epoch, windowStart: new Date(start).toISOString(), windowEnd: new Date(end).toISOString(),
    providerPool: pool.toString(), total: total.toString(), root,
    claims: Object.fromEntries(entries.map((x, i) => [x.w, { amount: x.amount.toString(), proof: proofs[i], usd: x.usd }])),
  };
  await fs.mkdir(ROOTS_DIR, { recursive: true });
  await fs.writeFile(path.join(ROOTS_DIR, `epoch-${epoch}.json`), JSON.stringify(tree, null, 2));
  return tree;
}
