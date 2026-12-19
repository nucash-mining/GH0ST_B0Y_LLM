import { apiFetch } from './api';
import type { ChainId } from './chains';
import type { MarketSnapshot } from './hardware-pricing';

export type BlockSummary = {
  index: number;
  hash: string;
  previous_hash: string;
  timestamp: string;
  action: string | null;
  size_bytes: number;
  node_id: string | null;
  nonce: number;
  stake_value: number | null;
  algorithms: string[];
  tx_count?: number | null;
  merge_mined?: { algo: string; mode: MergeMode; parent_block_hash: string } | null;
};

export type MergeMode = 'native' | 'wattx-chain' | 'attested';

export const MERGE_MODE_LABEL: Record<MergeMode, string> = {
  native: 'PoW verified on this chain',
  'wattx-chain': 'parent WATTx block confirmed',
  attested: 'share attested by pool',
};

export type ChainOverview = {
  genesis_hash: string;
  chains: { chain: ChainId; height: number; blocks24h: number; latest: BlockSummary | null }[];
};

export type ChainStats = {
  chain: ChainId;
  identity: { name?: string; symbol?: string; purpose?: string; message?: string };
  actions_allowed: string[];
  proof_type: string | null;
  genesis_hash: string;
  fork_hash: string | null;
  height: number;
  data_blocks: number;
  total_stake: number;
  total_size_bytes: number;
  unique_nodes: number;
  top_nodes: { node_id: string; blocks: number }[];
  actions: { action: string; blocks: number }[];
  algorithms: { algorithm: string; uses: number }[];
  avg_block_interval_s: number | null;
  last_block_at: string;
  blocks_per_day: { date: string; blocks: number }[];
  merge_mined_blocks?: number;
  merge_mined_by_mode?: Partial<Record<MergeMode, number>>;
  auxpow?: { mode: 'on' | 'enforce'; algo: string; target: string; difficulty: number; mempool: number } | null;
};

export type BlockPage = { chain: ChainId; height: number; blocks: BlockSummary[]; next_before: number | null };

export type BlockDetail = BlockSummary & {
  chain: ChainId;
  height: number;
  confirmations: number;
  next_hash: string | null;
  data_hash: string | null;
  encrypted: boolean | null;
  payload: unknown;
  x25x_proof: unknown;
  auxpow?: Record<string, unknown> | null;
  verification: { valid: boolean; message: string } | null;
};

export type SearchResult = { query: string; results: (BlockSummary & { chain: ChainId })[] };

async function getJson<T>(path: string): Promise<T> {
  const res = await apiFetch(path);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? body.detail ?? `Request failed (${res.status})`);
  return body as T;
}

export const explorer = {
  overview: () => getJson<ChainOverview>('/api/explorer/chains'),
  stats: (chain: ChainId, days = 14) => getJson<ChainStats>(`/api/explorer/${chain}/stats?days=${days}`),
  blocks: (chain: ChainId, before?: number | null, limit = 25) =>
    getJson<BlockPage>(`/api/explorer/${chain}/blocks?limit=${limit}${before != null ? `&before=${before}` : ''}`),
  block: (chain: ChainId, ref: string) => getJson<BlockDetail>(`/api/explorer/${chain}/block/${encodeURIComponent(ref)}`),
  search: (q: string) => getJson<SearchResult>(`/api/explorer/search?q=${encodeURIComponent(q)}`),
  market: () => getJson<MarketSnapshot>('/api/market'),
};

export function timeAgo(ts: string | null | undefined): string {
  if (!ts) return '—';
  const t = new Date(ts.endsWith('Z') || ts.includes('+') ? ts : `${ts}Z`).getTime();
  if (!Number.isFinite(t)) return '—';
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return `${Math.floor(s)}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export function shortHash(h: string | null | undefined, n = 10): string {
  if (!h) return '—';
  return h.length > n * 2 ? `${h.slice(0, n)}…${h.slice(-4)}` : h;
}

export function fmtBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1024 ** 2) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 ** 3) return `${(b / 1024 ** 2).toFixed(1)} MB`;
  return `${(b / 1024 ** 3).toFixed(2)} GB`;
}

export function fmtInterval(s: number | null): string {
  if (s == null) return '—';
  if (s < 60) return `${s.toFixed(1)}s`;
  if (s < 3600) return `${(s / 60).toFixed(1)}m`;
  return `${(s / 3600).toFixed(1)}h`;
}
