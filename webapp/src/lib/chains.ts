import type { ComponentId } from './hardware-pricing';

export type ChainId = 'cpu' | 'gpu' | 'memory' | 'storage' | 'network' | 'input' | 'output';

export type ChainMeta = {
  id: ChainId;
  name: string;
  symbol: string;
  color: string;
  /** Hardware component this chain accounts for (INPUT/OUTPUT track job flow instead). */
  component: ComponentId | null;
  flow: 'in' | 'out' | null;
  tagline: string;
};

export const CHAINS: ChainMeta[] = [
  { id: 'cpu',     name: 'CPU',     symbol: 'The Mind',       color: '#00f5ff', component: 'cpu',       flow: null,  tagline: 'Coordination, tokenization and sequential compute.' },
  { id: 'gpu',     name: 'GPU',     symbol: 'The Parallel',   color: '#7b2fff', component: 'vram',      flow: null,  tagline: 'Model inference and parallel compute.' },
  { id: 'memory',  name: 'MEMORY',  symbol: 'The Living',     color: '#00ff88', component: 'ram',       flow: null,  tagline: 'Hot data, caches and context windows.' },
  { id: 'storage', name: 'STORAGE', symbol: 'The Persistent', color: '#ffb020', component: 'storage',   flow: null,  tagline: 'Model weights, datasets and archives.' },
  { id: 'network', name: 'NETWORK', symbol: 'The Connected',  color: '#4f8bff', component: 'bandwidth', flow: null,  tagline: 'Bandwidth, routing and mesh relay.' },
  { id: 'input',   name: 'INPUT',   symbol: 'The Inward',     color: '#ff4fd8', component: null,        flow: 'in',  tagline: 'Requests and data flowing into the network.' },
  { id: 'output',  name: 'OUTPUT',  symbol: 'The Multiplier', color: '#ff3366', component: null,        flow: 'out', tagline: 'Results delivered back to users.' },
];

export const CHAIN_IDS = CHAINS.map(c => c.id);
export const CHAIN_BY_ID = Object.fromEntries(CHAINS.map(c => [c.id, c])) as Record<ChainId, ChainMeta>;

export function chainForComponent(id: ComponentId): ChainMeta {
  return CHAINS.find(c => c.component === id)!;
}

export function isChainId(v: string | null | undefined): v is ChainId {
  return !!v && (CHAIN_IDS as string[]).includes(v);
}
