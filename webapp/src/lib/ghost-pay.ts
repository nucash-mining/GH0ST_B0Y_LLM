/**
 * Model plans paid in native GHOST (mainnet).
 *
 * Each purchase gets a one-time address from the oracle's own wallet on the GHOST node
 * (GHOST_WALLET, default "ghostboy-plans"). The amount is locked from the capped GHOST/USD feed on
 * Polygon (the same feed the contract uses for wGHOST), so both ways of paying in GHOST cost the
 * same. Once the payment has GHOST_MIN_CONF confirmations the plan is granted, once per invoice.
 *
 * Collected GHOST is wrapped to wGHOST through Ghost's bridge and paid into ModelSubscriptions
 * with one subscribe() per invoice (recorded in payInTx), so hosts are paid on Polygon the same
 * way as for every other coin.
 */
import { parseAbi } from 'viem';
import { prisma } from './prisma';
import { polygonClient, grantPlanPeriods } from './model-subscriptions';
import { planModels } from './plan-models';
import { planPlaces } from './network-limits';

const RPC_URL = process.env.GHOST_RPC_URL || '';            // http://user:pass@127.0.0.1:51735
const WALLET = process.env.GHOST_WALLET || 'ghostboy-plans';
export const GHOST_FEED = (process.env.GHOST_FEED_ADDRESS || '') as `0x${string}` | '';
export const GHOST_MIN_CONF = Number(process.env.GHOST_MIN_CONF || 10);
const FEED_MAX_AGE_S = 2 * 24 * 3600;                       // matches the contract's maxAge for wGHOST
const INVOICE_TTL_MS = 60 * 60_000;                         // time to send; a payment first seen later is re-priced
const LATE_WATCH_MS = 7 * 24 * 3600_000;                    // keep watching expired invoices for late payments
const MAX_OPEN_INVOICES = 3;
const USD_PER_MONTH = 5;
const SAT = BigInt(100_000_000);
const OPEN = ['pending', 'seen'];

const FEED_ABI = parseAbi(['function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)']);

export function ghostPayEnabled(): boolean {
  return !!RPC_URL && /^0x[0-9a-fA-F]{40}$/.test(GHOST_FEED);
}

async function rpc<T>(method: string, params: unknown[] = []): Promise<T> {
  const u = new URL(RPC_URL);
  const auth = 'Basic ' + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64');
  const res = await fetch(`${u.protocol}//${u.host}/wallet/${encodeURIComponent(WALLET)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: auth },
    body: JSON.stringify({ jsonrpc: '1.0', id: 'ghostboy', method, params }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = await res.json().catch(() => null) as { result: T; error: { message: string } | null } | null;
  if (!body) throw new Error(`GHOST node HTTP ${res.status}`);
  if (body.error) throw new Error(`GHOST node: ${body.error.message}`);
  return body.result;
}

/** GHOST/USD (8 decimals) from the capped feed, or null when the feed is stale. */
export async function ghostPrice(): Promise<bigint | null> {
  if (!ghostPayEnabled()) return null;
  const [, answer, , updatedAt] = await polygonClient.readContract({ address: GHOST_FEED as `0x${string}`, abi: FEED_ABI, functionName: 'latestRoundData' });
  if (answer <= BigInt(0) || Date.now() / 1000 - Number(updatedAt) > FEED_MAX_AGE_S) return null;
  return answer;
}

/** GHOST in satoshis for `months` of one model at `price8`, rounded up (the contract's formula). */
export function ghostAmountSat(price8: bigint, months: number): bigint {
  const usd8 = BigInt(USD_PER_MONTH * months) * SAT;
  return (usd8 * SAT + price8 - BigInt(1)) / price8;
}

export const satToGhost = (s: bigint) => {
  const whole = s / SAT, frac = (s % SAT).toString().padStart(8, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole.toString();
};
const ghostToSat = (g: number) => BigInt(Math.round(g * 1e8));

type Invoice = Awaited<ReturnType<typeof prisma.ghostInvoice.findUniqueOrThrow>>;

export function invoiceJson(inv: Invoice) {
  return {
    id: inv.id, model: inv.model, months: inv.months, address: inv.address,
    amount: satToGhost(inv.amountSat), received: satToGhost(inv.receivedSat), status: inv.status,
    minConf: GHOST_MIN_CONF, expiresAt: inv.expiresAt, paidAt: inv.paidAt,
    uri: `ghost:${inv.address}?amount=${satToGhost(inv.amountSat)}`,
  };
}

export async function createGhostInvoice(userId: string, modelId: number, months: number) {
  const pm = await planModels();
  const model = pm.active.includes(modelId) ? pm.byId[modelId] : null;
  if (!model) throw new InvoiceError('Unknown model', 400);
  if (![1, 3, 6, 12].includes(months)) throw new InvoiceError('months must be 1, 3, 6 or 12', 400);
  const open = await prisma.ghostInvoice.count({ where: { userId, status: { in: OPEN }, expiresAt: { gt: new Date() } } });
  if (open >= MAX_OPEN_INVOICES) throw new InvoiceError('You already have open GHOST invoices; pay or let one expire first', 429);
  // Renewing keeps the place the user already has.
  const renewing = await prisma.modelPlan.count({ where: { userId, model, activeUntil: { gt: new Date() } } });
  if (!renewing && !(await planPlaces([...new Set(pm.active.map(id => pm.byId[id]))])).open[model]) {
    throw new InvoiceError('No plan places are free right now. More open as computers join the network.', 409);
  }
  const price8 = await ghostPrice();
  if (!price8) throw new InvoiceError('The GHOST price feed is stale, so GHOST payments are paused', 503);
  const address = await rpc<string>('getnewaddress', [`plan:${userId}:${Date.now()}`]);
  return prisma.ghostInvoice.create({
    data: {
      userId, model, months, address, price8, amountSat: ghostAmountSat(price8, months),
      expiresAt: new Date(Date.now() + INVOICE_TTL_MS),
    },
  });
}

export class InvoiceError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

/**
 * Re-check one invoice against the node and grant the plan when it's paid.
 * On time = first seen (any confirmations) before expiresAt: the locked amount applies.
 * A payment first seen after that must cover the amount at the current price, or it's
 * marked underpaid for a manual refund.
 */
export async function checkGhostInvoice(inv: Invoice): Promise<Invoice> {
  if (!['pending', 'seen', 'expired', 'underpaid'].includes(inv.status)) return inv;
  const now = new Date();
  const [seenG, confG] = await Promise.all([
    rpc<number>('getreceivedbyaddress', [inv.address, 0]),
    rpc<number>('getreceivedbyaddress', [inv.address, GHOST_MIN_CONF]),
  ]);
  const seen = ghostToSat(seenG), conf = ghostToSat(confG);

  if (seen === BigInt(0)) {
    if (inv.status === 'pending' && now > inv.expiresAt) {
      return prisma.ghostInvoice.update({ where: { id: inv.id }, data: { status: 'expired' } });
    }
    return inv;
  }

  const seenAt = inv.seenAt ?? now;
  let required = inv.amountSat;
  if (seenAt > inv.expiresAt) {
    const p = await ghostPrice();
    if (!p) return inv;                                     // wait for a fresh price
    required = ghostAmountSat(p, inv.months);
  }

  if (conf >= required) {
    const usd = USD_PER_MONTH * inv.months;
    await grantPlanPeriods(inv.userId, inv.model, inv.months, usd, 'ghost:mainnet', `ghost:${inv.id}`);
    // Granted once per invoice (the Payment ref is unique); this just records it.
    return prisma.ghostInvoice.update({ where: { id: inv.id }, data: { status: 'paid', receivedSat: conf, seenAt, paidAt: now } });
  }
  const waiting = seen >= required || now <= inv.expiresAt;
  return prisma.ghostInvoice.update({
    where: { id: inv.id },
    data: { status: waiting ? 'seen' : 'underpaid', receivedSat: seen, seenAt },
  });
}

/** Check every invoice that could still be paid. Called by the worker about once a minute. */
export async function checkOpenGhostInvoices() {
  const since = new Date(Date.now() - LATE_WATCH_MS);
  const rows = await prisma.ghostInvoice.findMany({
    where: { OR: [{ status: { in: OPEN } }, { status: { in: ['expired', 'underpaid'] }, createdAt: { gt: since } }] },
    orderBy: { createdAt: 'asc' }, take: 200,
  });
  const out = { checked: 0, paid: 0, errors: 0 };
  for (const r of rows) {
    try {
      const after = await checkGhostInvoice(r);
      out.checked++;
      if (after.status === 'paid' && r.status !== 'paid') out.paid++;
    } catch { out.errors++; }
  }
  const owed = await prisma.ghostInvoice.aggregate({ where: { status: 'paid', payInTx: null }, _sum: { receivedSat: true }, _count: true });
  return { ...out, awaitingPayIn: { invoices: owed._count, ghost: satToGhost(owed._sum.receivedSat ?? BigInt(0)) } };
}
