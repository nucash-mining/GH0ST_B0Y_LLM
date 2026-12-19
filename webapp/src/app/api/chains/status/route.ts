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

export async function GET() {
  const [genesis, ollamaRunning, models] = await Promise.all([
    fetchGenesisChains(),
    isOllamaRunning(),
    listModels(),
  ]);

  const chains = CHAINS.map(({ key, ...chain }) => {
    const live = genesis?.chains[key];
    return {
      ...chain,
      status: live ? 'online' : 'offline',
      blockHeight: live?.height ?? null,
      latestHash: live?.latest_hash ?? null,
      totalStake: live?.total_stake ?? null,
      algorithms: live?.x25x?.algorithms ?? [],
    };
  });

  return Response.json({
    chains,
    chainsOnline: !!genesis,
    genesisVerified: genesis?.verified ?? false,
    ollamaRunning,
    models,
    genesisHash: GENESIS_HASH,
  });
}
