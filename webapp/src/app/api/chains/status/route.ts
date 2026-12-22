import { getNetworkPower } from '@/lib/network-power';
import { isOllamaRunning, listModels } from '@/lib/ollama';

export const dynamic = 'force-dynamic';

const GENESIS_HASH = 'fc2863ac212d5c3b6f4f6d5d0748b31580db92dbb3563dec2953c7f82a4a38d9';

/** Python genesis API (genesis/api/unified_api.py) — keep it bound to localhost on the VPS. */
const GENESIS_API_URL = (process.env.GENESIS_API_URL ?? 'http://127.0.0.1:8000').replace(/\/$/, '');

const CHAINS = [
  { key: 'cpu', name: 'CPU', type: 'The Mind', proof: 'Proof of Work' },
  { key: 'gpu', name: 'GPU', type: 'The Parallel', proof: 'Proof of Compute' },
  { key: 'memory', name: 'MEMORY', type: 'The Living', proof: 'Proof of Memory' },
  { key: 'storage', name: 'STORAGE', type: 'The Persistent', proof: 'Proof of Storage' },
  { key: 'network', name: 'NETWORK', type: 'The Connected', proof: 'Proof of Bandwidth' },
  { key: 'input', name: 'INPUT', type: 'The Inward', proof: 'Proof of Input' },
  { key: 'output', name: 'OUTPUT', type: 'The Multiplier', proof: 'Proof of Output' },
];

type GenesisChain = {
  height: number;
  latest_hash: string;
  total_stake: number;
  x25x?: { name: string; mode: string; algorithms: string[] };
};

async function fetchGenesisChains(): Promise<{
  verified: boolean;
  chains: Record<string, GenesisChain>;
} | null> {
  try {
    const res = await fetch(`${GENESIS_API_URL}/chains`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return { verified: !!data.genesis_verified, chains: data.chains ?? {} };
  } catch {
    return null;
  }
}

type ChainDetail = { recent_blocks?: { index: number; action: string; timestamp: string }[] };

/** Last REAL block per chain (genesis/fork blocks don't count as activity). */
async function fetchLastActivity(key: string): Promise<{ at: string; action: string } | null> {
  try {
    const res = await fetch(`${GENESIS_API_URL}/chains/${key}`, { cache: 'no-store', signal: AbortSignal.timeout(4000) });
    if (!res.ok) return null;
    const d = await res.json() as ChainDetail;
    const b = (d.recent_blocks ?? []).find(x => x.action !== 'genesis' && x.action !== 'fork');
    return b ? { at: b.timestamp, action: b.action } : null;
  } catch {
    return null;
  }
}

/** A chain is "recording" only if it has written a real block recently. */
const ACTIVE_WINDOW_MS = Number(process.env.CHAIN_ACTIVE_WINDOW_HOURS ?? 24) * 3600_000;

export async function GET() {
  const [genesis, ollamaRunning, models] = await Promise.all([
    fetchGenesisChains(),
    isOllamaRunning(),
    listModels(),
  ]);

  const activity = genesis
    ? Object.fromEntries(await Promise.all(CHAINS.map(async c => [c.key, await fetchLastActivity(c.key)] as const)))
    : {} as Record<string, { at: string; action: string } | null>;

  const chains = CHAINS.map(({ key, ...chain }) => {
    const live = genesis?.chains[key];
    const last = activity[key] ?? null;
    const recent = !!last && Date.now() - Date.parse(last.at) < ACTIVE_WINDOW_MS;
    return {
      ...chain,
      // online = service reachable AND this chain wrote a real block recently;
      // idle = reachable but nothing recorded lately (was wrongly shown as "online").
      status: !live ? 'offline' : recent ? 'online' : 'idle',
      lastBlockAt: last?.at ?? null,
      lastAction: last?.action ?? null,
      blockHeight: live?.height ?? null,
      latestHash: live?.latest_hash ?? null,
      totalStake: live?.total_stake ?? null,
      algorithms: live?.x25x?.algorithms ?? [],
    };
  });

  const power = await getNetworkPower().catch(() => null);

  return Response.json({
    chains,
    // Chains only grow while some online host can run the LLM (see lib/network-power.ts).
    networkPowered: power?.powered ?? null,
    servingHosts: power?.servingNodeIds.length ?? 0,
    servableModels: power?.models ?? [],
    chainsOnline: !!genesis,
    genesisVerified: genesis?.verified ?? false,
    ollamaRunning,
    models,
    genesisHash: GENESIS_HASH,
  });
}
