/**
 * genesis-ledger.ts — record real network activity on the 7 hardware chains.
 *
 * The genesis service (genesis/api/unified_api.py, localhost only) keeps one chain per
 * resource. Until now the oracle only READ their heights, so they never moved. This
 * module writes the events that actually happen on the host network:
 *
 *   host comes online      → one block per resource it shares (GPU, CPU, MEMORY, STORAGE, NETWORK)
 *   job completed          → INPUT (prompt tokens) + OUTPUT (reply tokens) + GPU or CPU (the compute)
 *   hourly uptime payout   → one block per resource with each host's share of that slice
 *
 * Privacy: blocks carry host ids (already public on /api/network), model names, token
 * counts and a salted hash of the job id — never user ids, wallets or chat content.
 *
 * Writes are fire-and-forget with a short timeout: the ledger must never slow down or
 * break billing, routing or payouts. Disable with GENESIS_LEDGER=off.
 */
import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto';
import { COMPONENT_BY_ID, type Allocation, type ComponentId } from './hardware-pricing';

const GENESIS_API_URL = (process.env.GENESIS_API_URL ?? 'http://127.0.0.1:8000').replace(/\/$/, '');
const ENABLED = process.env.GENESIS_LEDGER !== 'off';
const SALT = process.env.NEXTAUTH_SECRET ?? 'ghostboy';

export type GenesisChain = 'cpu' | 'gpu' | 'memory' | 'storage' | 'network' | 'input' | 'output';

/** Hardware component → the chain that records it. */
export const CHAIN_FOR: Record<ComponentId, GenesisChain> = {
  vram: 'gpu',
  cpu: 'cpu',
  ram: 'memory',
  storage: 'storage',
  bandwidth: 'network',
};

// ── Signing ──────────────────────────────────────────────────────────────────
// Every record is signed with the oracle's Ed25519 key (GENESIS_ORACLE_SIGNING_KEY, base64
// PKCS#8). Genesis nodes holding the public key reject oracle-type records without a valid
// signature (genesis/chains/oracle_sig.py), so no one else can write records that look
// like the oracle's, on this node or through P2P.
let signer: { key: KeyObject; keyId: string; publicKey: string } | null | undefined;

function getSigner() {
  if (signer !== undefined) return signer;
  const raw = process.env.GENESIS_ORACLE_SIGNING_KEY?.trim();
  if (!raw) { signer = null; return signer; }
  const key = createPrivateKey({ key: Buffer.from(raw, 'base64'), format: 'der', type: 'pkcs8' });
  // Raw 32-byte public key = last 32 bytes of the SPKI DER encoding.
  const pub = createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32);
  signer = { key, keyId: createHash('sha256').update(pub).digest('hex').slice(0, 16), publicKey: pub.toString('base64') };
  return signer;
}

/** The oracle's public signing key, for /api/genesis/pubkey. */
export function oraclePublicKey(): { alg: 'ed25519'; keyId: string; publicKey: string } | null {
  const s = getSigner();
  return s ? { alg: 'ed25519', keyId: s.keyId, publicKey: s.publicKey } : null;
}

function signRecord(chain: GenesisChain, action: string, payload: Record<string, unknown>) {
  const s = getSigner();
  if (!s) return payload;
  const body = JSON.stringify({ chain, action, ts: new Date().toISOString(), payload });
  const signature = sign(null, Buffer.from(body, 'utf8'), s.key).toString('base64');
  return { ...payload, sig: { alg: 'ed25519', key: s.keyId, body, signature } };
}

export function jobRef(id: string): string {
  return createHash('sha256').update(`${SALT}:job:${id}`).digest('hex').slice(0, 24);
}

/** Queue one block; resolves to the block index or null. Never throws. */
export async function recordBlock(chain: GenesisChain, action: string, payload: Record<string, unknown>): Promise<number | null> {
  if (!ENABLED) return null;
  try {
    const res = await fetch(`${GENESIS_API_URL}/chains/${chain}/mine`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, payload: signRecord(chain, action, { source: 'ghostboy-oracle', ...payload }), difficulty: 1 }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      console.error(`[genesis] ${chain}/${action} HTTP ${res.status}`);
      return null;
    }
    const data = await res.json().catch(() => null) as { block?: { index?: number } } | null;
    return data?.block?.index ?? null;
  } catch (err) {
    console.error(`[genesis] ${chain}/${action}:`, (err as Error).message);
    return null;
  }
}

/** Fire-and-forget helper for call sites inside request handlers. */
export function record(chain: GenesisChain, action: string, payload: Record<string, unknown>): void {
  void recordBlock(chain, action, payload);
}

/** A host came online (first heartbeat after being offline): one block per shared resource. */
export function recordHostOnline(node: { id: string; name?: string | null; gpuModel?: string | null; cpuModel?: string | null }, alloc: Allocation): void {
  for (const [id, amount] of Object.entries(alloc) as [ComponentId, number][]) {
    if (!amount || amount <= 0 || !CHAIN_FOR[id]) continue;
    record(CHAIN_FOR[id], 'host_online', {
      nodeId: node.id,
      name: node.name ?? null,
      resource: id,
      amount,
      unit: COMPONENT_BY_ID[id]?.unit ?? null,
      hardware: id === 'vram' ? node.gpuModel ?? null : id === 'cpu' ? node.cpuModel ?? null : null,
    });
  }
}

/** A job finished on a host: prompt → INPUT, reply → OUTPUT, compute → GPU or CPU. */
export function recordJob(opts: {
  jobId: string; nodeId: string; model: string; inputTokens: number; outputTokens: number; onGpu: boolean; via: 'stream' | 'queue';
  usage?: { seconds: number; gpuSeconds: number | null; vramMb: number | null; energyWh: number | null };
}): void {
  const ref = jobRef(opts.jobId);
  const base = { job: ref, nodeId: opts.nodeId, model: opts.model };
  record('input', 'job_input', { ...base, tokens: opts.inputTokens });
  record('output', 'job_output', { ...base, tokens: opts.outputTokens });
  record(opts.onGpu ? 'gpu' : 'cpu', 'job_compute', {
    ...base, tokens: opts.inputTokens + opts.outputTokens, via: opts.via,
    ...(opts.usage ? { seconds: opts.usage.seconds, gpuSeconds: opts.usage.gpuSeconds, vramMb: opts.usage.vramMb, energyWh: opts.usage.energyWh } : {}),
  });
}

/** An hourly availability epoch was settled: per resource, who shared how much and what it paid. */
export function recordEpoch(opts: {
  epochStart: Date;
  poolUsd: number;
  pools: Record<ComponentId, number> | null;
  supplySec: Record<ComponentId, number>;
  perNode: { nodeId: string; sec: Record<ComponentId, number> }[];
}): void {
  for (const id of Object.keys(CHAIN_FOR) as ComponentId[]) {
    const slice = opts.pools?.[id] ?? 0;
    const supply = opts.supplySec[id] ?? 0;
    const shares = opts.perNode
      .filter(n => (n.sec[id] ?? 0) > 0)
      .map(n => ({
        nodeId: n.nodeId,
        componentSeconds: Math.round(n.sec[id]),
        usd: supply > 0 ? +(slice * (n.sec[id] / supply)).toFixed(8) : 0,
      }));
    if (!shares.length && slice === 0) continue;   // nothing shared and nothing paid on this resource
    record(CHAIN_FOR[id], 'epoch_payout', {
      epochStart: opts.epochStart.toISOString(),
      resource: id,
      sliceUsd: +slice.toFixed(8),
      poolUsd: +opts.poolUsd.toFixed(8),
      shares,
    });
  }
}
