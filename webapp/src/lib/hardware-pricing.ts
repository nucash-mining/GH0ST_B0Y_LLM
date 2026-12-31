/**
 * Hardware market model — shared by the server (/api/market) and the browser
 * (provider calculator, stats page). Pure functions, no I/O.
 *
 * How payouts are estimated
 * ─────────────────────────
 * 1. Revenue pool = USD value of tokens users spent on the network in the last 24h
 *    × PROVIDER_REVENUE_SHARE. This is the money that actually flows to nodes
 *    (see recordNodeUsage in compute-mesh.ts).
 * 2. It is paid to the hosts that answered the requests. The calculator assumes requests spread
 *    over the hosts that can run a model by the GPU memory they proved (CPU threads for a host
 *    without a GPU), scaled by the hours per day you're online.
 * 3. The amount is shown per component by WEIGHT, only to show what the hardware contributes.
 *
 * "Needed" capacity comes from real demand: average concurrent inference jobs over
 * the last 24h (plus the current backlog), with a floor of TARGET_MIN_JOB_SLOTS so
 * a young network still shows what to recruit. Each concurrent job needs one
 * JOB_SLOT of hardware (VRAM depends on the model requested).
 */

import { LADDER_BY_ID, fitOn, modelVramGb, modelsForAllocation } from './model-ladder';

export type ComponentId = 'vram' | 'cpu' | 'ram' | 'storage' | 'bandwidth';

export type ComponentDef = {
  id: ComponentId;
  label: string;
  chain: string;          // which of the 7 genesis chains it backs
  unit: string;
  step: number;
  maxDefault: number;      // slider max when the provider hasn't entered a spec
  weight: number;          // base share of the revenue pool (sums to 1)
  slot: number;            // capacity one concurrent job needs (vram: overridden per model)
  wattsPerUnit: number;    // rough power draw when busy, for the net-profit estimate
  desc: string;
};

export const COMPONENTS: ComponentDef[] = [
  { id: 'vram',      label: 'GPU VRAM',     chain: 'GPU',     unit: 'GB',      step: 1,  maxDefault: 24,   weight: 0.50, slot: 8,  wattsPerUnit: 10,    desc: 'Runs model inference. VRAM decides which models you can serve.' },
  { id: 'cpu',       label: 'CPU threads',  chain: 'CPU',     unit: 'threads', step: 1,  maxDefault: 16,   weight: 0.18, slot: 4,  wattsPerUnit: 8,     desc: 'Tokenization, pre/post-processing and CPU-only inference.' },
  { id: 'ram',       label: 'System RAM',   chain: 'MEMORY',  unit: 'GB',      step: 1,  maxDefault: 32,   weight: 0.14, slot: 8,  wattsPerUnit: 0.4,   desc: 'Model caching and long context windows.' },
  { id: 'storage',   label: 'Storage',      chain: 'STORAGE', unit: 'GB',      step: 10, maxDefault: 1000, weight: 0.08, slot: 20, wattsPerUnit: 0.005, desc: 'Hosts model weights and datasets.' },
  { id: 'bandwidth', label: 'Upload',       chain: 'NETWORK', unit: 'Mbps',    step: 5,  maxDefault: 100,  weight: 0.10, slot: 2,  wattsPerUnit: 0.05,  desc: 'Streams results to users and relays mesh traffic.' },
];

export const COMPONENT_BY_ID = Object.fromEntries(COMPONENTS.map(c => [c.id, c])) as Record<ComponentId, ComponentDef>;

export type Allocation = Record<ComponentId, number>;

export const EMPTY_ALLOCATION: Allocation = { vram: 0, cpu: 0, ram: 0, storage: 0, bandwidth: 0 };

/** VRAM one job needs for a given model name (GB) — from the model ladder. */
export function vramForModel(model: string): number {
  return modelVramGb(model);
}

/** Clamp/sanitize an allocation coming from a client. */
export function sanitizeAllocation(input: unknown): Allocation {
  const out: Allocation = { ...EMPTY_ALLOCATION };
  if (!input || typeof input !== 'object') return out;
  for (const c of COMPONENTS) {
    const v = Number((input as Record<string, unknown>)[c.id]);
    out[c.id] = Number.isFinite(v) && v > 0 ? Math.min(Math.round(v), 1_000_000) : 0;
  }
  return out;
}

/**
 * The part of an allocation that earns the hourly pool: what the host has PROVEN it has, by passing
 * the network's checks for `models`. Hosts report their own hardware, so paying for the claim
 * itself would pay whoever types the biggest number. For its biggest proven model a host is
 * credited with the memory, threads and disk that model needs, and with one job's worth
 * (`slot`) of the parts a model check can't measure. Sharing less than that earns less.
 */
export function provenAllocation(alloc: Allocation, models: string[]): Allocation {
  const slot = (id: ComponentId) => COMPONENT_BY_ID[id].slot;
  const cap: Allocation = { ...EMPTY_ALLOCATION };
  for (const id of models) {
    const m = LADDER_BY_ID[id];
    const fit = m && fitOn(m, { vramGb: alloc.vram, ramGb: alloc.ram, threads: alloc.cpu });
    const onGpu = fit ? fit.onGpu : alloc.vram >= modelVramGb(id);
    if (!fit && !onGpu) continue;
    if (onGpu) cap.vram = Math.max(cap.vram, Math.ceil(modelVramGb(id) / 0.9));
    cap.cpu = Math.max(cap.cpu, slot('cpu'), onGpu ? 0 : m!.minThreads);
    cap.ram = Math.max(cap.ram, slot('ram'), onGpu ? 0 : Math.ceil(m!.ramGb * 1.25));
    cap.storage = Math.max(cap.storage, slot('storage'), Math.ceil(m?.diskGb ?? 0));
    cap.bandwidth = Math.max(cap.bandwidth, slot('bandwidth'));
  }
  return Object.fromEntries(COMPONENTS.map(c => [c.id, Math.min(alloc[c.id], cap[c.id])])) as Allocation;
}

// ── Market snapshot (what /api/market returns) ──────────────────────────────

export type ComponentMarket = {
  id: ComponentId;
  total: number;      // registered capacity, all approved nodes
  online: number;     // capacity on nodes with a heartbeat in the last 5 min
  earning?: number;   // the proven part of `online`, which the hourly pool is split by
  inUse: number;      // capacity on nodes running a job right now
  remaining: number;  // online − inUse
  needed: number;     // capacity demand calls for
  coverage: number;   // online / needed (1 = exactly enough)
  scarcity: number;   // pay multiplier, 0.5 … 3
  poolUsdPerDay: number;
};

export type MarketSnapshot = {
  generatedAt: string;
  revenueUsd24h: number;       // USD value of tokens spent in the last 24h
  providerShare: number;
  poolUsdPerDay: number;       // revenueUsd24h × providerShare
  tokensUsed24h: number;
  jobs: { completed24h: number; pending: number; processing: number; avgConcurrent: number; slotsNeeded: number };
  nodes: { total: number; online: number; busy: number };
  components: ComponentMarket[];
  mostNeeded: ComponentId[];   // lowest coverage first
  verifiableModels?: string[]; // models the network can check, so hardware running them can earn
};

export function scarcityFor(needed: number, online: number): number {
  if (needed <= 0) return 0.5;
  if (online <= 0) return 3;
  return Math.min(3, Math.max(0.5, needed / online));
}

/** Split a daily pool across components by weight × scarcity. */
export function splitPool(pool: number, scarcity: Record<ComponentId, number>): Record<ComponentId, number> {
  const raw = COMPONENTS.map(c => c.weight * scarcity[c.id]);
  const sum = raw.reduce((a, b) => a + b, 0) || 1;
  return Object.fromEntries(COMPONENTS.map((c, i) => [c.id, (pool * raw[i]) / sum])) as Record<ComponentId, number>;
}

// ── Provider earnings estimate ──────────────────────────────────────────────

export type EstimateInput = {
  allocation: Allocation;
  hoursPerDay: number;
  market: MarketSnapshot;
  /** Override the daily provider pool (USD), e.g. to model growth. */
  poolUsdPerDay?: number;
  /** Electricity price in USD/kWh (0 = ignore power cost). */
  kwhPrice?: number;
};

export type ComponentEstimate = {
  id: ComponentId;
  sharePct: number;      // your share of that component's online capacity
  usdPerDay: number;
  ratePerUnitDay: number;
};

export type Estimate = {
  components: ComponentEstimate[];
  grossPerDay: number;
  powerCostPerDay: number;
  netPerDay: number;
  netPerMonth: number;
};

export function estimateEarnings({ allocation, hoursPerDay, market, poolUsdPerDay, kwhPrice = 0 }: EstimateInput): Estimate {
  const hours = Math.min(24, Math.max(0, hoursPerDay));
  const uptime = hours / 24;

  // Re-split the pool if the caller overrides its size (scarcity stays as measured).
  const scarcity = Object.fromEntries(market.components.map(c => [c.id, c.scarcity])) as Record<ComponentId, number>;
  const pools = splitPool(poolUsdPerDay ?? market.poolUsdPerDay, scarcity);

  // Only hardware proven by a checked model earns (provenAllocation).
  const checked = market.verifiableModels;
  const earns = provenAllocation(allocation, modelsForAllocation(allocation, m => !checked || checked.includes(m)));

  // Hosts are paid for the requests they answer, so one share applies to the whole pool.
  const by: ComponentId = earns.vram > 0 ? 'vram' : 'cpu';
  const mineNow = earns[by] * uptime;
  const rival = market.components.find(c => c.id === by)!;
  const share = mineNow > 0 ? mineNow / ((rival.earning ?? rival.online) + mineNow) : 0;

  let watts = 0;
  const components = COMPONENTS.map(def => {
    const mine = allocation[def.id] ?? 0;
    const usdPerDay = pools[def.id] * share;
    watts += mine * def.wattsPerUnit;
    return {
      id: def.id,
      sharePct: share * 100,
      usdPerDay,
      ratePerUnitDay: mine > 0 ? usdPerDay / mine : 0,
    };
  });

  const grossPerDay = components.reduce((a, c) => a + c.usdPerDay, 0);
  // Power: full draw only while busy. Busy fraction ≈ needed / online, averaged
  // over components (oversupplied network → mostly idle), with a 15% idle floor.
  const busy = market.components.map(c => (c.coverage > 0 ? Math.min(1, 1 / c.coverage) : 1));
  const busyFraction = Math.max(0.15, busy.reduce((a, b) => a + b, 0) / busy.length);
  const powerCostPerDay = kwhPrice > 0 ? (watts * hours * busyFraction / 1000) * kwhPrice : 0;
  const netPerDay = grossPerDay - powerCostPerDay;

  return { components, grossPerDay, powerCostPerDay, netPerDay, netPerMonth: netPerDay * 30 };
}

export function fmtUsd(v: number): string {
  if (!Number.isFinite(v)) return '$0.00';
  const abs = Math.abs(v);
  const digits = abs > 0 && abs < 0.01 ? 4 : 2;
  return `${v < 0 ? '-' : ''}$${abs.toFixed(digits)}`;
}

export function fmtQty(v: number, unit: string): string {
  if (unit === 'GB' && v >= 1000) return `${(v / 1000).toFixed(v >= 10_000 ? 0 : 1)} TB`;
  if (unit === 'Mbps' && v >= 1000) return `${(v / 1000).toFixed(1)} Gbps`;
  return `${Math.round(v).toLocaleString()} ${unit}`;
}
